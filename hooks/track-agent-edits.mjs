#!/usr/bin/env node
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024; // 2 MB per pre-edit snapshot
const MAX_CHECKPOINTS = 2000;
const COMPACT_TRIGGER_LINES = 2400;
const MAX_BLOBS_BEFORE_GC = 160;
const GC_INTERVAL_MS = 60 * 60 * 1000; // Periodic hourly budget check even when blob count is small
const DEFAULT_MAX_STORAGE_MB = 64;
const UNDO_TTL_MS = 60 * 60 * 1000;
const BLOB_GC_GRACE_MS = 120 * 1000; // Never delete blobs newer than 2 minutes (concurrent hooks/undo safety)
const STALE_LOCK_MS = 30 * 1000;
const realpathNative = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf-8');
}

function atomicWriteJson(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmpFile, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmpFile, filePath);
  } catch {
    try { rmSync(tmpFile, { force: true }); } catch { /* ignore */ }
  }
}

function canonicalizePath(targetPath) {
  const abs = resolve(String(targetPath || ''));
  if (existsSync(abs)) {
    try {
      return realpathNative(abs);
    } catch {
      return abs;
    }
  }
  const tail = [];
  let cur = abs;
  while (cur !== dirname(cur) && !existsSync(cur)) {
    const base = basename(cur);
    if (base) tail.unshift(base);
    cur = dirname(cur);
  }
  let baseReal = cur;
  if (existsSync(cur)) {
    try {
      baseReal = realpathNative(cur);
    } catch {
      baseReal = cur;
    }
  }
  return tail.length ? join(baseReal, ...tail) : baseReal;
}

function isGitInternalRel(relPath) {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .some((seg) => seg.toLowerCase() === '.git');
}

function isStrictSubpath(rel) {
  return Boolean(
    rel
    && rel !== '.'
    && rel !== '..'
    && !rel.startsWith('../')
    && !rel.startsWith('..\\')
    && !isAbsolute(rel),
  );
}

/**
 * Resolves `targetPath` strictly inside `wsRoot` WITHOUT dereferencing a leaf symlink.
 * Rejects symlinks (including broken/dangling symlinks), parent symlink escapes, and any `.git` path segment.
 */
function resolveSafeLeafInsideWorkspace(wsRoot, targetPath) {
  if (!wsRoot || !targetPath || targetPath.includes('\0')) return null;
  const canonWs = canonicalizePath(wsRoot);
  const absCandidate = isAbsolute(targetPath)
    ? resolve(targetPath)
    : resolve(canonWs, targetPath);

  const parentReal = canonicalizePath(dirname(absCandidate));
  const leaf = basename(absCandidate);
  if (!leaf) return null;
  const leafAbs = join(parentReal, leaf);

  const rel = relative(canonWs, leafAbs);
  if (!isStrictSubpath(rel) || isGitInternalRel(rel)) return null;

  return { canonWs, leafAbs, relPath: rel.replace(/\\/g, '/') };
}

function loadState(stateFile) {
  try {
    if (existsSync(stateFile)) {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf-8'));
      if (parsed && typeof parsed === 'object') {
        return {
          lastWorkspace: typeof parsed.lastWorkspace === 'string' ? parsed.lastWorkspace : '',
          workspaces: Array.isArray(parsed.workspaces) ? parsed.workspaces : [],
          conversationWorkspaces: parsed.conversationWorkspaces && typeof parsed.conversationWorkspaces === 'object'
            ? parsed.conversationWorkspaces
            : {},
          editsByConversation: parsed.editsByConversation && typeof parsed.editsByConversation === 'object'
            ? parsed.editsByConversation
            : {},
          recentEdits: Array.isArray(parsed.recentEdits) ? parsed.recentEdits : [],
          updatedAt: Number(parsed.updatedAt) || 0,
        };
      }
    }
  } catch {
    // ignore corrupt state
  }
  return {
    lastWorkspace: '',
    workspaces: [],
    conversationWorkspaces: {},
    editsByConversation: {},
    recentEdits: [],
    updatedAt: 0,
  };
}

function capObjectKeys(obj, maxKeys = 30) {
  const entries = Object.entries(obj || {});
  if (entries.length <= maxKeys) return obj;
  return Object.fromEntries(entries.slice(-maxKeys));
}

function resolveFallbackDataDir() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(base, 'agy-diff');
  }
  const cacheHome = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(cacheHome, 'agy-diff');
}

