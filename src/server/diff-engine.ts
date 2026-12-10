import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileStemOf, lineMatchesSymbol, splitTextLines } from '../shared/text-utils.ts';
import type {
  AstSymbol,
  ChangedMethodSummary,
  DiffFileCard,
  DiffHunk,
  DiffLine,
  SingleFileDiffResult,
  WorkspaceDiffResult,
} from '../shared/types.ts';
import { extractAstSymbols } from './ast-parser.ts';
import { highlightHunks } from './highlighter.ts';
import { annotateHunksWithSymbols } from './hunk-annotator.ts';
import { canonicalizePath, resolvePathInsideRoot } from './path-safety.ts';
import { listDirectNestedWorktreePrefixesSync } from './worktree-discovery.ts';

const execFileAsync = promisify(execFile);
const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const GIT_DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '-U3', '--no-color'];

const GENERATED_PATTERNS = [
  /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|go\.sum|gradle\.lockfile)$/i,
  /\.min\.(?:js|css)$/i,
  /\.map$/i,
  /\.pb\.(?:go|ts|js)$/i,
  /_pb2\.py$/i,
];

export function isGeneratedPath(relPath: string): boolean {
  return GENERATED_PATTERNS.some((re) => re.test(relPath));
}

interface GitRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: string | number;
}

async function runGit(cwd: string, args: string[]): Promise<GitRunResult> {
  try {
    // Disable quotepath (keep UTF-8 filenames) AND enforce literal pathspecs (prevent `:(top)` magic)
    const { stdout } = await execFileAsync('git', ['--literal-pathspecs', '-c', 'core.quotepath=false', ...args], {
      cwd,
      maxBuffer: 12 * 1024 * 1024,
      timeout: 6000,
    });
    return { ok: true, stdout, stderr: '', code: '' };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string; code?: string | number };
    return {
      ok: false,
      stdout: e?.stdout || '',
      stderr: e?.stderr || e?.message || '',
      code: e?.code || '',
    };
  }
}

function isUnbornHeadError(res: GitRunResult | null): boolean {
  return /unknown revision|bad revision|ambiguous argument 'HEAD'|needed a single revision/i.test(res?.stderr || '');
}

function isMaxBufferError(res: GitRunResult | null): boolean {
  return Boolean(
    res && (
      res.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      || res.code === 'ERR_CHILD_PROCESS_STDOUT_MAXBUFFER'
      || /maxBuffer/i.test(res.stderr || '')
    ),
  );
}

const GIT_ESC_MAP: Record<string, number> = { n: 10, r: 13, t: 9, '\\': 92, '"': 34 };

/**
 * Unquotes a Git C-style quoted path (when a filename contains tabs, quotes, backslashes, etc.).
 */
function unescapeGitPath(raw: string): string {
  let s = String(raw || '');
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1);
    const bytes: number[] = [];
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\' && i + 1 < s.length) {
        const next = s[i + 1];
        if (/[0-7]/.test(next) && i + 3 < s.length && /^[0-7]{3}$/.test(s.slice(i + 1, i + 4))) {
          bytes.push(Number.parseInt(s.slice(i + 1, i + 4), 8));
          i += 3;
        } else {
          if (GIT_ESC_MAP[next] !== undefined) {
            bytes.push(GIT_ESC_MAP[next]);
          } else {
            bytes.push(...Buffer.from(next, 'utf-8'));
          }
          i++;
        }
      } else {
        bytes.push(...Buffer.from(s[i], 'utf-8'));
      }
    }
    return Buffer.from(bytes).toString('utf-8');
  }
  return s;
}

