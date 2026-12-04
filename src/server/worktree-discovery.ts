import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ProjectGroup, SessionTarget, SessionTargetsDiscovery } from '../shared/types.ts';
import { canonicalizePath, isStrictSubpath, resolvePathInsideRoot } from './path-safety.ts';

const execFileAsync = promisify(execFile);

export const MAX_DISCOVERED_WORKTREES = 24;
export const OTHER_PROJECT_GROUP_ID = '__other__';
const TARGETS_CACHE_TTL_MS = 8000;
const GIT_PROBE_CONCURRENCY = 6;
const targetsCache = new Map<string, { ts: number; value: SessionTargetsDiscovery }>();

const WORKTREE_CONTAINER_DIRS = [
  '.worktree',
  '.worktrees',
  'worktree',
  'worktrees',
  '.claude/worktrees',
  '.cursor/worktrees',
  '.agy/worktrees',
];

const WORKTREE_CONTAINER_PREFIX_RE = /^(?:\.(?:worktrees?|claude\/worktrees|cursor\/worktrees|agy\/worktrees)|worktrees?)\//i;
const DOT_WORKTREE_CONTAINER_PREFIX_RE = /^\.(?:worktrees?|(?:claude|cursor|agy)\/worktrees)\//i;

export function invalidateWorktreeDiscoveryCache(workspace = ''): void {
  if (!workspace) {
    targetsCache.clear();
    return;
  }
  const wsCanon = canonicalizePath(workspace);
  for (const k of [...targetsCache.keys()]) {
    if (k.includes(wsCanon)) targetsCache.delete(k);
  }
}

/**
 * Checks whether `dirPath` directly contains a `.git` directory or worktree gitfile
 * without following symlinks on `.git`.
 */
export function hasGitMarker(dirPath: string): boolean {
  if (!dirPath) return false;
  try {
    const lst = lstatSync(join(dirPath, '.git'));
    return !lst.isSymbolicLink() && (lst.isDirectory() || lst.isFile());
  } catch {
    return false;
  }
}

/**
 * Returns true when `dirPath/.git` is a regular file (`gitdir: ...`), which uniquely
 * identifies a linked Git worktree (or submodule checkout) vs. a standard `.git/` directory.
 */
export function isLinkedWorktreeRoot(dirPath: string): boolean {
  if (!dirPath) return false;
  try {
    const lst = lstatSync(join(dirPath, '.git'));
    return !lst.isSymbolicLink() && lst.isFile();
  } catch {
    return false;
  }
}

/**
 * Strips known worktree container prefixes (e.g. `.worktree/feat-a` -> `feat-a`,
 * `.worktree/feat/login` -> `feat/login`) to produce a clean human-readable label.
 */
export function formatWorktreeLabel(relRoot: string): string {
  const posix = String(relRoot || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!posix) return '';
  const stripped = posix.replace(WORKTREE_CONTAINER_PREFIX_RE, '');
  return stripped || posix;
}

/**
 * Synchronous O(depth) lookup of the nearest enclosing directory containing `.git`.
 * Returns `''` if no ancestor has a `.git` file/directory.
 */
export function findNearestGitRootSync(fileOrDirPath: string): string {
  if (!fileOrDirPath) return '';
  let cur = canonicalizePath(fileOrDirPath);
  try {
    const st = statSync(cur);
    if (!st.isDirectory()) cur = dirname(cur);
  } catch {
    cur = dirname(cur);
  }

  while (true) {
    if (hasGitMarker(cur)) return cur;
    const parent = dirname(cur);
    if (parent === cur) return '';
    cur = parent;
  }
}

/**
 * Returns true if `absFilePath` belongs directly to `rootCanon` and is NOT inside a
 * nested child Git worktree/repo beneath `rootCanon` (e.g. `/repo/.worktree/feat-a/src/x.ts`
 * belongs to `/repo/.worktree/feat-a`, NOT `/repo`!).
 */