function tryWithExclusiveLock(lockFile, fn) {
  let fd = null;
  try {
    try {
      fd = openSync(lockFile, 'wx', 0o600);
    } catch (err) {
      if (err?.code === 'EEXIST') {
        try {
          const st = statSync(lockFile);
          if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
            rmSync(lockFile, { force: true });
            fd = openSync(lockFile, 'wx', 0o600);
          }
        } catch {
          return false;
        }
      }
      if (fd === null) return false;
    }
    fn();
    return true;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
      try { rmSync(lockFile, { force: true }); } catch { /* ignore */ }
    }
  }
}

function loadMaxStorageMb(dataDir) {
  const candidates = [
    join(dataDir, 'prefs.json'),
    join(dirname(dirname(dataDir)), 'sidecar_data', 'agy-diff', 'diff_panel', 'data', 'prefs.json'),
  ];
  let best = null;
  let bestMtime = -1;
  for (const p of candidates) {
    try {
      if (!existsSync(p)) continue;
      const st = statSync(p);
      if (st.mtimeMs > bestMtime) {
        best = JSON.parse(readFileSync(p, 'utf-8'));
        bestMtime = st.mtimeMs;
      }
    } catch {
      // ignore
    }
  }
  const maxMb = Number(best?.maxStorageMb);
  return [16, 32, 64, 128, 256].includes(maxMb) ? maxMb : DEFAULT_MAX_STORAGE_MB;
}

function maybeCompactAndGc(dataDir) {
  const jsonlFile = join(dataDir, 'rewind-index.jsonl');
  const blobsDir = join(dataDir, 'rewind-blobs');
  const lastGcFile = join(dataDir, '.last-gc');
  const now = Date.now();

  const needPeriodicGc = (() => {
    try {
      if (!existsSync(lastGcFile)) return true;
      const st = statSync(lastGcFile);
      return now - st.mtimeMs >= GC_INTERVAL_MS;
    } catch {
      return true;
    }
  })();
  const needCompact = (() => {
    try {
      if (!existsSync(jsonlFile)) return false;
      const st = statSync(jsonlFile);
      return st.size > 120 * 1024;
    } catch {
      return false;
    }
  })();
  const needGc = (() => {
    try {
      return existsSync(blobsDir) && readdirSync(blobsDir).length > MAX_BLOBS_BEFORE_GC;
    } catch {
      return false;
    }
  })();
  if (!needPeriodicGc && !needCompact && !needGc) return;

  const maxBytes = loadMaxStorageMb(dataDir) * 1024 * 1024;

  tryWithExclusiveLock(join(dataDir, '.rewind-gc.lock'), () => {
    const blobSizes = new Map();
    if (existsSync(blobsDir)) {
      for (const name of readdirSync(blobsDir)) {
        if (name.includes('.tmp.')) continue;
        try {
          const st = lstatSync(join(blobsDir, name));
          if (!st.isSymbolicLink() && st.isFile()) {
            blobSizes.set(name, { size: st.size, mtimeMs: st.mtimeMs });
          }
        } catch {
          // ignore
        }
      }
    }

    const keep = new Set();
    let usedBytes = 0;

    // 1. Read active Undo records (<1h) read-only so Sidecar owns rewind-undo.json mutations without cross-process clobbering
    const undoFile = join(dataDir, 'rewind-undo.json');
    if (existsSync(undoFile)) {
      try {
        const parsedUndo = JSON.parse(readFileSync(undoFile, 'utf-8'));
        const rawRecords = Array.isArray(parsedUndo?.records) ? parsedUndo.records : [];
        const activeUndo = rawRecords.filter((r) => r && !r.consumed && (Number(r.ts) || 0) >= now - UNDO_TTL_MS);
        for (const rec of activeUndo) {
          for (const f of rec?.files || []) {
            if (f?.blobHash && !keep.has(f.blobHash)) {
              keep.add(f.blobHash);
              usedBytes += blobSizes.get(f.blobHash)?.size || 0;
            }
          }
        }
      } catch {
        // ignore
      }
    }

    // 2. Filter checkpoints by TTL + count + byte quota (newest-first!)
    let entries = [];
    if (existsSync(jsonlFile)) {
      const lines = readFileSync(jsonlFile, 'utf-8').split('\n').filter(Boolean);
      const rawEntries = [];
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed.absPath === 'string') rawEntries.push(parsed);
        } catch {
          // ignore partial line
        }
      }

      const bounded = rawEntries.slice(-MAX_CHECKPOINTS);

      // Admit newest checkpoints first within `maxBytes` (strict dashcam FIFO rolling cap!)
      const admittedNewestFirst = [];
      let budgetExhausted = false;
      for (let i = bounded.length - 1; i >= 0; i--) {
        if (budgetExhausted) break;
        const e = bounded[i];
        const h = e?.blobHash;
        const marginal = h && !keep.has(h) ? (blobSizes.get(h)?.size ?? (Number(e.size) || 0)) : 0;
        if (marginal > 0 && usedBytes + marginal > maxBytes) {
          budgetExhausted = true;
          break;
        }
        if (h) keep.add(h);
        usedBytes += marginal;
        admittedNewestFirst.push(e);
      }
      entries = admittedNewestFirst.reverse();

      if (entries.length !== rawEntries.length || rawEntries.length > COMPACT_TRIGGER_LINES) {
        const tmp = `${jsonlFile}.tmp.${process.pid}.${now}.${Math.random().toString(16).slice(2, 8)}`;
        try {
          if (entries.length === 0) {
            rmSync(jsonlFile, { force: true });
          } else {
            writeFileSync(tmp, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', { encoding: 'utf-8', mode: 0o600 });
            renameSync(tmp, jsonlFile);
          }
        } catch {
          try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
        }
      }
    }

    // 3. Preserve legacy `rewind-index.json` hashes if file still exists
    const legacyIndex = join(dataDir, 'rewind-index.json');
    if (existsSync(legacyIndex)) {
      try {
        const parsed = JSON.parse(readFileSync(legacyIndex, 'utf-8'));
        for (const e of parsed?.entries || []) {
          if (e?.blobHash) keep.add(e.blobHash);
        }
      } catch {
        // ignore
      }
    }

    // 4. Sweep unreferenced blobs (re-statting mtimeMs right before unlink for concurrent writers)
    if (existsSync(blobsDir)) {
      for (const [name, info] of blobSizes.entries()) {
        if (keep.has(name)) continue;
        if (now - info.mtimeMs < BLOB_GC_GRACE_MS) continue;
        const p = join(blobsDir, name);
        try {
          const fresh = lstatSync(p);
          if (Date.now() - fresh.mtimeMs < BLOB_GC_GRACE_MS) continue;
          rmSync(p, { force: true });
        } catch {
          // ignore
        }
      }
    }

    try {
      writeFileSync(lastGcFile, String(now), { encoding: 'utf-8', mode: 0o600 });
    } catch {
      // ignore
    }
  });
}

