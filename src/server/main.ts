import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import { pickRecommendedIdeForStacks } from '../shared/ide-fit.ts';
import type { AgentEditsState, ApiDiffResponse, DiffFileCard, SavePrefsResult, WorkspaceDiffResult } from '../shared/types.ts';
import { analyzeWorkspaceDiff, getSingleFileDiff } from './diff-engine.ts';
import { openAllDiffInIde, openDiffInIde } from './ide-diff-launcher.ts';
import {
  detectIdes,
  detectWorkspaceStacks,
  invalidateIdeCache,
  isExecutable,
  jumpToIde,
  recommendIdeForWorkspace,
} from './ide-manager.ts';
import { detectOpenWorkspacesByIde, matchOpenedIdeForWorkspace } from './ide-workspace-detector.ts';
import { canonicalizePath } from './path-safety.ts';
import { loadAgentEditsState, loadPrefs, rememberWorkspaceIde, savePrefs } from './prefs-store.ts';
import { getRewindInfo, rewindChanges, undoRewind } from './rewind-engine.ts';
import { getStorageStats, runStorageCleanup } from './storage-manager.ts';
import {
  buildSessionFallbackFiles,
  buildTurnView,
  getConversationEditedPaths,
  getSessionSingleFileDiff,
  getTurnSingleFileDiff,
} from './transcript-tracker.ts';
import { discoverSessionTargets, invalidateWorktreeDiscoveryCache } from './worktree-discovery.ts';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const STATIC_ROUTES: Record<string, [string, string]> = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

// Small LRU caches so turn switches / settings saves hit cached fullDiff cleanly
const fullDiffCache = new Map<string, WorkspaceDiffResult>(); // `${workspace}:${diffEtag}` -> fullDiff
const lastWorkspaceDiffEtag = new Map<string, string>(); // workspace -> diffEtag

function invalidateWorkspaceCaches(workspace: string): void {
  if (!workspace) return;
  const wsCanon = canonicalizePath(workspace);
  lastWorkspaceDiffEtag.delete(wsCanon);
  for (const key of [...fullDiffCache.keys()]) {
    if (key.startsWith(`${wsCanon}:`)) fullDiffCache.delete(key);
  }
  invalidateWorktreeDiscoveryCache(wsCanon);
}

function cacheFullDiff(workspace: string, diffObj: WorkspaceDiffResult): void {
  if (!diffObj || !diffObj.ok || !diffObj.etag) return;
  const k = `${workspace}:${diffObj.etag}`;
  fullDiffCache.set(k, diffObj);
  lastWorkspaceDiffEtag.set(workspace, diffObj.etag);
  if (fullDiffCache.size > 8) {
    const oldest = fullDiffCache.keys().next().value;
    if (oldest !== undefined) fullDiffCache.delete(oldest);
  }
}

function getAgentTouchedSet(
  agentState: AgentEditsState | null,
  convId: string,
  transcriptPaths: Set<string>,
): Set<string> {
  const set = new Set<string>();
  if (transcriptPaths instanceof Set) {
    for (const p of transcriptPaths) set.add(canonicalizePath(p));
  }
  if (!agentState) return set;
  if (convId && Array.isArray(agentState.editsByConversation?.[convId])) {
    for (const p of agentState.editsByConversation[convId]) set.add(canonicalizePath(p));
  }
  // Only fall back to global recentEdits when conversationId is absent (prevents cross-conversation leakage)
  if (!convId && set.size === 0 && Array.isArray(agentState.recentEdits)) {
    const cutoff = Date.now() - 2 * 60 * 60 * 1000;
    for (const e of agentState.recentEdits) {
      if (e?.path && (!e.ts || e.ts >= cutoff)) set.add(canonicalizePath(e.path));
    }
  }
  return set;
}

function jsonError(error: string, status = 400): Response {
  return new Response(JSON.stringify({ ok: false, error }), {
    status,
    contentType: 'application/json; charset=utf-8',
  });
}

const app = new SidecarApp();

app.page('/', () => readFileSync(join(MODULE_DIR, 'index.html'), 'utf-8'));

for (const [route, [file, contentType]] of Object.entries(STATIC_ROUTES)) {
  app.api(
    route,
    () => new Response(readFileSync(join(MODULE_DIR, file), 'utf-8'), { contentType }),
    'GET',
  );
}

