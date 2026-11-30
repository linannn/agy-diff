import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { canonicalizePath, isStrictSubpath, resolvePathInsideRoot } from './path-safety.mjs';

const execFileAsync = promisify(execFile);

export const MAX_DISCOVERED_WORKTREES = 24;
const TARGETS_CACHE_TTL_MS = 2500;
const targetsCache = new Map(); // cacheKey -> { ts, value }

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

export function invalidateWorktreeDiscoveryCache(workspace = '') {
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
export function hasGitMarker(dirPath) {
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
export function isLinkedWorktreeRoot(dirPath) {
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
export function formatWorktreeLabel(relRoot) {
  const posix = String(relRoot || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!posix) return '';
  const stripped = posix.replace(WORKTREE_CONTAINER_PREFIX_RE, '');
  return stripped || posix;
}

/**
 * Synchronous O(depth) lookup of the nearest enclosing directory containing `.git`.
 * Returns `''` if no ancestor has a `.git` file/directory.
 */
export function findNearestGitRootSync(fileOrDirPath) {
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
export function isDirectMemberOfRoot(rootDir, absFilePath) {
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

/**
 * Parses `git worktree list --porcelain` output into structured entries.
 */
export function parseWorktreeListPorcelain(stdout) {
  const entries = [];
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

function scanNestedWorktreeDirs(baseCanon, maxDepth = 3) {
  const found = [];
  const walk = (currentDir, depth) => {
    if (depth > maxDepth || found.length >= MAX_DISCOVERED_WORKTREES) return;
    let entries;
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
export function listDirectNestedWorktreePrefixesSync(repoRoot) {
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

async function quickProbeGitSummary(rootDir) {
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
      const rel = entry.slice(3).replace(/\\/g, '/').replace(/\/+$/, '');
      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i++;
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
}) {
  const anchorCanon = anchorWorkspace && existsSync(anchorWorkspace)
    ? canonicalizePath(anchorWorkspace)
    : '';
  const extraCanons = (Array.isArray(extraWorkspaces) ? extraWorkspaces : [])
    .filter((w) => w && existsSync(w))
    .map((w) => canonicalizePath(w));
  const explicitCanon = explicitTarget && existsSync(explicitTarget)
    ? canonicalizePath(explicitTarget)
    : '';

  const sessionSig = orderedSessionPaths.slice(-20).join('|');
  const cacheKey = `${anchorCanon}::${extraCanons.join(',')}::${explicitCanon}::${orderedSessionPaths.length}:${sessionSig}`;
  const now = Date.now();
  const cached = targetsCache.get(cacheKey);
  if (!skipCache && cached && (now - cached.ts) < TARGETS_CACHE_TTL_MS) {
    return cached.value;
  }

  // Map canonical target root -> { root, kind: 'root'|'worktree'|'external', parentRepo, repoName, worktreeName, relRoot, branch, sessionCount, dirtyCount, activityMs }
  const targetMap = new Map();

  let anchorGitRoot = anchorCanon ? findNearestGitRootSync(anchorCanon) : '';
  if (!anchorGitRoot && anchorCanon) {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: anchorCanon, timeout: 2000 });
      if (stdout.trim()) anchorGitRoot = canonicalizePath(stdout.trim());
    } catch {
      anchorGitRoot = '';
    }
  }

  // Determine the main repository root if `anchorGitRoot` itself is a linked worktree or main repo
  let mainRepoRoot = anchorGitRoot || anchorCanon;
  if (anchorGitRoot) {
    try {
      const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], {
        cwd: anchorGitRoot,
        timeout: 3000,
      });
      const wtItems = parseWorktreeListPorcelain(stdout);
      if (wtItems.length > 0 && existsSync(wtItems[0].path)) {
        mainRepoRoot = canonicalizePath(wtItems[0].path);
      }
      const mainRepoName = basename(mainRepoRoot);
      for (let i = 0; i < wtItems.length; i++) {
        const item = wtItems[i];
        if (!existsSync(item.path) || targetMap.size >= MAX_DISCOVERED_WORKTREES) continue;
        const wtCanon = canonicalizePath(item.path);
        const isMain = i === 0 || wtCanon === mainRepoRoot;
        const relToMain = !isMain ? relative(mainRepoRoot, wtCanon).replace(/\\/g, '/') : '';
        const insideMain = !isMain && isStrictSubpath(relToMain);
        const wtName = isMain
          ? ''
          : (insideMain ? formatWorktreeLabel(relToMain) : basename(wtCanon));
        targetMap.set(wtCanon, {
          root: wtCanon,
          kind: isMain ? 'root' : 'worktree',
          parentRepo: mainRepoRoot,
          repoName: mainRepoName,
          worktreeName: wtName,
          relRoot: insideMain ? relToMain : '',
          branch: item.branch || '',
          sessionCount: 0,
          dirtyCount: 0,
          activityMs: 0,
        });
      }
    } catch {
      // fallback below
    }
  }

  // Ensure anchor base root is registered + scan `.worktree/*` containers (supports standalone clones in `.worktree/`)
  const scanBase = mainRepoRoot || anchorCanon;
  if (scanBase && existsSync(scanBase)) {
    if (!targetMap.has(scanBase) && hasGitMarker(scanBase)) {
      targetMap.set(scanBase, {
        root: scanBase,
        kind: 'root',
        parentRepo: scanBase,
        repoName: basename(scanBase),
        worktreeName: '',
        relRoot: '',
        branch: '',
        sessionCount: 0,
        dirtyCount: 0,
        activityMs: 0,
      });
    }
    for (const nestedAbs of scanNestedWorktreeDirs(scanBase)) {
      if (targetMap.has(nestedAbs) || targetMap.size >= MAX_DISCOVERED_WORKTREES) continue;
      const relRoot = relative(scanBase, nestedAbs).replace(/\\/g, '/');
      targetMap.set(nestedAbs, {
        root: nestedAbs,
        kind: 'worktree',
        parentRepo: scanBase,
        repoName: basename(scanBase),
        worktreeName: formatWorktreeLabel(relRoot),
        relRoot,
        branch: '',
        sessionCount: 0,
        dirtyCount: 0,
        activityMs: 0,
      });
    }
    // Non-git workspace fallback (if neither root nor nested worktrees have `.git`)
    if (targetMap.size === 0) {
      targetMap.set(scanBase, {
        root: scanBase,
        kind: 'root',
        parentRepo: scanBase,
        repoName: basename(scanBase),
        worktreeName: '',
        relRoot: '',
        branch: '',
        sessionCount: 0,
        dirtyCount: 0,
        activityMs: 0,
      });
    }
  }

  // Also register any extra workspace folders attached to a multi-root Antigravity project
  for (const extraCanon of extraCanons) {
    if (targetMap.size >= MAX_DISCOVERED_WORKTREES) break;
    const extraRoot = findNearestGitRootSync(extraCanon) || extraCanon;
    if (!targetMap.has(extraRoot)) {
      targetMap.set(extraRoot, {
        root: extraRoot,
        kind: 'external',
        parentRepo: extraRoot,
        repoName: basename(extraRoot),
        worktreeName: '',
        relRoot: '',
        branch: '',
        sessionCount: 0,
        dirtyCount: 0,
        activityMs: 0,
      });
    }
    for (const nestedAbs of scanNestedWorktreeDirs(extraRoot)) {
      if (targetMap.has(nestedAbs) || targetMap.size >= MAX_DISCOVERED_WORKTREES) continue;
      const relRoot = relative(extraRoot, nestedAbs).replace(/\\/g, '/');
      targetMap.set(nestedAbs, {
        root: nestedAbs,
        kind: 'worktree',
        parentRepo: extraRoot,
        repoName: basename(extraRoot),
        worktreeName: formatWorktreeLabel(relRoot),
        relRoot,
        branch: '',
        sessionCount: 0,
        dirtyCount: 0,
        activityMs: 0,
      });
    }
  }

  // Discover any OTHER Git repos / worktrees touched in this conversation (`orderedSessionPaths`)!
  const seenSessionFilesPerRoot = new Map(); // root -> Set<absPath>
  let latestSessionTargetRoot = '';

  for (const rawPath of orderedSessionPaths) {
    if (!rawPath) continue;
    const absPath = canonicalizePath(rawPath);
    let ownerRoot = findNearestGitRootSync(absPath);

    if (!ownerRoot) {
      // Non-git file: attribute to anchorCanon if strictly inside it (excluding removed .worktree/* containers)
      if (anchorCanon && isDirectMemberOfRoot(anchorCanon, absPath)) {
        ownerRoot = anchorCanon;
      } else {
        continue;
      }
    } else if (!isDirectMemberOfRoot(ownerRoot, absPath)) {
      // Path was inside a now-removed `.worktree/*` child under `ownerRoot` -> do not pollute parent repo!
      continue;
    }

    if (!targetMap.has(ownerRoot) && existsSync(ownerRoot) && targetMap.size < MAX_DISCOVERED_WORKTREES) {
      // Check if this external path is a worktree of some other repo or a standalone repo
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
      });
    }

    if (targetMap.has(ownerRoot)) {
      if (!seenSessionFilesPerRoot.has(ownerRoot)) seenSessionFilesPerRoot.set(ownerRoot, new Set());
      seenSessionFilesPerRoot.get(ownerRoot).add(absPath);
      latestSessionTargetRoot = ownerRoot;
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
      });
    }
  }

  // Probe lightweight Git branch & dirty file counts in parallel when multiple targets exist
  const targetList = [...targetMap.values()];
  if (targetList.length > 0) {
    const summaries = await Promise.all(
      targetList.map((t) => (hasGitMarker(t.root) ? quickProbeGitSummary(t.root) : Promise.resolve({ branch: '', dirtyCount: 0, activityMs: 0 }))),
    );
    for (let i = 0; i < targetList.length; i++) {
      const s = summaries[i];
      if (s.branch) targetList[i].branch = s.branch;
      targetList[i].dirtyCount = s.dirtyCount;
      targetList[i].activityMs = s.activityMs;
    }
  }

  const distinctParentRepos = new Set(targetList.map((t) => t.parentRepo)).size;
  const hasMultipleProjects = distinctParentRepos > 1;

  // Sort: primary repo root first -> its worktrees -> external repos touched in session
  targetList.sort((a, b) => {
    const groupA = a.parentRepo === mainRepoRoot ? 0 : 1;
    const groupB = b.parentRepo === mainRepoRoot ? 0 : 1;
    if (groupA !== groupB) return groupA - groupB;
    if (a.kind === 'root' && b.kind !== 'root') return -1;
    if (b.kind === 'root' && a.kind !== 'root') return 1;
    if (b.sessionCount !== a.sessionCount) return b.sessionCount - a.sessionCount;
    return a.root.localeCompare(b.root);
  });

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

  const value = {
    anchorRoot: mainRepoRoot || anchorCanon,
    selectedRoot,
    latestSessionTargetRoot,
    hasMultipleProjects,
    targets: targetList,
  };
  targetsCache.set(cacheKey, { ts: now, value });
  if (targetsCache.size > 24) {
    targetsCache.delete(targetsCache.keys().next().value);
  }
  return value;
}