export function isDirectMemberOfRoot(rootDir: string, absFilePath: string): boolean {
  if (!rootDir || !absFilePath) return false;
  const rootCanon = canonicalizePath(rootDir);
  const fileCanon = canonicalizePath(absFilePath);
  const rel = relative(rootCanon, fileCanon);
  if (!isStrictSubpath(rel)) return false;

  const relPosix = rel.replace(/\\/g, '/');
  // Even after `git worktree remove .worktree/<branch>` deletes the child `.git` file,
  // paths under dot-worktree containers must NEVER leak back into the parent root's Turn/Session/Rewind!
  if (DOT_WORKTREE_CONTAINER_PREFIX_RE.test(relPosix)) return false;
  if (/^worktrees?\//i.test(relPosix) && !existsSync(fileCanon) && existsSync(join(rootCanon, '.git', 'worktrees'))) {
    return false;
  }

  if (hasGitMarker(fileCanon)) return false;

  let cur = dirname(fileCanon);
  while (cur !== rootCanon && cur !== dirname(cur)) {
    if (hasGitMarker(cur)) {
      // An intermediate directory has its own `.git` -> belongs to that nested worktree/subrepo!
      return false;
    }
    cur = dirname(cur);
  }
  return true;
}

export interface WorktreeListEntry {
  path: string;
  head: string;
  branch: string;
}

/**
 * Parses `git worktree list --porcelain` output into structured entries.
 */
export function parseWorktreeListPorcelain(stdout: string): WorktreeListEntry[] {
  const entries: WorktreeListEntry[] = [];
  const blocks = String(stdout || '').trim().split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    let wtPath = '';
    let head = '';
    let branch = '';
    let bare = false;
    let prunable = false;
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith('worktree ')) {
        wtPath = line.slice(9).trim();
      } else if (line.startsWith('HEAD ')) {
        head = line.slice(5).trim();
      } else if (line.startsWith('branch ')) {
        const ref = line.slice(7).trim();
        branch = ref.startsWith('refs/heads/') ? ref.slice(11) : ref;
      } else if (line === 'detached') {
        if (!branch) branch = 'HEAD';
      } else if (line === 'bare') {
        bare = true;
      } else if (line.startsWith('prunable')) {
        prunable = true;
      }
    }
    if (wtPath && !bare && !prunable) {
      entries.push({ path: wtPath, head, branch });
    }
  }
  return entries;
}

function scanNestedWorktreeDirs(baseCanon: string, maxDepth = 3): string[] {
  const found: string[] = [];
  const walk = (currentDir: string, depth: number): void => {
    if (depth > maxDepth || found.length >= MAX_DISCOVERED_WORKTREES) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (found.length >= MAX_DISCOVERED_WORKTREES) break;
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.isSymbolicLink() || !ent.isDirectory()) {
        continue;
      }
      const childAbs = join(currentDir, ent.name);
      const checked = resolvePathInsideRoot(baseCanon, childAbs, { allowMissing: false });
      if (!checked.ok) continue;
      if (hasGitMarker(checked.absPath)) {
        found.push(checked.absPath);
        for (const subContainer of ['.worktree', '.worktrees', 'worktrees']) {
          const nestedContainer = join(checked.absPath, subContainer);
          try {
            const subLst = lstatSync(nestedContainer);
            if (!subLst.isSymbolicLink() && subLst.isDirectory()) {
              walk(nestedContainer, depth + 1);
            }
          } catch {
            // ignore
          }
        }
      } else {
        walk(checked.absPath, depth + 1);
      }
    }
  };

  for (const relContainer of WORKTREE_CONTAINER_DIRS) {
    if (found.length >= MAX_DISCOVERED_WORKTREES) break;
    const containerAbs = join(baseCanon, relContainer);
    try {
      const lst = lstatSync(containerAbs);
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
    } catch {
      continue;
    }
    const checked = resolvePathInsideRoot(baseCanon, containerAbs, { allowMissing: false });
    if (!checked.ok) continue;
    if (hasGitMarker(checked.absPath)) {
      found.push(checked.absPath);
    } else {
      walk(checked.absPath, 1);
    }
  }
  return found;
}

/**
 * Returns relative prefixes of any nested Git worktrees directly under `repoRoot`
 * so `analyzeWorkspaceDiff(repoRoot)` can ignore nested worktree container paths when
 * viewing the parent root checkout.
 */
