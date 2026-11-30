import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { classifySymbolHitsInFile } from './ast-parser.mjs';
import { isGeneratedPath } from './diff-engine.mjs';
import { canonicalizePath, resolvePathInsideRoot } from './path-safety.mjs';
import { hasGitMarker } from './worktree-discovery.mjs';

const execFileAsync = promisify(execFile);

const IMPACT_CACHE = new Map(); // cacheKey -> { ts, result }
const IN_FLIGHT_IMPACT = new Map(); // cacheKey -> Promise
const MAX_IMPACT_CACHE = 32;
const NON_GIT_CACHE_TTL_MS = 4000;
const MAX_CANDIDATE_FILES = 28;
const RESERVED_TEST_FILES = 8;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_RAW_HITS_PER_FILE = 24;
const MAX_CLASSIFIED_HITS_PER_FILE = 10;
const MAX_TOTAL_CALLERS = 60;
const MAX_TOTAL_IMPORTS = 30;
const WALK_SKIP_DIRS = new Set([
  '.git',
  '.worktree',
  '.worktrees',
  'worktree',
  'worktrees',
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  '.next',
  '.nuxt',
  'coverage',
  '.idea',
  '.vscode',
  '__pycache__',
  '.venv',
  'venv',
]);

const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.vue', '.svelte',
  '.java', '.kt', '.kts', '.py', '.go', '.rs', '.c', '.h', '.cpp', '.hpp', '.cs',
  '.rb', '.php', '.swift', '.scala', '.html',
]);

const TEST_PATH_RE = /(?:^|\/)(?:__tests__|tests?|spec|specs|e2e)(?:\/|$)|(?:\.(?:test|spec)|_test)\.[^./]+$|(?:^|\/)(?:test_|test-suite\.)[^/]+$|Test\.(?:java|kt)$|Tests?\.(?:cs|swift)$/i;

const GENERIC_BOILERPLATE = new Set([
  'toString', 'valueOf', 'equals', 'hashCode', 'get', 'set', 'run', 'init', 'main',
  'render', 'close', 'open', 'start', 'stop', 'new', 'default', 'index', 'length', 'size',
]);

export function invalidateImpactCache(workspace = '') {
  if (!workspace) {
    IMPACT_CACHE.clear();
    return;
  }
  const wsCanon = canonicalizePath(workspace);
  for (const key of [...IMPACT_CACHE.keys()]) {
    if (key.startsWith(`${wsCanon}|`)) IMPACT_CACHE.delete(key);
  }
}

function isTestFile(relPath) {
  return TEST_PATH_RE.test(String(relPath || '').replace(/\\/g, '/'));
}