function capturePreEditSnapshot(dataDir, { convId, candidateWorkspaces, targetPath, toolName, toolCallId }) {
  if (!targetPath || targetPath.includes('\0')) return;
  const wsCandidates = candidateWorkspaces.filter(Boolean);
  if (wsCandidates.length === 0) return; // Refuse to snapshot outside a known workspace!

  let resolved = null;
  for (const ws of wsCandidates) {
    resolved = resolveSafeLeafInsideWorkspace(ws, targetPath);
    if (resolved) break;
  }
  if (!resolved) return;

  const { canonWs, leafAbs } = resolved;

  let existed = false;
  let blobHash = null;
  let size = 0;

  try {
    let lst = null;
    try {
      // lstatSync directly (NOT existsSync!) so broken/dangling symlinks are caught and rejected
      lst = lstatSync(leafAbs);
    } catch (err) {
      if (err?.code !== 'ENOENT') return;
    }

    if (lst) {
      if (lst.isSymbolicLink() || !lst.isFile()) return;
      if (lst.size > MAX_SNAPSHOT_BYTES) return;
      const buf = readFileSync(leafAbs);
      existed = true;
      size = buf.length;
      blobHash = createHash('sha256').update(buf).digest('hex');

      const blobsDir = join(dataDir, 'rewind-blobs');
      mkdirSync(blobsDir, { recursive: true, mode: 0o700 });
      const blobPath = join(blobsDir, blobHash);
      let touchedExisting = false;
      if (existsSync(blobPath)) {
        try {
          const nowDate = new Date();
          utimesSync(blobPath, nowDate, nowDate);
          touchedExisting = true;
        } catch {
          touchedExisting = false;
        }
      }
      if (!touchedExisting) {
        const tmpBlob = `${blobPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
        try {
          writeFileSync(tmpBlob, buf, { mode: 0o600 });
          renameSync(tmpBlob, blobPath);
        } catch {
          try { rmSync(tmpBlob, { force: true }); } catch { /* ignore */ }
          return;
        }
      }
    }
  } catch {
    return;
  }

  const ts = Date.now();
  const entry = {
    id: `ckpt_${ts}_${process.pid}_${Math.random().toString(16).slice(2, 8)}`,
    ts,
    conversationId: convId,
    toolCallId: toolCallId || '',
    workspace: canonWs,
    absPath: leafAbs,
    tool: toolName,
    existed,
    blobHash,
    size,
  };

  try {
    const jsonlFile = join(dataDir, 'rewind-index.jsonl');
    mkdirSync(dirname(jsonlFile), { recursive: true, mode: 0o700 });
    const lockFile = join(dataDir, '.rewind-gc.lock');
    const lineStr = JSON.stringify(entry) + '\n';
    // Serialize append against concurrent GC `renameSync` so lines never land on a replaced inode
    let appended = false;
    const deadline = Date.now() + 150;
    while (!appended && Date.now() <= deadline) {
      appended = tryWithExclusiveLock(lockFile, () => {
        appendFileSync(jsonlFile, lineStr, { encoding: 'utf-8', mode: 0o600 });
      });
      if (!appended) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      }
    }
    if (!appended) {
      appendFileSync(jsonlFile, lineStr, { encoding: 'utf-8', mode: 0o600 });
    }
    maybeCompactAndGc(dataDir);
  } catch {
    // never block tool execution
  }
}

const EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

function getCliEventOverride() {
  const idx = process.argv.indexOf('--event');
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : '';
}

const CLI_EVENT = getCliEventOverride();

async function main() {
  const raw = await readStdin();
  let payload = {};
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    payload = {};
  }

  const eventName = CLI_EVENT || payload.hookEventName || '';
  const dataDir = process.env.PLUGIN_DATA || resolveFallbackDataDir();
  const stateFile = join(dataDir, 'agent-edits.json');
  mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
  const state = loadState(stateFile);

  const wsList = Array.isArray(payload.workspacePaths) ? payload.workspacePaths.filter(Boolean) : [];
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : '';
  const primaryWs = wsList[0] || cwd || state.lastWorkspace;
  const convId = typeof payload.conversationId === 'string' ? payload.conversationId : '';

  const toolName = payload.toolCall?.name || '';
  const toolCallId = String(payload.toolCall?.id || payload.toolCall?.callId || '').trim();
  const args = payload.toolCall?.args || {};
  const editedPath = String(args.Path || args.path || args.TargetFile || '').trim();

  let stateDirty = false;
  if (primaryWs && state.lastWorkspace !== primaryWs) {
    state.lastWorkspace = primaryWs;
    state.workspaces = [primaryWs, ...state.workspaces.filter((w) => w !== primaryWs)].slice(0, 12);
    stateDirty = true;
  }
  if (convId && primaryWs && state.conversationWorkspaces[convId] !== primaryWs) {
    state.conversationWorkspaces[convId] = primaryWs;
    stateDirty = true;
  }

  if (eventName === 'PreToolUse' && EDIT_TOOLS.has(toolName)) {
    // Prefer explicit mounted workspaces (never pull another conversation's lastWorkspace if current roots exist)
    const allowedRoots = wsList.length > 0 ? wsList : (cwd ? [cwd] : (convId && state.conversationWorkspaces[convId] ? [state.conversationWorkspaces[convId]] : []));
    capturePreEditSnapshot(dataDir, {
      convId,
      candidateWorkspaces: allowedRoots,
      targetPath: editedPath,
      toolName,
      toolCallId,
    });
  } else if (eventName === 'PostToolUse' && EDIT_TOOLS.has(toolName) && !payload.error) {
    if (editedPath && !editedPath.includes('\0')) {
      const entry = {
        path: editedPath,
        tool: toolName,
        conversationId: convId,
        ts: Date.now(),
      };
      state.recentEdits = [entry, ...state.recentEdits.filter((e) => e.path !== editedPath)].slice(0, 50);
      if (convId) {
        const list = Array.isArray(state.editsByConversation[convId]) ? state.editsByConversation[convId] : [];
        state.editsByConversation[convId] = [editedPath, ...list.filter((p) => p !== editedPath)].slice(0, 50);
      }
      stateDirty = true;
    }
  } else if (eventName === 'SessionStart') {
    stateDirty = true;
  }

  // Avoid rewriting agent-edits.json unnecessarily on PreToolUse (prevents clobbering concurrent PostToolUse!)
  if (stateDirty) {
    state.conversationWorkspaces = capObjectKeys(state.conversationWorkspaces, 30);
    state.editsByConversation = capObjectKeys(state.editsByConversation, 30);
    state.updatedAt = Date.now();
    atomicWriteJson(stateFile, state);
  }

  if (eventName === 'PreToolUse') {
    process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n');
  } else {
    process.stdout.write('{}\n');
  }
}

main().catch(() => {
  // Emit the contract-matched non-blocking response for this hook event
  if (CLI_EVENT === 'PreToolUse') {
    process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n');
  } else {
    process.stdout.write('{}\n');
  }
});