app.api('/api/diff', async (data): Promise<ApiDiffResponse> => {
  const agentState = loadAgentEditsState();
  const prefs = loadPrefs();
  const convId = String(data.conversationId || app.config?.conversationId || '').trim();
  const requestedAnchor = String(data.anchor || '').trim();
  const requestedTarget = String(data.target || '').trim();
  const requestedWs = String(data.workspace || '').trim();
  let extraWorkspaces: string[] = [];
  if (data.extraAnchors) {
    try {
      const parsed: unknown = JSON.parse(String(data.extraAnchors));
      if (Array.isArray(parsed)) extraWorkspaces = parsed.map((p) => String(p || '').trim()).filter(Boolean).slice(0, 8);
    } catch {
      // ignore
    }
  }
  const hookWs = (convId && agentState?.conversationWorkspaces?.[convId]) || agentState?.lastWorkspace || '';

  const anchorWs = requestedAnchor || requestedWs || hookWs || process.cwd();
  const explicitTarget = requestedTarget || (requestedAnchor && requestedWs ? requestedWs : '');
  const turnParam = data.turn ? Number(data.turn) : null;

  const convInfo = getConversationEditedPaths(convId, { fallbackCwd: anchorWs });
  const agentTouchedSet = getAgentTouchedSet(agentState, convId, convInfo.paths);
  const orderedSessionPaths = convInfo.orderedPaths.length > 0
    ? convInfo.orderedPaths
    : (convId && Array.isArray(agentState?.editsByConversation?.[convId])
        ? [...agentState.editsByConversation[convId]].reverse()
        : []);

  const clientEtag = String(data.etag || '').trim();
  const targetDiscovery = await discoverSessionTargets({
    anchorWorkspace: anchorWs,
    extraWorkspaces,
    explicitTarget,
    orderedSessionPaths,
    skipCache: !clientEtag,
  });
  const workspace = targetDiscovery.selectedRoot || canonicalizePath(anchorWs);
  const wsCanon = canonicalizePath(workspace);

  const clientParts = clientEtag.split('|');
  const clientDiffEtag = clientParts[0] || '';
  const clientTargetSig = clientParts[1] || '';
  const probeDiffEtag = (clientTargetSig === wsCanon ? clientDiffEtag : '') || lastWorkspaceDiffEtag.get(wsCanon) || '';

  const [ides, diff] = await Promise.all([
    detectIdes(),
    analyzeWorkspaceDiff(workspace, {
      ifNoneMatch: probeDiffEtag,
      agentTouchedSet,
      agentStateUpdatedAt: agentState?.updatedAt || 0,
      inlinePreviewFiles: 6,
      previewLines: 60,
    }),
  ]);

  const ideSig = ides.map((i) => `${i.id}:${i.installed ? 1 : 0}${i.running ? 1 : 0}`).join(',');
  const repoForSig = diff.workspace || wsCanon;
  const openedWorkspacesByIde = await detectOpenWorkspacesByIde(ides);
  const openedMatchForSig = matchOpenedIdeForWorkspace(ides, repoForSig, openedWorkspacesByIde, prefs.workspaceIde?.[repoForSig] || '');
  const openedByIdeSig = openedMatchForSig?.ideId || '';
  const targetsSig = (targetDiscovery.targets || [])
    .map((t) => `${t.projectGroupId || ''}:${t.root}:${t.branch}:${t.sessionCount}:${t.dirtyCount}`)
    .join(';');
  const rewindInfo = getRewindInfo(convId, repoForSig, [], { fallbackCwd: anchorWs });
  const turnSig = `${convInfo.etag}|t=${turnParam || 'latest'}|rw=${rewindInfo.etag}`;
  const combinedEtag = `${diff.etag || 'none'}|${repoForSig}|${targetsSig}|${ideSig}|${openedByIdeSig}|${prefs.defaultMode}|${prefs.jetbrainsProjectArg}|${prefs.uiLang || 'auto'}|${prefs.maxStorageMb || 64}|${prefs.workspaceIde?.[repoForSig] || ''}|${turnSig}`;

  if (clientEtag && diff.unchanged && clientEtag === combinedEtag) {
    return {
      unchanged: true,
      etag: combinedEtag,
    };
  }

  let fullDiff = diff;
  if (diff.unchanged) {
    const cached = fullDiffCache.get(`${repoForSig}:${diff.etag}`);
    if (cached) {
      fullDiff = cached;
    } else {
      fullDiff = await analyzeWorkspaceDiff(workspace, {
        agentTouchedSet,
        agentStateUpdatedAt: agentState?.updatedAt || 0,
        inlinePreviewFiles: 6,
        previewLines: 60,
      });
    }
  }
  cacheFullDiff(repoForSig, fullDiff);

  const repoRoot = fullDiff.workspace || wsCanon;
  const turnView = await buildTurnView(convId, repoRoot, turnParam, {
    previewLines: 60,
    inlinePreviewFiles: 6,
    fallbackCwd: anchorWs,
  });

  const gitByAbs = new Map((fullDiff.files || []).map((f) => [f.absPath, f]));
  const sessionFiles: DiffFileCard[] = [];
  const includedAbs = new Set<string>();

  for (const absPath of agentTouchedSet) {
    const gitHit = gitByAbs.get(absPath);
    if (gitHit) {
      sessionFiles.push(gitHit);
      includedAbs.add(absPath);
    }
  }

  if (convId) {
    const fallbackCards = await buildSessionFallbackFiles(convId, repoRoot, includedAbs, {
      previewLines: 60,
      inlinePreviewFiles: Math.max(0, 6 - sessionFiles.length),
      fallbackCwd: anchorWs,
    });
    for (const card of fallbackCards) {
      sessionFiles.push(card);
      includedAbs.add(card.absPath);
    }
  }

  const savedIde = prefs.workspaceIde?.[repoRoot] || '';
  const openedMatch = matchOpenedIdeForWorkspace(ides, repoRoot, openedWorkspacesByIde, savedIde);
  const openedByIde = openedMatch?.ideId || '';
  const workspaceStacks = detectWorkspaceStacks(repoRoot, fullDiff.files || []);
  const recommendedIde = recommendIdeForWorkspace(ides, repoRoot, fullDiff.files || [], { openedWorkspacesByIde });
  const stackRecommendedIde = pickRecommendedIdeForStacks(ides, workspaceStacks);
  const recentWorkspaces = [
    ...new Set([
      repoRoot,
      ...(targetDiscovery.targets || []).map((t) => t.root),
      ...Object.keys(prefs.workspaceIde || {}),
      ...(agentState?.workspaces || []),
    ].filter(Boolean)),
  ].slice(0, 16);

  return {
    unchanged: false,
    etag: combinedEtag,
    workspace: repoRoot,
    anchorWorkspace: targetDiscovery.anchorRoot || canonicalizePath(anchorWs),
    latestSessionTargetRoot: targetDiscovery.latestSessionTargetRoot || '',
    hasMultipleProjects: Boolean(targetDiscovery.hasMultipleProjects),
    targets: targetDiscovery.targets || [],
    projectGroups: targetDiscovery.projectGroups || [],
    activeProjectGroupId: targetDiscovery.activeProjectGroupId || '',
    conversationId: convId,
    recentWorkspaces,
    ides,
    recommendedIde,
    stackRecommendedIde,
    workspaceStacks,
    openedByIde,
    savedIde,
    prefs,
    diff: fullDiff,
    turnView,
    rewindInfo,
    sessionView: {
      totalFiles: sessionFiles.length,
      totalAdded: sessionFiles.reduce((s, f) => s + (f.added || 0), 0),
      totalRemoved: sessionFiles.reduce((s, f) => s + (f.removed || 0), 0),
      files: sessionFiles,
    },
  };
}, 'GET');