function escapeRegExp(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeIdentifierRegex(symbolName) {
  const escaped = escapeRegExp(symbolName);
  return new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`);
}

function isCodeCandidatePath(relPath) {
  const posix = String(relPath || '').replace(/\\/g, '/');
  if (!posix || isGeneratedPath(posix)) return false;
  if (/(?:^|\/)(?:sidecars|dist|build|node_modules|vendor|target)\//.test(posix)) return false;
  const ext = extname(posix).toLowerCase();
  return CODE_EXTS.has(ext);
}

async function runGitGrep(rootCanon, token) {
  // Omit `-w` when token starts or ends with `$` because git treats `$` as non-word (`\W`)
  const usesDollarBoundary = token.startsWith('$') || token.endsWith('$');
  const args = ['--literal-pathspecs', '-c', 'core.quotepath=false', 'grep', '-n', '-I', '-F'];
  if (!usesDollarBoundary) args.push('-w');
  args.push('-z', '--', token);

  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: rootCanon,
      maxBuffer: 4 * 1024 * 1024,
      timeout: 3000,
    });
    return { status: 'ok', stdout, truncated: false };
  } catch (err) {
    if (err?.code === 1) return { status: 'ok', stdout: '', truncated: false };
    // Never fall into synchronous 500-file disk walk on large-monorepo maxBuffer / timeout!
    if (err?.code === 'ERR_CHILD_PROCESS_STDOUT_MAXBUFFER') {
      return { status: 'ok', stdout: String(err.stdout || ''), truncated: true };
    }
    if (err?.killed || err?.code === 'ETIMEDOUT') {
      return { status: 'timeout', stdout: String(err.stdout || ''), truncated: true };
    }
    return { status: 'not-git', stdout: '', truncated: false };
  }
}

async function listUntrackedCodeFiles(rootCanon) {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--literal-pathspecs', '-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'],
      { cwd: rootCanon, maxBuffer: 2 * 1024 * 1024, timeout: 2000 },
    );
    return stdout
      .split('\0')
      .filter((p) => p && isCodeCandidatePath(p))
      .slice(0, 160);
  } catch {
    return [];
  }
}

function scanSingleFileForToken(absPath, wordRe) {
  try {
    const lst = lstatSync(absPath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_FILE_BYTES) return null;
    const text = readFileSync(absPath, 'utf-8');
    if (text.includes('\0')) return null;
    if (text.length > 4096 && !text.slice(0, 2048).includes('\n')) return null;
    if (!wordRe.test(text)) return null;
    const lines = text.split(/\r?\n/);
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i];
      if (lineText.length > 500) continue;
      if (wordRe.test(lineText)) {
        hits.push({ line: i + 1, text: lineText });
        if (hits.length >= MAX_RAW_HITS_PER_FILE) break;
      }
    }
    return hits.length ? { text, hits } : null;
  } catch {
    return null;
  }
}

function walkWorkspaceCodeFiles(rootCanon, maxFiles = 400) {
  const result = [];
  const stack = [rootCanon];
  while (stack.length > 0 && result.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (result.length >= maxFiles) break;
      if (ent.isSymbolicLink()) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!WALK_SKIP_DIRS.has(ent.name) && !hasGitMarker(full)) stack.push(full);
      } else if (ent.isFile()) {
        const rel = relative(rootCanon, full).replace(/\\/g, '/');
        if (isCodeCandidatePath(rel)) result.push(rel);
      }
    }
  }
  return result;
}

/**
 * Analyzes where a changed function/method/class is called, referenced, or tested across
 * the workspace using fast git-grep discovery + bundled Tree-sitter AST filtering & caller resolution.
 */
export async function analyzeSymbolImpact({
  workspace,
  relPath = '',
  symbolName = '',
  className = '',
  kind = '',
  defLine = 0,
  diffEtag = '',
}) {
  if (!workspace || typeof workspace !== 'string') {
    return { ok: false, error: '缺少 workspace 参数' };
  }
  const rootCanon = canonicalizePath(workspace);
  if (!existsSync(rootCanon)) {
    return { ok: false, error: '工作区目录不存在' };
  }

  let defRelPosix = '';
  let defAbsPath = rootCanon;
  if (relPath) {
    const checked = resolvePathInsideRoot(rootCanon, relPath, { allowMissing: true });
    if (!checked.ok) return { ok: false, error: checked.error };
    defRelPosix = checked.relPath;
    defAbsPath = checked.absPath;
  }

  let searchToken = String(symbolName || '').trim();
  if ((kind === 'constructor' || searchToken === 'constructor' || searchToken === '<init>') && className) {
    searchToken = String(className).split('.').pop() || searchToken;
  }
  if (!/^[A-Za-z_$][A-Za-z0-9_$]{1,120}$/.test(searchToken)) {
    return { ok: false, error: '符号名过短或无法检索影响面' };
  }

  const defLineNum = Number(defLine) || 0;
  const cacheKey = `${rootCanon}|${diffEtag}|${defRelPosix}|${searchToken}|${defLineNum}`;
  const cached = IMPACT_CACHE.get(cacheKey);
  if (cached) {
    // Non-Git workspaces have empty diffEtag -> apply short TTL so edits are never cached forever
    if (diffEtag || (Date.now() - cached.ts < NON_GIT_CACHE_TTL_MS)) {
      return cached.result;
    }
    IMPACT_CACHE.delete(cacheKey);
  }

  if (IN_FLIGHT_IMPACT.has(cacheKey)) {
    return IN_FLIGHT_IMPACT.get(cacheKey);
  }

  const runPromise = (async () => {
    const startedAt = Date.now();
    const wordRe = makeIdentifierRegex(searchToken);
    const hitsByRel = new Map(); // relPath -> [{ line, text }]
    const preloadedText = new Map();
    let grepTruncated = false;

    const grepRes = await runGitGrep(rootCanon, searchToken);
    if (grepRes.status === 'timeout' && !grepRes.stdout) {
      return { ok: false, error: '仓库过大，影响面检索超时（3s），请缩小范围后重试' };
    }

    if (grepRes.status === 'ok' || (grepRes.status === 'timeout' && grepRes.stdout)) {
      grepTruncated = grepRes.truncated;
      const rawLines = grepRes.stdout ? grepRes.stdout.split('\n') : [];
      for (const rawLine of rawLines) {
        if (!rawLine) continue;
        const raw = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        const firstNull = raw.indexOf('\0');
        if (firstNull < 0) continue;
        const rel = raw.slice(0, firstNull).replace(/\\/g, '/');
        if (!isCodeCandidatePath(rel)) continue;
        const rest = raw.slice(firstNull + 1);
        const secondNull = rest.indexOf('\0');
        let lineNum;
        let lineText;
        if (secondNull >= 0) {
          lineNum = Number(rest.slice(0, secondNull));
          lineText = rest.slice(secondNull + 1);
        } else {
          const colon = rest.indexOf(':');
          if (colon < 0) continue;
          lineNum = Number(rest.slice(0, colon));
          lineText = rest.slice(colon + 1);
        }
        if (!Number.isFinite(lineNum) || lineNum < 1) continue;
        if (lineText.length > 500) continue;
        if (!wordRe.test(lineText)) continue;

        if (!hitsByRel.has(rel)) hitsByRel.set(rel, []);
        const list = hitsByRel.get(rel);
        if (list.length < MAX_RAW_HITS_PER_FILE) {
          list.push({ line: lineNum, text: lineText });
        } else {
          grepTruncated = true;
        }
      }

      if (!grepTruncated) {
        const untracked = await listUntrackedCodeFiles(rootCanon);
        for (const rel of untracked) {
          if (hitsByRel.has(rel)) continue;
          const abs = join(rootCanon, rel);
          const scanned = scanSingleFileForToken(abs, wordRe);
          if (scanned) {
            hitsByRel.set(rel, scanned.hits);
            preloadedText.set(rel, scanned.text);
          }
        }
      }
    } else {
      // Non-git workspace fallback
      const files = walkWorkspaceCodeFiles(rootCanon, 400);
      for (const rel of files) {
        const abs = join(rootCanon, rel);
        const scanned = scanSingleFileForToken(abs, wordRe);
        if (scanned) {
          hitsByRel.set(rel, scanned.hits);
          preloadedText.set(rel, scanned.text);
        }
      }
    }

    // Reserve dedicated slots for test files so large source hits never crowd out test coverage detection!
    const sourceCandidates = [...hitsByRel.keys()]
      .filter((r) => !isTestFile(r))
      .sort((a, b) => {
        const aSelf = a === defRelPosix ? 1 : 0;
        const bSelf = b === defRelPosix ? 1 : 0;
        if (aSelf !== bSelf) return aSelf - bSelf;
        return a.localeCompare(b);
      });
    const testCandidates = [...hitsByRel.keys()]
      .filter((r) => isTestFile(r))
      .sort((a, b) => a.localeCompare(b));

    const testQuota = Math.min(testCandidates.length, RESERVED_TEST_FILES);
    const sourceQuota = Math.min(sourceCandidates.length, MAX_CANDIDATE_FILES - testQuota);
    const extraTests = Math.min(testCandidates.length - testQuota, MAX_CANDIDATE_FILES - sourceQuota - testQuota);
    const selectedRels = [
      ...sourceCandidates.slice(0, sourceQuota),
      ...testCandidates.slice(0, testQuota + Math.max(0, extraTests)),
    ];
    const truncatedFiles = grepTruncated || selectedRels.length < hitsByRel.size;

    const callers = [];
    const imports = [];

    for (const rel of selectedRels) {
      const checked = resolvePathInsideRoot(rootCanon, rel, { allowMissing: false });
      if (!checked.ok) continue;

      let sourceText = preloadedText.get(rel);
      if (sourceText === undefined) {
        try {
          const lst = lstatSync(checked.absPath);
          if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_FILE_BYTES) continue;
          sourceText = readFileSync(checked.absPath, 'utf-8');
          if (sourceText.includes('\0')) continue;
        } catch {
          continue;
        }
      }

      const rawHits = hitsByRel.get(rel) || [];
      if (rawHits.length === 0) continue;

      // Let Tree-sitter classify EVERY candidate line (including defLineNum!) so own definitions
      // are skipped as `'def'` while same-line recursive calls are STILL caught!
      const classified = await classifySymbolHitsInFile(sourceText, checked.absPath, searchToken, rawHits);
      const testFlag = isTestFile(rel);
      const sameFile = rel === defRelPosix;

      let fileCallerHits = 0;
      for (const hit of classified) {
        const item = {
          relPath: rel,
          fileName: basename(rel),
          absPath: checked.absPath,
          line: hit.line,
          kind: hit.kind,
          callerName: hit.callerName,
          callerKind: hit.callerKind,
          callerLine: hit.callerLine,
          snippet: hit.snippet,
          isTest: testFlag,
          isSameFile: sameFile,
        };
        if (hit.kind === 'import') {
          if (imports.length < MAX_TOTAL_IMPORTS) imports.push(item);
        } else if (fileCallerHits < MAX_CLASSIFIED_HITS_PER_FILE && callers.length < MAX_TOTAL_CALLERS) {
          callers.push(item);
          fileCallerHits++;
        } else {
          grepTruncated = true;
        }
      }
    }

    const kindOrder = { call: 0, type: 1, ref: 2 };
    callers.sort((a, b) => {
      if (a.isTest !== b.isTest) return a.isTest ? 1 : -1;
      if ((kindOrder[a.kind] ?? 3) !== (kindOrder[b.kind] ?? 3)) {
        return (kindOrder[a.kind] ?? 3) - (kindOrder[b.kind] ?? 3);
      }
      if (a.isSameFile !== b.isSameFile) return a.isSameFile ? 1 : -1;
      return a.relPath.localeCompare(b.relPath) || (a.line - b.line);
    });

    const sourceFiles = new Set(callers.filter((c) => !c.isTest).map((c) => c.relPath));
    const testFiles = new Set(callers.filter((c) => c.isTest).map((c) => c.relPath));

    const result = {
      ok: true,
      symbol: symbolName,
      searchToken,
      defPath: defRelPosix,
      defAbsPath,
      defLine: defLineNum,
      isGenericName: GENERIC_BOILERPLATE.has(searchToken),
      callers,
      imports,
      stats: {
        sourceFiles: sourceFiles.size,
        sourceHits: callers.filter((c) => !c.isTest).length,
        testFiles: testFiles.size,
        testHits: callers.filter((c) => c.isTest).length,
        importHits: imports.length,
        totalCallers: callers.length,
        truncated: truncatedFiles || callers.length >= MAX_TOTAL_CALLERS,
        durationMs: Date.now() - startedAt,
      },
    };

    IMPACT_CACHE.set(cacheKey, { ts: Date.now(), result });
    if (IMPACT_CACHE.size > MAX_IMPACT_CACHE) {
      IMPACT_CACHE.delete(IMPACT_CACHE.keys().next().value);
    }
    return result;
  })();

  IN_FLIGHT_IMPACT.set(cacheKey, runPromise);
  try {
    return await runPromise;
  } finally {
    IN_FLIGHT_IMPACT.delete(cacheKey);
  }
}