export function listDirectNestedWorktreePrefixesSync(repoRoot: string): string[] {
  const rootCanon = canonicalizePath(repoRoot);
  const prefixes = new Set(
    scanNestedWorktreeDirs(rootCanon)
      .map((abs) => relative(rootCanon, abs).replace(/\\/g, '/'))
      .filter((rel) => isStrictSubpath(rel)),
  );
  // Also inspect `.git/worktrees/*/gitdir` (fast local tiny files, zero subprocesses)
  // so custom-named nested worktrees (e.g. `./wt-feat` or deep >3-level branches) are excluded too
  const wtAdminRoot = join(rootCanon, '.git', 'worktrees');
  try {
    const lst = lstatSync(wtAdminRoot);
    if (!lst.isSymbolicLink() && lst.isDirectory()) {
      for (const ent of readdirSync(wtAdminRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const gitdirFile = join(wtAdminRoot, ent.name, 'gitdir');
        try {
          const rawTarget = readFileSync(gitdirFile, 'utf-8').trim();
          if (!rawTarget) continue;
          const wtGitFile = resolve(join(wtAdminRoot, ent.name), rawTarget);
          const wtDir = canonicalizePath(dirname(wtGitFile));
          const rel = relative(rootCanon, wtDir).replace(/\\/g, '/');
          if (isStrictSubpath(rel)) prefixes.add(rel);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
  return [...prefixes];
}

async function quickProbeGitSummary(rootDir: string): Promise<{ branch: string; dirtyCount: number; activityMs: number }> {
  try {
    const [branchRes, statusRes, indexRes] = await Promise.all([
      execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: rootDir, timeout: 2000 }).catch(() => ({ stdout: '' })),
      execFileAsync('git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'], {
        cwd: rootDir,
        maxBuffer: 2 * 1024 * 1024,
        timeout: 2500,
      }).catch(() => ({ stdout: '' })),
      execFileAsync('git', ['rev-parse', '--git-path', 'index'], { cwd: rootDir, timeout: 1500 }).catch(() => ({ stdout: '' })),
    ]);

    let branch = branchRes.stdout.trim();
    if (!branch) {
      const sym = await execFileAsync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: rootDir, timeout: 1500 }).catch(() => ({ stdout: '' }));
      branch = sym.stdout.trim() || 'HEAD';
    }

    const nestedPrefixes = listDirectNestedWorktreePrefixesSync(rootDir);
    let dirtyCount = 0;
    const parts = (statusRes.stdout || '').split('\0');
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i];
      if (!entry || entry.length < 4) continue;
      const x = entry[0];
      const y = entry[1];
      const rawRel = entry.slice(3).replace(/\\/g, '/');
      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i++;
      if (rawRel.endsWith('/')) continue;
      const rel = rawRel.replace(/\/+$/, '');
      if (nestedPrefixes.some((p) => rel === p || rel.startsWith(`${p}/`))) continue;
      dirtyCount++;
    }

    let activityMs = 0;
    if (indexRes.stdout.trim()) {
      try {
        const resolvedIdx = resolve(rootDir, indexRes.stdout.trim());
        if (existsSync(resolvedIdx)) activityMs = statSync(resolvedIdx).mtimeMs;
      } catch {
        // ignore
      }
    }
    return { branch, dirtyCount, activityMs };
  } catch {
    return { branch: '', dirtyCount: 0, activityMs: 0 };
  }
}

export interface DiscoverSessionTargetsOptions {
  anchorWorkspace: string;
  extraWorkspaces?: string[];
  explicitTarget?: string;
  orderedSessionPaths?: string[];
  skipCache?: boolean;
}

interface InternalTarget extends SessionTarget {
  parentRepo: string;
  worktreeName: string;
  relRoot: string;
  activityMs: number;
  projectGroupId: string;
}

interface ConfiguredGroupMeta {
  id: string;
  name: string;
  isOther: boolean;
  order: number;
  rootPath: string;
}

/**
 * Discovers all switchable Workspace / Worktree targets for the current session:
 * 1. Anchor workspace root + all its linked/nested Git worktrees (`.worktree/*`, `git worktree list`)
 * 2. Any OTHER Git repositories / worktrees edited in the current `conversationId` (multi-project session!)
 *
 * Also computes `recommendedTarget` (auto-following the current session's latest edited repo/worktree,
 * or if the session has 0 edits and main root is clean, auto-selecting an active dirty worktree).
 */