app.api('/api/file-diff', async (data) => {
  const workspace = String(data.workspace || '').trim();
  const relPath = String(data.path || '').trim();
  const oldPath = String(data.oldPath || '').trim();
  const scope = String(data.scope || 'git').trim();
  const convId = String(data.conversationId || app.config?.conversationId || '').trim();
  const turnParam = data.turn ? Number(data.turn) : null;
  const full = data.full === '1' || data.full === 'true';

  // Enforce BOTH workspace and path BEFORE any scope handler!
  if (!workspace || !relPath) {
    return jsonError('缺少 workspace 或 path 参数', 400);
  }

  if (scope === 'turn' && convId) {
    const turnDiff = await getTurnSingleFileDiff(convId, workspace, relPath, turnParam, { full });
    if (turnDiff) return turnDiff;
  }

  const gitResult = await getSingleFileDiff(workspace, relPath, { full, oldPath });

  // Block traversal / invalid path BEFORE any session fallback!
  if (!gitResult.ok && /路径越界|无效/.test(gitResult.error || '')) {
    return jsonError(gitResult.error || '路径越界', 400);
  }

  if (scope === 'session' && convId && (!gitResult.ok || !gitResult.hunks?.length)) {
    const sessionDiff = await getSessionSingleFileDiff(convId, workspace, relPath, { full });
    if (sessionDiff) return sessionDiff;
  }

  return gitResult;
}, 'GET');