function stripDiffPrefix(rawHeaderPath: string, prefix: string): string {
  // Git appends a trailing `\t` on `---`/`+++` headers when filenames contain spaces; preserve literal spaces!
  const cleaned = String(rawHeaderPath || '').replace(/\r+$/, '').replace(/\t+$/, '');
  const unquoted = unescapeGitPath(cleaned);
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

export interface ParsedDiffFile {
  path: string;
  oldPath: string;
  added: number;
  removed: number;
  hunks: DiffHunk[];
  changedRanges: Array<{ start: number; end: number }>;
  isConflict?: boolean;
  isUntracked?: boolean;
}

export function parseUnifiedDiff(diffText: string): Map<string, ParsedDiffFile> {
  const files = new Map<string, ParsedDiffFile>();
  const lines = String(diffText || '').split(/\r?\n/);
  let current: ParsedDiffFile | null = null;
  let currentKey = '';
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  const setCurrentPath = (newPath: string): void => {
    if (!current || !newPath || newPath === '/dev/null' || newPath === currentKey) return;
    files.delete(currentKey);
    current.path = newPath;
    currentKey = newPath;
    files.set(currentKey, current);
  };

  for (const line of lines) {
    // Handle `diff --git`, plus combined merge-conflict headers (`diff --cc`, `diff --combined`)
    // so conflict sections NEVER bleed into the previous file's active hunk!
    if (line.startsWith('diff --')) {
      current = null;
      currentKey = '';
      currentHunk = null;

      if (line.startsWith('diff --git ')) {
        // Require explicit quotes on the quoted branch so unquoted filenames with spaces fall through to m2
        const m1 = /^diff --git ("(?:\\.|[^"])+"|\S+) ("(?:\\.|[^"])+"|\S+)$/.exec(line);
        let relPath = line.slice(11);
        if (m1) {
          relPath = stripDiffPrefix(m1[2], 'b/');
        } else {
          const m2 = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
          if (m2) relPath = unescapeGitPath(m2[2]);
        }
        current = {
          path: relPath,
          oldPath: '',
          added: 0,
          removed: 0,
          hunks: [],
          changedRanges: [],
        };
        currentKey = relPath;
        files.set(currentKey, current);
      } else if (line.startsWith('diff --cc ') || line.startsWith('diff --combined ')) {
        const rawP = line.startsWith('diff --cc ') ? line.slice(10) : line.slice(16);
        const relPath = unescapeGitPath(rawP.trim());
        if (relPath) {
          current = {
            path: relPath,
            oldPath: '',
            added: 0,
            removed: 0,
            hunks: [],
            changedRanges: [],
            isConflict: true,
          };
          currentKey = relPath;
          files.set(currentKey, current);
        }
      }
      continue;
    }
    if (!current) continue;

    // File-level metadata headers appear only BEFORE any hunk
    if (!currentHunk) {
      if (line.startsWith('rename from ')) {
        current.oldPath = unescapeGitPath(line.slice(12));
        continue;
      }
      if (line.startsWith('rename to ')) {
        setCurrentPath(unescapeGitPath(line.slice(10)));
        continue;
      }
      if (line.startsWith('--- ')) {
        const oldP = stripDiffPrefix(line.slice(4), 'a/');
        if (oldP && oldP !== '/dev/null' && !current.oldPath) {
          current.oldPath = oldP;
        }
        continue;
      }
      if (line.startsWith('+++ ')) {
        const newP = stripDiffPrefix(line.slice(4), 'b/');
        if (newP && newP !== '/dev/null') {
          setCurrentPath(newP);
        } else if (current.oldPath) {
          setCurrentPath(current.oldPath);
        }
        continue;
      }
    }

    if (line.startsWith('@@ ')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[3]);
        const newCount = m[4] !== undefined ? Number(m[4]) : 1;
        current.changedRanges.push({ start: newLine, end: Math.max(newLine, newLine + newCount - 1) });
        currentHunk = {
          header: line,
          context: (m[5] || '').trim(),
          oldStart: oldLine,
          newStart: newLine,
          lines: [],
        };
        current.hunks.push(currentHunk);
      }
      continue;
    }

    if (line.startsWith('@@@ ')) {
      // Combined conflict hunk header: reset hunk state so raw conflict markers aren't misparsed as unified diff
      currentHunk = null;
      continue;
    }

    if (!currentHunk) continue;

    // Inside an active hunk, EVERY line starting with '+' or '-' is real diff content
    // (including `++i;`, `--i;`, SQL `-- comment`, Markdown `---`).
    if (line.startsWith('+')) {
      current.added++;
      currentHunk.lines.push({ type: 'add', oldLine: null, newLine, text: line.slice(1) });
      newLine++;
    } else if (line.startsWith('-')) {
      current.removed++;
      currentHunk.lines.push({
        type: 'del',
        oldLine,
        newLine: null,
        anchorNewLine: Math.max(1, newLine),
        text: line.slice(1),
      });
      oldLine++;
    } else if (line.startsWith(' ')) {
      currentHunk.lines.push({ type: 'ctx', oldLine, newLine, text: line.slice(1) });
      oldLine++;
      newLine++;
    }
  }
  return files;
}

/**
 * Parses `git status --porcelain=v1 -z -uall` (NUL-delimited, zero quoting ambiguity,
 * preserves leading/trailing spaces in filenames, and captures rename oldPath).
 */
export function parseStatusMapZ(statusStdout: string): {
  statusMap: Map<string, string>;
  renameMap: Map<string, string>;
} {
  const statusMap = new Map<string, string>(); // relPath -> statusCode
  const renameMap = new Map<string, string>(); // newRelPath -> oldRelPath
  const parts = String(statusStdout || '').split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const relPath = entry.slice(3);
    const code = `${x}${y}`.trim() || 'M';
    statusMap.set(relPath, code);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const oldPath = parts[i + 1];
      if (oldPath) {
        renameMap.set(relPath, oldPath);
        i++;
      }
    }
  }
  return { statusMap, renameMap };
}