export async function discoverSessionTargets({
  anchorWorkspace,
  extraWorkspaces = [],
  explicitTarget = '',
  orderedSessionPaths = [],
  skipCache = false,
}: DiscoverSessionTargetsOptions): Promise<SessionTargetsDiscovery> {
  const anchorCanon = anchorWorkspace && existsSync(anchorWorkspace)
    ? canonicalizePath(anchorWorkspace)
    : '';
  const extraCanons = (Array.isArray(extraWorkspaces) ? extraWorkspaces : [])
    .filter((w) => w && existsSync(w))
    .map((w) => canonicalizePath(w));
  const explicitCanon = explicitTarget && existsSync(explicitTarget)
    ? canonicalizePath(explicitTarget)
    : '';

  const explicitKey = explicitCanon || (explicitTarget ? `missing:${explicitTarget}` : '');
  const sessionSig = orderedSessionPaths.slice(-20).join('|');
  const cacheKey = `${anchorCanon}::${extraCanons.join(',')}::${explicitKey}::${orderedSessionPaths.length}:${sessionSig}`;
  const now = Date.now();
  const cached = targetsCache.get(cacheKey);
  if (!skipCache && cached && (now - cached.ts) < TARGETS_CACHE_TTL_MS) {
    return cached.value;
  }

  const targetMap = new Map<string, InternalTarget>();
  // Preserve Antigravity Project folder registration order (`anchorWorkspace` + `extraWorkspaces`)
  const configuredGroups = new Map<string, ConfiguredGroupMeta>();

  const registerConfiguredWorkspace = async (
    wsCanon: string,
  ): Promise<{ gitRoot: string; mainRepoRoot: string; groupId: string }> => {
    if (!wsCanon || !existsSync(wsCanon) || targetMap.size >= MAX_DISCOVERED_WORKTREES) {
      return { gitRoot: '', mainRepoRoot: wsCanon, groupId: '' };
    }
    let gitRoot = findNearestGitRootSync(wsCanon);
    if (!gitRoot) {
      try {
        const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: wsCanon, timeout: 2000 });
        if (stdout.trim()) gitRoot = canonicalizePath(stdout.trim());
      } catch {
        gitRoot = '';
      }
    }

    let mainRepoRoot = gitRoot || wsCanon;
    let wtItems: WorktreeListEntry[] = [];
    if (gitRoot) {
      try {
        const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], {
          cwd: gitRoot,
          timeout: 3000,
        });
        wtItems = parseWorktreeListPorcelain(stdout);
        if (wtItems.length > 0 && existsSync(wtItems[0].path)) {
          mainRepoRoot = canonicalizePath(wtItems[0].path);
        }
      } catch {
        wtItems = [];
      }
    }

    const groupId = mainRepoRoot || wsCanon;
    if (!configuredGroups.has(groupId)) {
      configuredGroups.set(groupId, {
        id: groupId,
        name: basename(groupId),
        isOther: false,
        order: configuredGroups.size,
        rootPath: groupId,
      });
    }

    const mainRepoName = basename(groupId);
    for (let i = 0; i < wtItems.length; i++) {
      const item = wtItems[i];
      if (!existsSync(item.path) || targetMap.size >= MAX_DISCOVERED_WORKTREES) continue;
      const wtCanon = canonicalizePath(item.path);
      const isMain = i === 0 || wtCanon === groupId;
      const relToMain = !isMain ? relative(groupId, wtCanon).replace(/\\/g, '/') : '';
      const insideMain = !isMain && isStrictSubpath(relToMain);
      const wtName = isMain
        ? ''
        : (insideMain ? formatWorktreeLabel(relToMain) : basename(wtCanon));
      if (!targetMap.has(wtCanon)) {
        targetMap.set(wtCanon, {
          root: wtCanon,
          kind: isMain ? 'root' : 'worktree',
          parentRepo: groupId,
          repoName: mainRepoName,
          worktreeName: wtName,
          relRoot: insideMain ? relToMain : '',
          branch: item.branch || '',
          sessionCount: 0,
          dirtyCount: 0,
          activityMs: 0,
          projectGroupId: groupId,
        });
      }
    }

    if (existsSync(groupId)) {
      if (!targetMap.has(groupId) && hasGitMarker(groupId) && targetMap.size < MAX_DISCOVERED_WORKTREES) {
        targetMap.set(groupId, {
          root: groupId,
          kind: 'root',
          parentRepo: groupId,
          repoName: mainRepoName,
          worktreeName: '',
          relRoot: '',
          branch: '',
          sessionCount: 0,
          dirtyCount: 0,
          activityMs: 0,
          projectGroupId: groupId,
        });
      }
      for (const nestedAbs of scanNestedWorktreeDirs(groupId)) {
        if (targetMap.has(nestedAbs) || targetMap.size >= MAX_DISCOVERED_WORKTREES) continue;
        const relRoot = relative(groupId, nestedAbs).replace(/\\/g, '/');
        targetMap.set(nestedAbs, {
          root: nestedAbs,
          kind: 'worktree',
          parentRepo: groupId,
          repoName: mainRepoName,
          worktreeName: formatWorktreeLabel(relRoot),
          relRoot,
          branch: '',
          sessionCount: 0,
          dirtyCount: 0,
          activityMs: 0,
          projectGroupId: groupId,
        });
      }
      // Non-git workspace fallback (if neither root nor nested worktrees have `.git`)
      const hasAnyInGroup = [...targetMap.values()].some((t) => t.projectGroupId === groupId);
      if (!hasAnyInGroup && targetMap.size < MAX_DISCOVERED_WORKTREES) {
        targetMap.set(groupId, {
          root: groupId,
          kind: 'root',
          parentRepo: groupId,
          repoName: mainRepoName,
          worktreeName: '',
          relRoot: '',
          branch: '',
          sessionCount: 0,
          dirtyCount: 0,
          activityMs: 0,
          projectGroupId: groupId,
        });
      }
    }

    return { gitRoot, mainRepoRoot: groupId, groupId };
  };

  const primaryInfo = anchorCanon
    ? await registerConfiguredWorkspace(anchorCanon)
    : { gitRoot: '', mainRepoRoot: '', groupId: '' };
  const anchorGitRoot = primaryInfo.gitRoot;
  const mainRepoRoot = primaryInfo.mainRepoRoot || anchorCanon;

  // Register every extra workspace folder attached to a multi-root Antigravity Project as a first-class project group
  const seenConfigCanons = new Set(anchorCanon ? [anchorCanon] : []);
  for (const extraCanon of extraCanons) {
    if (seenConfigCanons.has(extraCanon)) continue;
    seenConfigCanons.add(extraCanon);
    await registerConfiguredWorkspace(extraCanon);
  }

  // Discover any OTHER Git repos / worktrees touched in this conversation (`orderedSessionPaths`)!
  const seenSessionFilesPerRoot = new Map<string, Set<string>>();
  const latestSessionTargetByGroup = new Map<string, string>();
  let latestSessionTargetRoot = '';

  const nonGitConfiguredRoots = [...configuredGroups.keys()].filter((g) => !hasGitMarker(g));

  for (const rawPath of orderedSessionPaths) {
    if (!rawPath) continue;
    const absPath = canonicalizePath(rawPath);
    let ownerRoot = findNearestGitRootSync(absPath);

    if (!ownerRoot) {
      // Non-git file: attribute to any configured non-Git project folder that directly contains it
      const matchedNonGit = nonGitConfiguredRoots.find((r) => isDirectMemberOfRoot(r, absPath));
      if (matchedNonGit) {
        ownerRoot = matchedNonGit;
      } else if (anchorCanon && isDirectMemberOfRoot(anchorCanon, absPath)) {
        ownerRoot = anchorCanon;
      } else {
        continue;
      }
    } else if (!isDirectMemberOfRoot(ownerRoot, absPath)) {
      // Path was inside a now-removed `.worktree/*` child under `ownerRoot` -> do not pollute parent repo!
      continue;
    }

    if (!targetMap.has(ownerRoot) && existsSync(ownerRoot) && targetMap.size < MAX_DISCOVERED_WORKTREES) {
      // Check if this external path is a worktree of a configured project or an unowned external repo
      const linked = isLinkedWorktreeRoot(ownerRoot);
      let parentRepo = ownerRoot;
      let repoName = basename(ownerRoot);
      let wtName = '';
      if (linked) {
        const upGit = findNearestGitRootSync(dirname(ownerRoot));
        if (upGit) {
          parentRepo = upGit;
          repoName = basename(upGit);
          wtName = formatWorktreeLabel(relative(upGit, ownerRoot));
        } else {
          wtName = basename(ownerRoot);
        }
      }
      const groupId = configuredGroups.has(parentRepo) ? parentRepo : OTHER_PROJECT_GROUP_ID;
      targetMap.set(ownerRoot, {
        root: ownerRoot,
        kind: linked ? 'worktree' : 'external',
        parentRepo,
        repoName,
        worktreeName: wtName,
        relRoot: parentRepo !== ownerRoot ? relative(parentRepo, ownerRoot).replace(/\\/g, '/') : '',
        branch: '',
        sessionCount: 0,
        dirtyCount: 0,
        activityMs: 0,
        projectGroupId: groupId,
      });
    }

    const hitTarget = targetMap.get(ownerRoot);
    if (hitTarget) {
      let fileSet = seenSessionFilesPerRoot.get(ownerRoot);
      if (!fileSet) {
        fileSet = new Set();
        seenSessionFilesPerRoot.set(ownerRoot, fileSet);
      }
      fileSet.add(absPath);
      latestSessionTargetRoot = ownerRoot;
      latestSessionTargetByGroup.set(hitTarget.projectGroupId, ownerRoot);
    }
  }

  for (const [root, fileSet] of seenSessionFilesPerRoot.entries()) {
    const t = targetMap.get(root);
    if (t) t.sessionCount = fileSet.size;
  }

  // Ensure an explicitly requested custom path (via 📁 switcher) is also included
  if (explicitCanon && !targetMap.has(explicitCanon) && existsSync(explicitCanon)) {
    const gitTop = findNearestGitRootSync(explicitCanon) || explicitCanon;
    if (!targetMap.has(gitTop)) {
      const groupId = configuredGroups.has(gitTop) ? gitTop : OTHER_PROJECT_GROUP_ID;
      targetMap.set(gitTop, {
        root: gitTop,
        kind: 'external',
        parentRepo: gitTop,
        repoName: basename(gitTop),
        worktreeName: '',
        relRoot: '',
        branch: '',
        sessionCount: 0,
        dirtyCount: 0,
        activityMs: 0,
        projectGroupId: groupId,
      });
    }
  }

  // Probe lightweight Git branch & dirty file counts with bounded concurrency to avoid process spikes
  const targetList = [...targetMap.values()];
  if (targetList.length > 0) {
    const summaries = new Array<{ branch: string; dirtyCount: number; activityMs: number }>(targetList.length);
    let cursor = 0;
    const workerCount = Math.min(GIT_PROBE_CONCURRENCY, targetList.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < targetList.length) {
          const idx = cursor++;
          const t = targetList[idx];
          summaries[idx] = hasGitMarker(t.root)
            ? await quickProbeGitSummary(t.root)
            : { branch: '', dirtyCount: 0, activityMs: 0 };
        }
      }),
    );
    for (let i = 0; i < targetList.length; i++) {
      const s = summaries[i];
      if (s.branch) targetList[i].branch = s.branch;
      targetList[i].dirtyCount = s.dirtyCount;
      targetList[i].activityMs = s.activityMs;
    }
  }

  const distinctParentRepos = new Set(targetList.map((t) => t.parentRepo)).size;
  const hasMultipleProjects = distinctParentRepos > 1 || configuredGroups.size > 1;

  // Sort: configured Project folders in registration order (root first -> worktrees) -> unowned external targets
  const groupOrderOf = (t: InternalTarget): number => {
    const g = configuredGroups.get(t.projectGroupId);
    return g ? g.order : 9999;
  };
  targetList.sort((a, b) => {
    const orderA = groupOrderOf(a);
    const orderB = groupOrderOf(b);
    if (orderA !== orderB) return orderA - orderB;
    if (a.kind === 'root' && b.kind !== 'root') return -1;
    if (b.kind === 'root' && a.kind !== 'root') return 1;
    if (b.sessionCount !== a.sessionCount) return b.sessionCount - a.sessionCount;
    return a.root.localeCompare(b.root);
  });

  // Build ordered projectGroups: every configured Project folder + conditional "Other" bucket for unowned targets
  const targetsByGroup = new Map<string, InternalTarget[]>();
  for (const t of targetList) {
    const gid = t.projectGroupId || OTHER_PROJECT_GROUP_ID;
    let bucket = targetsByGroup.get(gid);
    if (!bucket) {
      bucket = [];
      targetsByGroup.set(gid, bucket);
    }
    bucket.push(t);
  }

  const pickGroupDefaultTarget = (gid: string, groupTargets: InternalTarget[]): string => {
    if (!groupTargets || groupTargets.length === 0) return '';
    const latestInGroup = latestSessionTargetByGroup.get(gid);
    if (latestInGroup && groupTargets.some((t) => t.root === latestInGroup)) return latestInGroup;
    const withSession = groupTargets.filter((t) => t.sessionCount > 0);
    if (withSession.length > 0) {
      return [...withSession].sort((a, b) => b.sessionCount - a.sessionCount || b.activityMs - a.activityMs)[0].root;
    }
    const primary = groupTargets.find((t) => t.kind === 'root') || groupTargets[0];
    if (primary && primary.dirtyCount === 0 && groupTargets.length > 1) {
      const dirtyOthers = groupTargets
        .filter((t) => t.root !== primary.root && t.dirtyCount > 0)
        .sort((a, b) => b.activityMs - a.activityMs);
      if (dirtyOthers.length > 0) return dirtyOthers[0].root;
    }
    return primary.root;
  };

  const projectGroups: ProjectGroup[] = [];
  for (const g of configuredGroups.values()) {
    const gTargets = targetsByGroup.get(g.id) || [];
    if (gTargets.length === 0) continue;
    projectGroups.push({
      id: g.id,
      name: g.name,
      isOther: false,
      order: g.order,
      rootPath: g.rootPath,
      sessionCount: gTargets.reduce((s, t) => s + (t.sessionCount || 0), 0),
      dirtyCount: gTargets.reduce((s, t) => s + (t.dirtyCount || 0), 0),
      defaultTarget: pickGroupDefaultTarget(g.id, gTargets),
      targets: gTargets.map((t) => t.root),
    });
  }
  const otherTargets = targetsByGroup.get(OTHER_PROJECT_GROUP_ID) || [];
  if (otherTargets.length > 0) {
    projectGroups.push({
      id: OTHER_PROJECT_GROUP_ID,
      name: '',
      isOther: true,
      order: 9999,
      rootPath: otherTargets[0].root,
      sessionCount: otherTargets.reduce((s, t) => s + (t.sessionCount || 0), 0),
      dirtyCount: otherTargets.reduce((s, t) => s + (t.dirtyCount || 0), 0),
      defaultTarget: pickGroupDefaultTarget(OTHER_PROJECT_GROUP_ID, otherTargets),
      targets: otherTargets.map((t) => t.root),
    });
  }

  // Auto-select recommended target when user hasn't manually picked one in this session:
  // 1. Explicit target (if valid)
  // 2. Latest target edited by the current conversation (`latestSessionTargetRoot`)
  // 3. Anchor root if it has uncommitted changes (or if no worktrees are dirty)
  // 4. Most recently active dirty worktree when anchor root is clean!
  let selectedRoot = '';
  if (explicitTarget && !existsSync(explicitTarget)) {
    // Explicit non-existent path entered in 📁 switcher -> surface directly so diff engine reports clear error
    selectedRoot = explicitTarget;
  } else if (explicitCanon) {
    const resolvedExplicit = targetMap.has(explicitCanon)
      ? explicitCanon
      : (findNearestGitRootSync(explicitCanon) || explicitCanon);
    if (targetMap.has(resolvedExplicit)) selectedRoot = resolvedExplicit;
  }
  if (!selectedRoot && latestSessionTargetRoot && targetMap.has(latestSessionTargetRoot)) {
    selectedRoot = latestSessionTargetRoot;
  }
  if (!selectedRoot) {
    const defaultAnchor = (anchorGitRoot && targetMap.has(anchorGitRoot))
      ? anchorGitRoot
      : (targetList[0]?.root || anchorCanon);
    const defaultObj = targetMap.get(defaultAnchor);
    if (defaultObj && defaultObj.dirtyCount === 0 && targetList.length > 1) {
      const dirtyWorktrees = targetList
        .filter((t) => t.root !== defaultAnchor && t.dirtyCount > 0)
        .sort((a, b) => b.activityMs - a.activityMs);
      if (dirtyWorktrees.length > 0) {
        selectedRoot = dirtyWorktrees[0].root;
      }
    }
    if (!selectedRoot) selectedRoot = defaultAnchor;
  }

  const activeProjectGroupId = targetMap.get(selectedRoot)?.projectGroupId || projectGroups[0]?.id || '';

  const value: SessionTargetsDiscovery = {
    anchorRoot: anchorGitRoot || anchorCanon,
    selectedRoot,
    latestSessionTargetRoot,
    hasMultipleProjects,
    targets: targetList,
    projectGroups,
    activeProjectGroupId,
  };
  targetsCache.set(cacheKey, { ts: now, value });
  if (targetsCache.size > 24) {
    const oldest = targetsCache.keys().next().value;
    if (oldest !== undefined) targetsCache.delete(oldest);
  }
  return value;
}