app.api('/api/jump', async (data) => {
  const workspace = String(data.workspace || '').trim();
  const ide = String(data.ide || 'vscode').trim();
  const res = await jumpToIde({
    ide,
    file: typeof data.file === 'string' ? data.file : undefined,
    line: typeof data.line === 'number' || typeof data.line === 'string' ? data.line : undefined,
    column: typeof data.column === 'number' || typeof data.column === 'string' ? data.column : undefined,
    workspace,
    mode: typeof data.mode === 'string' && data.mode ? data.mode : 'cli',
    jetbrainsProjectArg: typeof data.jetbrainsProjectArg === 'string' ? data.jetbrainsProjectArg : undefined,
  });
  if (res.ok && workspace && ide && data.remember !== false) {
    rememberWorkspaceIde(canonicalizePath(workspace), ide);
  }
  return res;
}, 'POST');

app.api('/api/open-diff', async (data) => {
  const workspace = String(data.workspace || '').trim();
  const ide = String(data.ide || 'vscode').trim();
  const convId = String(data.conversationId || app.config?.conversationId || '').trim();
  const fallbackCwd = String(data.anchor || '').trim();
  const res = await openDiffInIde({
    ide,
    workspace,
    relPath: typeof data.relPath === 'string' ? data.relPath : '',
    oldPath: typeof data.oldPath === 'string' ? data.oldPath : '',
    scope: String(data.scope || 'git').trim(),
    conversationId: convId,
    turnNumber: data.turnNumber ? Number(data.turnNumber) : null,
    fallbackCwd,
  });
  if (res.ok && workspace && ide && data.remember !== false) {
    rememberWorkspaceIde(canonicalizePath(workspace), ide);
  }
  return res;
}, 'POST');

app.api('/api/open-all-diff', async (data) => {
  const workspace = String(data.workspace || '').trim();
  const ide = String(data.ide || 'vscode').trim();
  const convId = String(data.conversationId || app.config?.conversationId || '').trim();
  const fallbackCwd = String(data.anchor || '').trim();
  const res = await openAllDiffInIde({
    ide,
    workspace,
    scope: String(data.scope || 'git').trim(),
    conversationId: convId,
    turnNumber: data.turnNumber ? Number(data.turnNumber) : null,
    fallbackCwd,
    hideNoise: Boolean(data.hideNoise),
  });
  if (res.ok && workspace && ide && data.remember !== false) {
    rememberWorkspaceIde(canonicalizePath(workspace), ide);
  }
  return res;
}, 'POST');

app.api('/api/prefs', async (data): Promise<SavePrefsResult> => {
  const saved = savePrefs(data || {});
  invalidateIdeCache();
  if (data && data.maxStorageMb !== undefined) {
    await runStorageCleanup({ mode: 'auto' });
  }
  const ides = await detectIdes({ forceRefresh: true });
  const invalidCliPaths = Object.entries(saved.customCliPaths || {})
    .filter(([, p]) => p && !isExecutable(p))
    .map(([id]) => id);
  return { ok: true, prefs: saved, ides, invalidCliPaths, storage: getStorageStats() };
}, 'POST');

app.api('/api/storage', async () => getStorageStats(), 'GET');

app.api('/api/storage-clean', async () => runStorageCleanup({ mode: 'manual' }), 'POST');

app.api('/api/rewind', async (data) => {
  const workspace = String(data.workspace || '').trim();
  if (!workspace) return jsonError('缺少 workspace 参数', 400);
  const convId = String(data.conversationId || app.config?.conversationId || '').trim();
  const res = await rewindChanges({
    workspace,
    scope: String(data.scope || 'turn').trim(),
    conversationId: convId,
    turnNumber: data.turnNumber ? Number(data.turnNumber) : null,
    relPath: String(data.relPath || '').trim(),
  });
  if (res.ok) invalidateWorkspaceCaches(workspace);
  return res;
}, 'POST');

app.api('/api/rewind-undo', async (data) => {
  const workspace = String(data.workspace || '').trim();
  const undoId = String(data.undoId || '').trim();
  if (!workspace || !undoId) return jsonError('缺少 workspace 或 undoId 参数', 400);
  const res = await undoRewind({ workspace, undoId });
  if (res.ok) invalidateWorkspaceCaches(workspace);
  return res;
}, 'POST');

// Background proactive storage janitor:
// - 3s after startup: also prunes records/snapshots belonging to deleted Antigravity sessions
// - every 30m: quota/cache maintenance only (no repeated session-dir scanning)
setTimeout(() => {
  runStorageCleanup({
    mode: 'auto',
    pruneDeletedSessions: true,
    activeConversationId: String(app.config?.conversationId || '').trim(),
  }).catch(() => {});
}, 3000).unref?.();
setInterval(() => {
  runStorageCleanup({ mode: 'auto' }).catch(() => {});
}, 30 * 60 * 1000).unref?.();

console.log('[agy-diff] sidecar starting');
app.run();