function collectUntrackedRenameSources(
  statusMap: Map<string, string>,
  renameMap: Map<string, string>,
): Set<string> {
  const sources = new Set<string>();
  for (const [newPath, oldPath] of renameMap.entries()) {
    if (statusMap.get(oldPath) === '??' && (statusMap.get(newPath) || '').includes('R')) {
      sources.add(oldPath);
    }
  }
  return sources;
}

/**
 * Returns true when `safeRel` is both an untracked (`??`) working-tree file and the
 * rename source (`oldPath`) of a staged rename (e.g. `git mv api.ts impl.ts` followed
 * by creating a new untracked compatibility shim at `api.ts`).
 */
export async function isUntrackedRenameSource(repoRoot: string, safeRel: string): Promise<boolean> {
  if (!repoRoot || !safeRel) return false;
  const statusRes = await runGit(repoRoot, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall']);
  if (!statusRes.ok || !statusRes.stdout) return false;
  const { statusMap, renameMap } = parseStatusMapZ(statusRes.stdout);
  return collectUntrackedRenameSources(statusMap, renameMap).has(safeRel);
}

function safeReadRepoTextFile(repoRoot: string, relPath: string, absPath: string): string | null {
  try {
    const lst = lstatSync(absPath);
    // Never follow symlinks when reading tracked files for AST (prevents symlink escape & FIFO/device DoS)
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 512 * 1024) {
      return null;
    }
    const checked = resolvePathInsideRoot(repoRoot, relPath, { allowMissing: false });
    if (!checked.ok) return null;
    const content = readFileSync(checked.absPath, 'utf-8');
    if (content.includes('\0')) return null;
    return content;
  } catch {
    return null;
  }
}

function isPathCoveredByChildWorktree(relPath: string, childRelPrefixes: string[]): boolean {
  if (!childRelPrefixes || childRelPrefixes.length === 0) return false;
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  for (const prefix of childRelPrefixes) {
    if (norm === prefix || norm.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

export interface AnalyzeWorkspaceDiffOptions {
  ifNoneMatch?: string;
  agentTouchedSet?: Set<string>;
  agentStateUpdatedAt?: number;
  inlinePreviewFiles?: number;
  previewLines?: number;
}

interface InternalFileCard extends DiffFileCard {
  _rawHunks?: DiffHunk[];
  _isUntracked?: boolean;
  _allSymbols?: AstSymbol[];
  _stem?: string;
}

/**
 * Lightweight single-target workspace summary: returns file list + AST-extracted changed symbols
 * + Shiki-highlighted top-6 previews without inlining huge lockfiles/diffs.
 * Ignores any nested `.worktree/*` child Git checkouts when viewing the parent root repo.
 */
export async function analyzeWorkspaceDiff(
  workspaceDir: string,
  opts: AnalyzeWorkspaceDiffOptions = {},
): Promise<WorkspaceDiffResult> {
  const dir = canonicalizePath(workspaceDir);
  if (!existsSync(dir)) {
    return { ok: false, workspace: dir, isGitRepo: false, error: `路径不存在: ${dir}`, files: [], etag: '' };
  }

  const topRes = await runGit(dir, ['rev-parse', '--show-toplevel']);
  if (!topRes.ok || !topRes.stdout.trim()) {
    return { ok: false, workspace: dir, isGitRepo: false, error: '当前目录不是 Git 仓库', files: [], etag: '' };
  }
  const repoRoot = canonicalizePath(topRes.stdout.trim());
  const childWorktreePrefixes = listDirectNestedWorktreePrefixesSync(repoRoot);

  // Fast idle-poll pre-check: avoid spawning a multi-MB `git diff HEAD` every 2.5s when nothing changed!
  const [headRevRes, branchRes, statusRes, indexPathRes] = await Promise.all([
    runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']),
    runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(repoRoot, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall']),
    runGit(repoRoot, ['rev-parse', '--git-path', 'index']),
  ]);

  const headCommit = headRevRes.ok ? headRevRes.stdout.trim() : 'UNBORN';
  let branch = branchRes.ok ? branchRes.stdout.trim() : '';
  if (!branch) {
    const symRef = await runGit(repoRoot, ['symbolic-ref', '--short', 'HEAD']);
    branch = symRef.ok ? symRef.stdout.trim() : 'HEAD';
  }

  if (!statusRes.ok) {
    return {
      ok: false,
      error: statusRes.stderr.trim() || 'git status 执行失败',
      workspace: repoRoot,
      branch,
      isGitRepo: true,
    };
  }
  const statusStdout = statusRes.stdout;
  const { statusMap: rawStatusMap, renameMap: rawRenameMap } = parseStatusMapZ(statusStdout);
  const statusMap = new Map<string, string>();
  const renameMap = new Map<string, string>();
  for (const [relPath, code] of rawStatusMap.entries()) {
    if (relPath.endsWith('/') || isPathCoveredByChildWorktree(relPath, childWorktreePrefixes)) continue;
    statusMap.set(relPath, code);
    const oldRename = rawRenameMap.get(relPath);
    if (oldRename !== undefined) renameMap.set(relPath, oldRename);
  }

  let indexMtime = '0';
  if (indexPathRes.ok && indexPathRes.stdout.trim()) {
    try {
      // `git rev-parse --git-path index` returns an absolute path inside `.git/worktrees/<name>/index` for worktrees!
      const idxAbs = resolve(repoRoot, indexPathRes.stdout.trim());
      if (existsSync(idxAbs)) indexMtime = String(statSync(idxAbs).mtimeMs);
    } catch {
      // ignore
    }
  }

  // Fingerprint ALL dirty & untracked files (mtimeMs + size) so edits invalidate ETag immediately without running git diff!
  const dirtyStats: string[] = [];
  for (const relPath of statusMap.keys()) {
    const rawAbs = join(repoRoot, relPath);
    try {
      const lst = lstatSync(rawAbs);
      dirtyStats.push(`${relPath}:${lst.mtimeMs}:${lst.size}`);
    } catch {
      dirtyStats.push(`${relPath}:missing`);
    }
  }

  const agentSet = opts.agentTouchedSet instanceof Set ? opts.agentTouchedSet : new Set<string>();
  const agentListSig = [...agentSet].sort().join('\n');

  const etag = createHash('sha1')
    .update(repoRoot)
    .update('\0')
    .update(headCommit)
    .update('\0')
    .update(branch)
    .update('\0')
    .update(indexMtime)
    .update('\0')
    .update(statusStdout)
    .update('\0')
    .update(dirtyStats.join('\n'))
    .update('\0')
    .update(agentListSig)
    .update('\0')
    .update(String(opts.agentStateUpdatedAt || 0))
    .digest('hex')
    .slice(0, 16);

  if (opts.ifNoneMatch && opts.ifNoneMatch === etag) {
    return {
      ok: true,
      unchanged: true,
      etag,
      workspace: repoRoot,
      branch,
      isGitRepo: true,
    };
  }

  let diffRes: GitRunResult | null = null;
  let diffTooLarge = false;
  if (statusMap.size > 0) {
    if (headCommit === 'UNBORN') {
      diffRes = await runGit(repoRoot, ['diff', ...GIT_DIFF_FLAGS, EMPTY_TREE_HASH]);
      if (!diffRes.ok) {
        if (isMaxBufferError(diffRes)) {
          diffTooLarge = true;
        } else {
          diffRes = await runGit(repoRoot, ['diff', ...GIT_DIFF_FLAGS]);
          if (!diffRes.ok && isMaxBufferError(diffRes)) {
            diffTooLarge = true;
          }
        }
      }
    } else {
      diffRes = await runGit(repoRoot, ['diff', ...GIT_DIFF_FLAGS, 'HEAD']);
      if (!diffRes.ok) {
        if (isUnbornHeadError(diffRes)) {
          diffRes = await runGit(repoRoot, ['diff', ...GIT_DIFF_FLAGS, EMPTY_TREE_HASH]);
          if (!diffRes.ok && isMaxBufferError(diffRes)) {
            diffTooLarge = true;
          }
        } else if (isMaxBufferError(diffRes)) {
          diffTooLarge = true;
        }
      }
    }
    if (diffRes && !diffRes.ok && !diffTooLarge) {
      return {
        ok: false,
        error: diffRes.stderr.trim() || 'git diff 执行失败',
        workspace: repoRoot,
        branch,
        isGitRepo: true,
      };
    }
  }
  const diffStdout = diffTooLarge ? '' : (diffRes?.stdout || '');

  // When diffTooLarge, avoid parsing truncated mid-stream output; populate all tracked files as lazy placeholders
  const parsedMap = diffTooLarge ? new Map<string, ParsedDiffFile>() : parseUnifiedDiff(diffStdout);
  for (const k of [...parsedMap.keys()]) {
    if (isPathCoveredByChildWorktree(k, childWorktreePrefixes)) {
      parsedMap.delete(k);
    }
  }

  if (diffTooLarge) {
    for (const [relPath, code] of statusMap.entries()) {
      if (code !== '??' && !parsedMap.has(relPath)) {
        parsedMap.set(relPath, {
          path: relPath,
          oldPath: renameMap.get(relPath) || '',
          added: 0,
          removed: 0,
          hunks: [],
          changedRanges: [],
        });
      }
    }
  } else {
    // Preserve tracked files whose working-tree edits cancel out staged changes (`MM` where HEAD == worktree != index)
    const missingTracked: string[] = [];
    for (const [relPath, code] of statusMap.entries()) {
      if (code !== '??' && !parsedMap.has(relPath)) {
        missingTracked.push(relPath);
      }
    }
    if (missingTracked.length > 0) {
      const cachedDiffRes = await runGit(repoRoot, ['diff', ...GIT_DIFF_FLAGS, '--cached', '--', ...missingTracked]);
      if (cachedDiffRes.ok && cachedDiffRes.stdout.trim()) {
        const cachedParsed = parseUnifiedDiff(cachedDiffRes.stdout);
        for (const [k, info] of cachedParsed.entries()) {
          if (!isPathCoveredByChildWorktree(k, childWorktreePrefixes) && !parsedMap.has(k)) {
            parsedMap.set(k, info);
          }
        }
      }
      for (const relPath of missingTracked) {
        if (!parsedMap.has(relPath)) {
          parsedMap.set(relPath, {
            path: relPath,
            oldPath: renameMap.get(relPath) || '',
            added: 0,
            removed: 0,
            hunks: [],
            changedRanges: [],
          });
        }
      }
    }
  }

  const untrackedRenameSources = collectUntrackedRenameSources(statusMap, renameMap);
  const untrackedContentMap = new Map<string, { lineCount: number; content: string; lines: string[] }>();
  for (const [relPath, code] of statusMap.entries()) {
    const isUntrackedRenameSrc = untrackedRenameSources.has(relPath);
    if (code === '??' && (!parsedMap.has(relPath) || isUntrackedRenameSrc)) {
      if (isUntrackedRenameSrc) {
        parsedMap.delete(relPath);
      }
      const absPath = join(repoRoot, relPath);
      const content = safeReadRepoTextFile(repoRoot, relPath, absPath);
      if (content !== null) {
        const lines = splitTextLines(content);
        untrackedContentMap.set(relPath, { lineCount: lines.length, content, lines });
        parsedMap.set(relPath, {
          path: relPath,
          oldPath: '',
          added: lines.length,
          removed: 0,
          hunks: [],
          changedRanges: [],
          isUntracked: true,
        });
      } else {
        // Keep untracked regular binary or >512KB files visible in the file list (never follow symlinks!)
        try {
          const lst = lstatSync(absPath);
          if (!lst.isSymbolicLink() && lst.isFile() && resolvePathInsideRoot(repoRoot, relPath, { allowMissing: false }).ok) {
            parsedMap.set(relPath, {
              path: relPath,
              oldPath: '',
              added: 0,
              removed: 0,
              hunks: [],
              changedRanges: [],
              isUntracked: true,
            });
          }
        } catch {
          // ignore inaccessible untracked entry
        }
      }
    }
  }

  const files: InternalFileCard[] = [];
  for (const [relPath, info] of parsedMap.entries()) {
    const absPath = join(repoRoot, relPath);
    const status = statusMap.get(relPath) || 'M';
    const oldPath = renameMap.get(relPath) || info.oldPath || '';
    const isDeleted = status === 'D' || !existsSync(absPath);
    const isGenerated = isGeneratedPath(relPath);
    const stem = fileStemOf(relPath);
    let astEngine = 'none';
    let lang = '';
    let allAstSymbols: AstSymbol[] = [];
    const touchedMethods: ChangedMethodSummary[] = [];

    if (!isDeleted && !isGenerated && (info.isUntracked || info.hunks.length > 0)) {
      try {
        const src = untrackedContentMap.get(relPath)?.content ?? safeReadRepoTextFile(repoRoot, relPath, absPath);
        if (src !== null) {
          const ast = await extractAstSymbols(src, absPath);
          astEngine = ast.engine;
          lang = ast.lang;
          allAstSymbols = ast.symbols || [];

          const addedLinesSet = new Set<number>();
          for (const h of info.hunks) {
            for (const l of h.lines) {
              if (l.type === 'add' && l.newLine != null) addedLinesSet.add(l.newLine);
            }
          }

          const callables = ast.symbols.filter((s) => s.kind !== 'class');
          for (const sym of callables) {
            let added = 0;
            let removed = 0;
            let firstChangedLine = sym.nameLine || sym.startLine;
            let foundChange = false;

            if (info.isUntracked) {
              added = Math.max(1, sym.endLine - sym.startLine + 1);
              firstChangedLine = sym.nameLine || sym.startLine;
            } else {
              for (const h of info.hunks) {
                for (const l of h.lines) {
                  if (l.type === 'ctx') continue;
                  if (lineMatchesSymbol(l, sym, addedLinesSet)) {
                    const ln = l.newLine ?? l.anchorNewLine ?? sym.startLine;
                    if (l.type === 'add') {
                      added++;
                      if (!foundChange) {
                        firstChangedLine = ln;
                        foundChange = true;
                      }
                    } else if (l.type === 'del') {
                      removed++;
                      if (!foundChange) {
                        firstChangedLine = ln;
                        foundChange = true;
                      }
                    }
                  }
                }
              }
            }

            if (added > 0 || removed > 0) {
              const displayClass = sym.className && sym.className !== stem
                ? (sym.className.startsWith(`${stem}.`) ? sym.className.slice(stem.length + 1) : sym.className)
                : '';
              touchedMethods.push({
                kind: sym.kind,
                name: sym.name,
                className: sym.className,
                displayClass,
                fullName: sym.fullName,
                params: sym.params,
                returnType: sym.returnType,
                startLine: sym.startLine,
                endLine: sym.endLine,
                nameLine: sym.nameLine,
                jumpLine: firstChangedLine,
                added,
                removed,
              });
            }
          }
        }
      } catch {
        // keep file entry even if AST fails
      }
    }

    const firstChangedObj = info.hunks[0]?.lines.find((l) => l.type !== 'ctx');
    const firstChangedLine = info.isUntracked
      ? (touchedMethods[0]?.jumpLine || 1)
      : (firstChangedObj?.newLine ?? firstChangedObj?.anchorNewLine ?? info.hunks[0]?.newStart ?? 1);

    const diffLineCount = info.isUntracked
      ? info.added
      : info.hunks.reduce((acc, h) => acc + h.lines.length, 0);

    files.push({
      path: relPath,
      oldPath,
      absPath,
      status,
      isDeleted,
      isGenerated,
      added: info.added,
      removed: info.removed,
      diffLineCount,
      firstChangedLine,
      astEngine,
      lang,
      touchedByAgent: agentSet.has(absPath),
      methods: touchedMethods,
      _rawHunks: info.hunks,
      _isUntracked: Boolean(info.isUntracked),
      _allSymbols: allAstSymbols,
      _stem: stem,
    });
  }

  files.sort((a, b) => {
    const rank = (f: InternalFileCard): number => {
      if (f.isDeleted) return 3;
      if (f.isGenerated) return 2;
      if (f.touchedByAgent) return 0;
      return 1;
    };
    const r = rank(a) - rank(b);
    return r !== 0 ? r : a.path.localeCompare(b.path);
  });

  const inlineLimit = opts.inlinePreviewFiles ?? 6;
  const previewLineCap = opts.previewLines ?? 60;
  let inlinedCount = 0;

  for (const f of files) {
    const rawHunks = f._rawHunks || [];
    const isUntracked = f._isUntracked;
    const allSyms = f._allSymbols || [];
    const stem = f._stem || '';
    delete f._rawHunks;
    delete f._isUntracked;
    delete f._allSymbols;
    delete f._stem;

    const untracked = untrackedContentMap.get(f.path);
    const hasInlineableContent = isUntracked
      ? Boolean(untracked && untracked.lines.length > 0)
      : rawHunks.length > 0;

    if (inlinedCount < inlineLimit && !f.isGenerated && !f.isDeleted && hasInlineableContent) {
      let total = 0;
      let sliced: DiffHunk[] = [];
      if (isUntracked && untracked) {
        const allLines = untracked.lines;
        total = allLines.length;
        sliced = [
          {
            header: `@@ -0,0 +1,${allLines.length} @@ (新文件)`,
            oldStart: 0,
            newStart: 1,
            lines: allLines.slice(0, previewLineCap).map((text, idx) => ({
              type: 'add',
              oldLine: null,
              newLine: idx + 1,
              text,
            })),
          },
        ];
      } else {
        for (const h of rawHunks) total += h.lines.length;
        let rem = previewLineCap;
        for (const h of rawHunks) {
          if (rem <= 0) break;
          if (h.lines.length <= rem) {
            sliced.push(h);
            rem -= h.lines.length;
          } else {
            sliced.push({ ...h, lines: h.lines.slice(0, rem) });
            rem = 0;
          }
        }
      }
      const annotated = annotateHunksWithSymbols(sliced, allSyms, stem);
      const highlighted = await highlightHunks(annotated, f.path);
      const shown = highlighted.reduce((s, h) => s + h.lines.length, 0);
      const omitted = Math.max(0, total - shown);
      f.previewDiff = {
        ok: true,
        hunks: highlighted,
        totalLines: total,
        shownLines: shown,
        truncated: omitted > 0,
        omittedLines: omitted,
      };
      inlinedCount++;
    }
  }

  const codeFiles = files.filter((f) => !f.isGenerated && !f.isDeleted);

  return {
    ok: true,
    unchanged: false,
    etag,
    workspace: repoRoot,
    branch,
    isGitRepo: true,
    diffTooLarge,
    totalFiles: files.length,
    codeFilesCount: codeFiles.length,
    hiddenNoiseCount: files.length - codeFiles.length,
    totalAdded: files.reduce((s, f) => s + f.added, 0),
    totalRemoved: files.reduce((s, f) => s + f.removed, 0),
    agentTouchedCount: files.filter((f) => f.touchedByAgent).length,
    files,
  };
}

export interface SingleFileDiffOptions {
  maxLines?: number;
  full?: boolean;
  oldPath?: string;
}

/**
 * On-demand single-file Diff loader so the overview payload stays tiny and fast.
 * Enforces strict path containment within `repoRoot` (blocking path traversal / symlink escapes).
 */
export async function getSingleFileDiff(
  workspaceDir: string,
  relPath: string,
  { maxLines = 200, full = false, oldPath = '' }: SingleFileDiffOptions = {},
): Promise<SingleFileDiffResult> {
  const dir = canonicalizePath(workspaceDir);
  if (!existsSync(dir)) {
    return { ok: false, error: '工作区路径不存在' };
  }
  const topRes = await runGit(dir, ['rev-parse', '--show-toplevel']);
  if (!topRes.ok || !topRes.stdout.trim()) {
    return { ok: false, error: '当前目录不是 Git 仓库' };
  }
  const repoRoot = canonicalizePath(topRes.stdout.trim());

  const leafCheck = resolvePathInsideRoot(repoRoot, relPath, { allowMissing: true, resolveLeafSymlink: false });
  if (!leafCheck.ok) {
    return { ok: false, error: leafCheck.error };
  }
  const realCheck = resolvePathInsideRoot(repoRoot, relPath, { allowMissing: true, resolveLeafSymlink: true });
  if (!realCheck.ok) {
    return { ok: false, error: realCheck.error };
  }

  const safeRel = leafCheck.relPath;
  const absPath = leafCheck.absPath;
  const limit = full ? 4000 : Math.max(50, maxLines);

  const pathspecs = [safeRel];
  if (oldPath && typeof oldPath === 'string' && oldPath !== safeRel) {
    const oldCheck = resolvePathInsideRoot(repoRoot, oldPath, { allowMissing: true, resolveLeafSymlink: false });
    if (oldCheck.ok) pathspecs.unshift(oldCheck.relPath);
  }

  const diffArgs = ['diff', ...GIT_DIFF_FLAGS, ...(pathspecs.length > 1 ? ['-M'] : [])];
  let diffRes = await runGit(repoRoot, [...diffArgs, 'HEAD', '--', ...pathspecs]);
  if (!diffRes.ok) {
    if (isMaxBufferError(diffRes)) {
      return {
        ok: true,
        path: safeRel,
        hunks: [],
        totalLines: 0,
        truncated: true,
        omittedLines: 0,
        reason: '单文件差异过大（>12MB），建议直接在外部 IDE 打开查看',
        reasonCode: 'diffTooLarge',
        hasGitDiff: true,
      };
    }
    if (isUnbornHeadError(diffRes)) {
      diffRes = await runGit(repoRoot, [...diffArgs, EMPTY_TREE_HASH, '--', ...pathspecs]);
      if (!diffRes.ok) {
        if (isMaxBufferError(diffRes)) {
          return {
            ok: true,
            path: safeRel,
            hunks: [],
            totalLines: 0,
            truncated: true,
            omittedLines: 0,
            reason: '单文件差异过大（>12MB），建议直接在外部 IDE 打开查看',
            reasonCode: 'diffTooLarge',
            hasGitDiff: true,
          };
        }
        diffRes = await runGit(repoRoot, [...diffArgs, '--', ...pathspecs]);
      }
    }
  }
  if (!diffRes.ok) {
    if (isMaxBufferError(diffRes)) {
      return {
        ok: true,
        path: safeRel,
        hunks: [],
        totalLines: 0,
        truncated: true,
        omittedLines: 0,
        reason: '单文件差异过大（>12MB），建议直接在外部 IDE 打开查看',
        reasonCode: 'diffTooLarge',
        hasGitDiff: true,
      };
    }
    return { ok: false, error: diffRes.stderr.trim() || 'git diff 执行失败' };
  }

  let hunks: DiffHunk[] = [];
  let hasGitDiff = false;
  const rawDiffStdout = diffRes.stdout && diffRes.stdout.trim() ? diffRes.stdout : '';
  const skipDeletedForUntrackedRename = Boolean(
    rawDiffStdout
      && (!oldPath || oldPath === safeRel)
      && /^deleted file mode /m.test(rawDiffStdout)
      && existsSync(absPath)
      && await isUntrackedRenameSource(repoRoot, safeRel),
  );
  if (rawDiffStdout && !skipDeletedForUntrackedRename) {
    hasGitDiff = true;
    const parsed = parseUnifiedDiff(rawDiffStdout);
    const info = parsed.get(safeRel) || [...parsed.values()][0];
    hunks = info?.hunks || [];
  } else {
    const trackedCheck = await runGit(repoRoot, ['ls-files', '--error-unmatch', '--', safeRel]);
    if (trackedCheck.ok) {
      // Fallback to staged diff when working-tree matches HEAD (`MM` net-zero) or file is staged-then-deleted (`AD`)
      const cachedRes = await runGit(repoRoot, [...diffArgs, '--cached', '--', ...pathspecs]);
      if (!cachedRes.ok) {
        if (isMaxBufferError(cachedRes)) {
          return {
            ok: true,
            path: safeRel,
            hunks: [],
            totalLines: 0,
            truncated: true,
            omittedLines: 0,
            reason: '单文件差异过大（>12MB），建议直接在外部 IDE 打开查看',
            reasonCode: 'diffTooLarge',
            hasGitDiff: true,
          };
        }
        return { ok: false, error: cachedRes.stderr.trim() || 'git diff --cached 执行失败' };
      }
      if (cachedRes.stdout.trim()) {
        hasGitDiff = true;
        const parsed = parseUnifiedDiff(cachedRes.stdout);
        const info = parsed.get(safeRel) || [...parsed.values()][0];
        hunks = info?.hunks || [];
      }
    } else if (existsSync(absPath)) {
      try {
        const lst = lstatSync(absPath);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          return { ok: false, error: '目标不是普通文件' };
        }
        // Only treat untracked files actually reported by Git status as Git new files;
        // `.gitignore`d files stay empty here so session view falls back to session edit history.
        const untrackedStatus = await runGit(repoRoot, [
          '--no-optional-locks',
          'status',
          '--porcelain=v1',
          '-z',
          '-uall',
          '--',
          safeRel,
        ]);
        if (!untrackedStatus.ok || untrackedStatus.stdout.length > 0) {
          hasGitDiff = true;
          if (lst.size > 512 * 1024) {
            return { ok: true, path: safeRel, hunks: [], totalLines: 0, truncated: true, omittedLines: 0, reason: '文件过大（>512KB），建议直接在外部 IDE 打开查看', reasonCode: 'fileTooLarge', hasGitDiff: true };
          }
          const content = readFileSync(absPath, 'utf-8');
          if (content.includes('\0')) {
            return { ok: true, path: safeRel, hunks: [], totalLines: 0, truncated: true, omittedLines: 0, reason: '二进制文件，无法文本预览', reasonCode: 'binaryFile', hasGitDiff: true };
          }
          const allLines = splitTextLines(content);
          hunks = allLines.length > 0
            ? [
                {
                  header: `@@ -0,0 +1,${allLines.length} @@ (新文件)`,
                  context: 'new file',
                  oldStart: 0,
                  newStart: 1,
                  lines: allLines.map((text, idx) => ({
                    type: 'add',
                    oldLine: null,
                    newLine: idx + 1,
                    text,
                  })),
                },
              ]
            : [];
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '读取文件失败' };
      }
    }
  }

  let totalLines = 0;
  for (const h of hunks) totalLines += h.lines.length;

  let remaining = limit;
  const slicedHunks: DiffHunk[] = [];
  for (const h of hunks) {
    if (remaining <= 0) break;
    if (h.lines.length <= remaining) {
      slicedHunks.push(h);
      remaining -= h.lines.length;
    } else {
      slicedHunks.push({
        ...h,
        lines: h.lines.slice(0, remaining),
      });
      remaining = 0;
    }
  }

  let astSymbols: AstSymbol[] = [];
  if (existsSync(absPath) && !isGeneratedPath(safeRel)) {
    const src = safeReadRepoTextFile(repoRoot, safeRel, absPath);
    if (src !== null) {
      try {
        const ast = await extractAstSymbols(src, absPath);
        astSymbols = ast.symbols || [];
      } catch {
        // ignore
      }
    }
  }

  const annotatedHunks = annotateHunksWithSymbols(slicedHunks, astSymbols, fileStemOf(safeRel));
  const highlightedHunks = await highlightHunks(annotatedHunks, safeRel);

  const shownLines = highlightedHunks.reduce((s, h) => s + h.lines.length, 0);
  const omittedLines = Math.max(0, totalLines - shownLines);

  return {
    ok: true,
    path: safeRel,
    hunks: highlightedHunks,
    totalLines,
    shownLines,
    truncated: omittedLines > 0,
    ...(full && omittedLines > 0 ? { reachedLimit: true } : {}),
    omittedLines,
    ...(hasGitDiff ? { hasGitDiff: true } : {}),
  };
}
