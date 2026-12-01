import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { isGeneratedPath, parseStatusMapZ } from './diff-engine.mjs';
import { canonicalizePath, isStrictSubpath, resolvePathInsideRoot } from './path-safety.mjs';
import { getAllDataDirs, loadAgentEditsState, resolveDataDir } from './prefs-store.mjs';
import { getConversationEditedPaths, parseConversationTurns } from './transcript-tracker.mjs';
import { isDirectMemberOfRoot } from './worktree-discovery.mjs';

const execFileAsync = promisify(execFile);
const MAX_BACKUP_BYTES = 4 * 1024 * 1024;
const MAX_UNDO_RECORDS = 20;
const BLOB_GC_GRACE_MS = 120 * 1000;
const ALLOWED_SCOPES = new Set(['turn', 'git', 'session']);

// Mtime-keyed caches so 2.5s idle polls do O(1) lookups with ZERO re-parsing or syscall storms
const indexFileCache = new Map(); // filePath -> { sig, entries, updatedAt }
const undoFileCache = new Map(); // filePath -> { sig, records }
const rewindInfoCache = new Map(); // cacheKey -> info
const workspaceMutex = new Map(); // rootCanon -> Promise chain

export function invalidateRewindCaches() {
  indexFileCache.clear();
  undoFileCache.clear();
  rewindInfoCache.clear();
}

function withWorkspaceLock(rootCanon, fn) {
  const prev = workspaceMutex.get(rootCanon) || Promise.resolve();
  const next = prev.then(fn, fn);
  // Swallow rejection on the internal queue tail so callers still receive `next`'s rejection
  // without leaving an unhandled rejection on the stored cleanup promise.
  const cleanup = next.then(() => {}, () => {}).finally(() => {
    if (workspaceMutex.get(rootCanon) === cleanup) {
      workspaceMutex.delete(rootCanon);
    }
  });
  workspaceMutex.set(rootCanon, cleanup);
  return next;
}

export function isGitInternalPath(relPath) {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .some((seg) => seg.toLowerCase() === '.git');
}

function getCandidateDataDirs() {
  return getAllDataDirs();
}

function getPrimaryStorageDir() {
  return resolveDataDir();
}

function atomicWriteJson(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function atomicWriteBuffer(targetPath, buf, mode = 0o644) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.agy-rewind.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmp, buf);
    if (process.platform !== 'win32') {
      try { chmodSync(tmp, mode & 0o777); } catch { /* ignore */ }
    }
    renameSync(tmp, targetPath);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function storeBlob(storageDir, buf) {
  const hash = createHash('sha256').update(buf).digest('hex');
  const blobsDir = join(storageDir, 'rewind-blobs');
  mkdirSync(blobsDir, { recursive: true, mode: 0o700 });
  const blobPath = join(blobsDir, hash);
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
    const tmp = `${blobPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
    try {
      writeFileSync(tmp, buf, { mode: 0o600 });
      renameSync(tmp, blobPath);
    } catch (err) {
      try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw err;
    }
  }
  return hash;
}

function readBlobVerified(hash) {
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return null;
  for (const dir of getCandidateDataDirs()) {
    const p = join(dir, 'rewind-blobs', hash);
    if (!existsSync(p)) continue;
    try {
      const buf = readFileSync(p);
      const actual = createHash('sha256').update(buf).digest('hex');
      if (actual === hash) return buf;
    } catch {
      // try next candidate dir
    }
  }
  return null;
}

/**
 * Validates that `relOrAbsPath` is strictly inside `rootCanon`, NOT inside any `.git` directory
 * (case-insensitive, including submodules), and NOT a symlink (including broken/dangling symlinks!).
 */
function validateSafeRewindTarget(rootCanon, relOrAbsPath) {
  const leafCheck = resolvePathInsideRoot(rootCanon, relOrAbsPath, {
    allowMissing: true,
    resolveLeafSymlink: false,
  });
  if (!leafCheck.ok) return { ok: false, error: leafCheck.error };
  if (isGitInternalPath(leafCheck.relPath) || isGitInternalPath(leafCheck.absPath)) {
    return { ok: false, error: `禁止修改受保护的 .git 目录文件: ${leafCheck.relPath}` };
  }

  let lst = null;
  try {
    lst = lstatSync(leafCheck.absPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return { ok: false, error: `无法访问目标路径: ${leafCheck.relPath}` };
    }
  }

  if (lst) {
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { ok: false, error: `拒绝操作符号链接或非普通文件: ${leafCheck.relPath}` };
    }
    const realCheck = resolvePathInsideRoot(rootCanon, relOrAbsPath, {
      allowMissing: false,
      resolveLeafSymlink: true,
    });
    if (!realCheck.ok || realCheck.absPath !== leafCheck.absPath) {
      return { ok: false, error: `路径存在符号链接重定向，已拒绝操作: ${leafCheck.relPath}` };
    }
  }

  return {
    ok: true,
    absPath: leafCheck.absPath,
    relPath: leafCheck.relPath,
    exists: Boolean(lst),
    stat: lst,
  };
}

function readCachedIndexFile(filePath, isJsonl) {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    indexFileCache.delete(filePath);
    return { entries: [], updatedAt: 0 };
  }
  const sig = `${st.ino}:${st.mtimeMs}:${st.size}`;
  const hit = indexFileCache.get(filePath);
  if (hit && hit.sig === sig) return hit;

  const entries = [];
  let updatedAt = st.mtimeMs;
  try {
    const raw = readFileSync(filePath, 'utf-8');
    if (isJsonl) {
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line);
          if (e && typeof e.id === 'string' && typeof e.absPath === 'string') {
            entries.push({ ...e, canonAbs: canonicalizePath(e.absPath) });
            if ((Number(e.ts) || 0) > updatedAt) updatedAt = Number(e.ts) || 0;
          }
        } catch {
          // ignore partial/corrupt line
        }
      }
    } else {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.entries)) {
        if ((Number(parsed.updatedAt) || 0) > updatedAt) updatedAt = Number(parsed.updatedAt) || 0;
        for (const e of parsed.entries) {
          if (e && typeof e.id === 'string' && typeof e.absPath === 'string') {
            entries.push({ ...e, canonAbs: canonicalizePath(e.absPath) });
          }
        }
      }
    }
  } catch {
    // ignore
  }

  const val = { sig, entries, updatedAt };
  indexFileCache.set(filePath, val);
  return val;
}

export function loadRewindIndex() {
  const byId = new Map();
  let newestUpdatedAt = 0;
  for (const dir of getCandidateDataDirs()) {
    for (const [fileName, isJsonl] of [['rewind-index.jsonl', true], ['rewind-index.json', false]]) {
      const p = join(dir, fileName);
      const { entries, updatedAt } = readCachedIndexFile(p, isJsonl);
      if (updatedAt > newestUpdatedAt) newestUpdatedAt = updatedAt;
      for (const e of entries) {
        byId.set(e.id, e);
      }
    }
  }
  const entries = [...byId.values()].sort((a, b) => (a.ts || 0) - (b.ts || 0));
  return { entries, updatedAt: newestUpdatedAt };
}

function loadUndoRecords() {
  const p = join(getPrimaryStorageDir(), 'rewind-undo.json');
  let st;
  try {
    st = statSync(p);
  } catch {
    undoFileCache.delete(p);
    return [];
  }
  const sig = `${st.ino}:${st.mtimeMs}:${st.size}`;
  const hit = undoFileCache.get(p);
  if (hit && hit.sig === sig) return hit.records;

  let records = [];
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf-8'));
    if (parsed && Array.isArray(parsed.records)) records = parsed.records;
  } catch {
    records = [];
  }
  undoFileCache.set(p, { sig, records });
  return records;
}

function gcSidecarUndoBlobs(storageDir, activeRecords) {
  try {
    const blobsDir = join(storageDir, 'rewind-blobs');
    if (!existsSync(blobsDir)) return;
    const files = readdirSync(blobsDir);
    if (files.length <= 80) return;

    const keep = new Set();
    for (const rec of activeRecords) {
      for (const f of rec?.files || []) {
        if (f?.blobHash) keep.add(f.blobHash);
      }
    }
    const { entries } = loadRewindIndex();
    for (const e of entries) {
      if (e?.blobHash) keep.add(e.blobHash);
    }

    const now = Date.now();
    for (const name of files) {
      if (name.includes('.tmp.') || keep.has(name)) continue;
      const p = join(blobsDir, name);
      try {
        const st = lstatSync(p);
        if (now - st.mtimeMs < BLOB_GC_GRACE_MS) continue;
        rmSync(p, { force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore GC failures
  }
}

function writeUndoRecords(storageDir, records) {
  const trimmed = records.slice(-MAX_UNDO_RECORDS);
  const p = join(storageDir, 'rewind-undo.json');
  atomicWriteJson(p, {
    version: 1,
    records: trimmed,
    updatedAt: Date.now(),
  });
  undoFileCache.delete(p);
  gcSidecarUndoBlobs(storageDir, trimmed);
}

function saveUndoRecord(record) {
  const storageDir = getPrimaryStorageDir();
  const records = loadUndoRecords().filter((r) => r && r.undoId !== record.undoId);
  records.push(record);
  writeUndoRecords(storageDir, records);
}

function parseTsMs(isoOrMs) {
  if (typeof isoOrMs === 'number' && Number.isFinite(isoOrMs)) return isoOrMs;
  if (typeof isoOrMs === 'string' && isoOrMs) {
    const t = Date.parse(isoOrMs);
    if (Number.isFinite(t)) return t;
  }
  return 0;
}

/**
 * Computes a non-overlapping [startMs, endMs) window for turn `turnIdx`.
 * Never subtracts a magic buffer before turn start (which would bleed into Turn N-1!),
 * and returns `hasTimestamps: false` when transcript lacks timestamps so callers never
 * guess snapshots across turns.
 */
function computeTurnWindow(scopedTurns, turnIdx) {
  const prevTurn = turnIdx > 0 ? scopedTurns[turnIdx - 1] : null;
  const turn = scopedTurns[turnIdx];
  const nextTurn = scopedTurns[turnIdx + 1] || null;

  let startMs = parseTsMs(turn?.createdAt);
  if (!startMs) {
    const opTimes = (turn?.ops || []).map((op) => parseTsMs(op.createdAt)).filter(Boolean);
    if (opTimes.length) startMs = Math.min(...opTimes) - 1000;
  }
  if (!startMs) {
    return { hasTimestamps: false, startMs: 0, endMs: Infinity };
  }

  // Clamp strictly after previous turn's last op timestamp so adjacent turns never overlap
  if (prevTurn) {
    const prevOpTimes = (prevTurn.ops || []).map((op) => parseTsMs(op.createdAt)).filter(Boolean);
    const prevBound = prevOpTimes.length ? Math.max(...prevOpTimes) : parseTsMs(prevTurn.createdAt);
    if (prevBound && startMs < prevBound) {
      startMs = prevBound;
    }
  }

  let endMs = nextTurn ? parseTsMs(nextTurn.createdAt) : Infinity;
  if (nextTurn && !endMs) {
    const nextOpTimes = (nextTurn.ops || []).map((op) => parseTsMs(op.createdAt)).filter(Boolean);
    endMs = nextOpTimes.length ? Math.min(...nextOpTimes) : Infinity;
  }

  return { hasTimestamps: true, startMs, endMs };
}

function findEarliestCheckpointForTurn(
  entries,
  { conversationId, canonAbs, firstCallId = '', callIds = null, window },
) {
  // Priority 1: Exact first-op toolCallId match, then earliest among this turn's callIds
  if (firstCallId) {
    const exactFirst = entries.find(
      (e) => (!conversationId || e.conversationId === conversationId)
        && e.toolCallId === firstCallId
        && e.canonAbs === canonAbs,
    );
    if (exactFirst) return exactFirst;
  }
  if (callIds && callIds.size > 0) {
    const byId = [];
    for (const e of entries) {
      if (conversationId && e.conversationId !== conversationId) continue;
      if (e.toolCallId && callIds.has(e.toolCallId) && e.canonAbs === canonAbs) {
        byId.push(e);
      }
    }
    if (byId.length > 0) {
      byId.sort((a, b) => (a.ts || 0) - (b.ts || 0));
      return byId[0];
    }
  }

  // Priority 2: Non-overlapping timestamp window (requires valid timestamps + strict conversationId match)
  if (!window || !window.hasTimestamps) return null;

  let earliest = null;
  for (const e of entries) {
    if (conversationId && e.conversationId !== conversationId) continue;
    const ts = Number(e.ts) || 0;
    if (ts < window.startMs) continue;
    if (Number.isFinite(window.endMs) && ts >= window.endMs) continue;
    if (e.canonAbs !== canonAbs) continue;
    if (!earliest || ts < (earliest.ts || 0)) earliest = e;
  }
  return earliest;
}

export function getRewindInfo(conversationId, workspaceRoot, turnsMeta = [], { fallbackCwd = '' } = {}) {
  const rootCanon = workspaceRoot ? canonicalizePath(workspaceRoot) : '';
  const { entries, updatedAt } = loadRewindIndex();
  const parsed = conversationId ? parseConversationTurns(conversationId, { fallbackCwd: fallbackCwd || rootCanon }) : { found: false, turns: [] };
  const records = loadUndoRecords();

  const cutoff = Date.now() - 15 * 60 * 1000;
  let lastUndo = null;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (!r || r.consumed) continue;
    if (rootCanon && r.workspace !== rootCanon) continue;
    if ((r.ts || 0) < cutoff) continue;
    lastUndo = {
      undoId: r.undoId,
      label: r.label,
      fileCount: (r.files || []).length,
      ts: r.ts,
    };
    break;
  }

  // Memoize turn snapshot + overlap calculations so 2.5s idle polls are O(1)
  const memoKey = `${rootCanon}|${conversationId}|${parsed.etag || 'none'}|${updatedAt}|${lastUndo?.undoId || ''}`;
  const memoHit = rewindInfoCache.get(memoKey);
  if (memoHit) return memoHit;

  const scopedTurns = rootCanon && parsed.found
    ? parsed.turns
        .map((t) => ({
          ...t,
          ops: t.ops.filter((op) => {
            const rel = relative(rootCanon, op.absPath);
            return isDirectMemberOfRoot(rootCanon, op.absPath) && !isGitInternalPath(rel);
          }),
        }))
        .filter((t) => t.ops.length > 0)
    : [];

  // Index conversation checkpoints by canonAbs once (O(N))
  const entriesByAbs = new Map();
  for (const e of entries) {
    if (conversationId && e.conversationId !== conversationId) continue;
    if (!entriesByAbs.has(e.canonAbs)) entriesByAbs.set(e.canonAbs, []);
    entriesByAbs.get(e.canonAbs).push(e);
  }

  // Reverse pass computes later-turn overlap in O(T * F) instead of O(T^2 * F)
  const turnSnapshots = {};
  const seenInLaterTurns = new Set();
  for (let i = scopedTurns.length - 1; i >= 0; i--) {
    const t = scopedTurns[i];
    const win = computeTurnWindow(scopedTurns, i);
    const opsByAbs = new Map();
    for (const op of t.ops) {
      if (!opsByAbs.has(op.absPath)) opsByAbs.set(op.absPath, []);
      opsByAbs.get(op.absPath).push(op);
    }

    let laterOverlapCount = 0;
    let snapFiles = 0;
    for (const [absPath, fileOps] of opsByAbs.entries()) {
      if (seenInLaterTurns.has(absPath)) laterOverlapCount++;
      const callIds = new Set(fileOps.map((o) => o.callId).filter(Boolean));
      const ckpt = findEarliestCheckpointForTurn(entriesByAbs.get(absPath) || [], {
        conversationId,
        canonAbs: absPath,
        firstCallId: fileOps[0]?.callId || '',
        callIds,
        window: win,
      });
      if (ckpt) snapFiles++;
    }
    for (const absPath of opsByAbs.keys()) seenInLaterTurns.add(absPath);

    turnSnapshots[t.turnNumber] = {
      totalFiles: opsByAbs.size,
      snapshotFiles: snapFiles,
      hasExactSnapshot: snapFiles > 0 && snapFiles === opsByAbs.size,
      hasPartialSnapshot: snapFiles > 0 && snapFiles < opsByAbs.size,
      laterOverlapCount,
    };
  }

  const result = {
    etag: `${updatedAt}:${Object.keys(turnSnapshots).length}:${lastUndo?.undoId || ''}`,
    turnSnapshots,
    lastUndo,
    knownTurns: turnsMeta.length,
  };
  rewindInfoCache.set(memoKey, result);
  if (rewindInfoCache.size > 16) {
    rewindInfoCache.delete(rewindInfoCache.keys().next().value);
  }
  return result;
}

function captureUndoSnapshotForFiles(storageDir, rootCanon, fileTargets) {
  const backups = [];
  for (const target of fileTargets) {
    const checked = validateSafeRewindTarget(rootCanon, target.relPath || target.absPath);
    if (!checked.ok) return { ok: false, error: checked.error };

    let existed = false;
    let blobHash = null;
    let mode = 0o644;
    if (checked.exists) {
      if (checked.stat.size > MAX_BACKUP_BYTES) {
        return { ok: false, error: `文件超过 4 MB 安全备份上限，拒绝自动覆盖: ${checked.relPath}` };
      }
      const buf = readFileSync(checked.absPath);
      existed = true;
      mode = checked.stat.mode & 0o777;
      blobHash = storeBlob(storageDir, buf);
    }
    backups.push({ absPath: checked.absPath, relPath: checked.relPath, existed, blobHash, mode });
  }
  return { ok: true, backups };
}

function applyReversePatchOps(absPath, ops) {
  const firstOp = ops[0];
  const existsNow = existsSync(absPath);

  if (ops.some((op) => op.targetTruncated || op.replacementTruncated || op.contentTruncated)) {
    return { ok: false, reason: '修改文本超过 128 KB 已被截断且无精确快照，为防丢失代码已跳过' };
  }

  // Enforce size and binary guard BEFORE reading file into memory
  let rawBuf = null;
  if (existsNow) {
    const lst = lstatSync(absPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { ok: false, reason: '跳过符号链接或非普通文件' };
    }
    if (lst.size > MAX_BACKUP_BYTES) {
      return { ok: false, reason: '文件超过 4 MB 安全上限，拒绝反向补丁还原' };
    }
    rawBuf = readFileSync(absPath);
    if (rawBuf.includes(0)) {
      return { ok: false, reason: '二进制文件无精确快照，拒绝文本反向补丁' };
    }
  }

  const isCreateOp = (op) => op.tool === 'write_file' || op.tool === 'apply_edits_create';
  const isEditOp = (op) => op.tool === 'edit_file' || op.tool === 'apply_edits_hunk';

  if (ops.length === 1 && isCreateOp(firstOp) && !firstOp.overwrite && !firstOp.append) {
    if (!firstOp.resolved) {
      return { ok: false, reason: '写入操作尚未确认成功，为防误删已跳过' };
    }
    if (!existsNow) return { ok: true, action: 'noop' };
    const currentText = rawBuf.toString('utf-8');
    const normCur = currentText.replace(/\r\n/g, '\n');
    const normWritten = String(firstOp.content ?? '').replace(/\r\n/g, '\n');
    if (normCur !== normWritten) {
      return { ok: false, reason: '新建文件在之后被继续修改，且无 PreToolUse 快照，为防数据丢失已跳过' };
    }
    return { ok: true, action: 'delete' };
  }

  if (!existsNow || !rawBuf) {
    return { ok: false, reason: '文件当前已不存在，且无 PreToolUse 快照' };
  }

  let text = rawBuf.toString('utf-8');
  const useCrlf = text.includes('\r\n');

  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i];
    if (!isEditOp(op)) {
      return { ok: false, reason: '包含整文件重写操作且无 PreToolUse 快照，无法反向补丁还原' };
    }
    if (op.replaceAll) {
      return { ok: false, reason: '包含全局替换（replaceAll）操作且无 PreToolUse 快照，为避免误替换已跳过' };
    }
    const repRaw = String(op.replacement ?? '');
    const tgtRaw = String(op.target ?? '');
    const repNorm = useCrlf ? repRaw.replace(/\r?\n/g, '\r\n') : repRaw.replace(/\r\n/g, '\n');
    const tgtNorm = useCrlf ? tgtRaw.replace(/\r?\n/g, '\r\n') : tgtRaw.replace(/\r\n/g, '\n');

    if (!repNorm) {
      return { ok: false, reason: '包含纯删除修改且无快照，无法安全定位反向恢复位置' };
    }
    const firstIdx = text.indexOf(repNorm);
    if (firstIdx < 0) {
      return { ok: false, reason: '文件在后续轮次或手动编辑中发生变动，无法精确反向补丁还原' };
    }
    const secondIdx = text.indexOf(repNorm, firstIdx + 1);
    if (secondIdx >= 0) {
      return { ok: false, reason: '匹配到多处相同片段且无快照，为避免误替换已跳过' };
    }
    text = text.slice(0, firstIdx) + tgtNorm + text.slice(firstIdx + repNorm.length);
  }

  return { ok: true, action: 'write', buffer: Buffer.from(text, 'utf-8') };
}

async function resolveGitTopLevel(rootCanon) {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--show-toplevel'],
      { cwd: rootCanon, timeout: 2500 },
    );
    const top = stdout.trim();
    return top ? canonicalizePath(top) : '';
  } catch {
    return '';
  }
}

/**
 * Inspects exact Git porcelain status for `relPath` (including detecting staged new `A`,
 * untracked `??`, and renamed `R` entries with their original `oldPath`).
 */
async function inspectGitPathStatus(rootCanon, relPath) {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'],
      { cwd: rootCanon, maxBuffer: 4 * 1024 * 1024, timeout: 4000 },
    );
    const tokens = stdout.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok || tok.length < 4) continue;
      const xy = tok.slice(0, 2);
      const pathA = tok.slice(3).replace(/\\/g, '/');
      if (xy[0] === 'R' || xy[0] === 'C') {
        const origPath = (tokens[i + 1] || '').replace(/\\/g, '/');
        i++;
        if (pathA === relPath) {
          return { ok: true, found: true, xy, path: pathA, origPath };
        }
      } else if (pathA === relPath) {
        return { ok: true, found: true, xy, path: pathA, origPath: '' };
      }
    }
    return { ok: true, found: false, xy: '', path: relPath, origPath: '' };
  } catch (err) {
    return { ok: false, error: err?.message || 'git status 查询失败' };
  }
}

async function readGitHeadFileStrict(rootCanon, relPath) {
  // First probe existence in HEAD with `cat-file -e` so errors (timeout/maxBuffer) are NEVER mistaken for "untracked"!
  try {
    await execFileAsync(
      'git',
      ['--literal-pathspecs', 'cat-file', '-e', `HEAD:${relPath}`],
      { cwd: rootCanon, timeout: 3000 },
    );
  } catch (err) {
    const stderr = String(err?.stderr || err?.message || '');
    if (err?.killed || err?.code === 'ETIMEDOUT') {
      return { status: 'error', error: '读取 Git HEAD 超时，已取消回滚以防误删文件' };
    }
    if (/exists on disk, but not in|does not exist in|Not a valid object name|unknown revision|bad revision|ambiguous argument 'HEAD'|invalid object name/i.test(stderr)) {
      return { status: 'missing', buffer: null };
    }
    return { status: 'error', error: `无法校验 Git HEAD 状态: ${stderr.slice(0, 120)}` };
  }

  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--literal-pathspecs', 'cat-file', '-p', `HEAD:${relPath}`],
      { cwd: rootCanon, encoding: 'buffer', maxBuffer: 6 * 1024 * 1024, timeout: 5000 },
    );
    return { status: 'found', buffer: stdout };
  } catch (err) {
    if (err?.code === 'ERR_CHILD_PROCESS_STDOUT_MAXBUFFER') {
      return { status: 'error', error: 'Git HEAD 版本超过 6 MB 安全上限，拒绝自动覆盖' };
    }
    return { status: 'error', error: `读取 Git HEAD 内容失败: ${err?.message || '未知错误'}` };
  }
}

async function unstageGitPath(rootCanon, relPath) {
  try {
    await execFileAsync(
      'git',
      ['--literal-pathspecs', 'reset', '-q', 'HEAD', '--', relPath],
      { cwd: rootCanon, timeout: 3000 },
    );
  } catch {
    // Fallback for unborn HEAD (staged new file with no commits yet)
    try {
      await execFileAsync(
        'git',
        ['--literal-pathspecs', 'rm', '--cached', '-q', '--', relPath],
        { cwd: rootCanon, timeout: 3000 },
      );
    } catch {
      // ignore
    }
  }
}

/**
 * Safely rewinds either a single file or an entire Agent turn, ALWAYS saving a
 * pre-rewind safety backup so the user can Undo with 1 click.
 */
export async function rewindChanges({
  workspace,
  scope = 'turn',
  conversationId = '',
  turnNumber = null,
  relPath = '',
  fallbackCwd = '',
}) {
  if (!ALLOWED_SCOPES.has(scope)) {
    return { ok: false, error: `不支持的回滚视图: ${scope}` };
  }
  if (!workspace || typeof workspace !== 'string') {
    return { ok: false, error: '缺少 workspace 参数' };
  }
  const rootCanon = canonicalizePath(workspace);
  if (!existsSync(rootCanon)) {
    return { ok: false, error: '工作区目录不存在' };
  }

  return withWorkspaceLock(rootCanon, async () => {
    const storageDir = getPrimaryStorageDir();
    const plans = []; // { absPath, relPath, action: 'write'|'delete', buffer?, source, unstageAfter? }
    const skipped = [];
    let label = '';

    if (scope === 'turn') {
      if (!conversationId) {
        return { ok: false, error: '当前环境无会话 ID，无法按轮次回滚' };
      }
      const parsed = parseConversationTurns(conversationId, { fallbackCwd: fallbackCwd || rootCanon });
      const scopedTurns = (parsed.turns || [])
        .map((t) => ({
          ...t,
          ops: t.ops.filter((op) => {
            const rel = relative(rootCanon, op.absPath);
            return isDirectMemberOfRoot(rootCanon, op.absPath) && !isGitInternalPath(rel);
          }),
        }))
        .filter((t) => t.ops.length > 0);

      if (scopedTurns.length === 0) {
        return { ok: false, error: '当前会话在工作区内没有可回滚的轮次记录' };
      }

      const turnIdx = turnNumber
        ? scopedTurns.findIndex((t) => t.turnNumber === Number(turnNumber))
        : scopedTurns.length - 1;
      if (turnIdx < 0) {
        return { ok: false, error: `找不到第 ${turnNumber} 轮修改记录` };
      }

      const chosenTurn = scopedTurns[turnIdx];
      const win = computeTurnWindow(scopedTurns, turnIdx);
      const { entries } = loadRewindIndex();
      const convEntries = entries.filter((e) => e.conversationId === conversationId);

      const opsByAbs = new Map();
      for (const op of chosenTurn.ops) {
        if (!opsByAbs.has(op.absPath)) opsByAbs.set(op.absPath, []);
        opsByAbs.get(op.absPath).push(op);
      }

      let targetAbsList = [...opsByAbs.keys()];
      if (relPath) {
        const checked = validateSafeRewindTarget(rootCanon, relPath);
        if (!checked.ok) return { ok: false, error: checked.error };
        if (!opsByAbs.has(checked.absPath)) {
          return { ok: false, error: `第 ${chosenTurn.turnNumber} 轮未修改文件: ${checked.relPath}` };
        }
        targetAbsList = [checked.absPath];
        label = `第 ${chosenTurn.turnNumber} 轮 · ${basename(checked.relPath)}`;
      } else {
        label = `第 ${chosenTurn.turnNumber} 轮（${targetAbsList.length} 个文件）`;
      }

      for (const absPath of targetAbsList) {
        const rel = relative(rootCanon, absPath).replace(/\\/g, '/');
        const checked = validateSafeRewindTarget(rootCanon, rel);
        if (!checked.ok) {
          skipped.push({ path: rel || absPath, reason: checked.error });
          continue;
        }

        const fileOps = opsByAbs.get(absPath) || [];
        const hasUnconfirmedBatchOp = fileOps.some(
          (o) => (o.tool === 'apply_edits_create' || o.tool === 'apply_edits_hunk') && (!o.resolved || o.uncertain),
        );
        if (hasUnconfirmedBatchOp) {
          skipped.push({ path: checked.relPath, reason: '批量编辑尚未确认该文件的落盘状态（或回滚不完整），为防误改已跳过' });
          continue;
        }
        const callIds = new Set(fileOps.map((o) => o.callId).filter(Boolean));
        const ckpt = findEarliestCheckpointForTurn(convEntries, {
          conversationId,
          canonAbs: checked.absPath,
          firstCallId: fileOps[0]?.callId || '',
          callIds,
          window: win,
        });

        if (ckpt) {
          if (!ckpt.existed) {
            plans.push({
              absPath: checked.absPath,
              relPath: checked.relPath,
              action: 'delete',
              source: 'snapshot',
            });
          } else {
            const buf = readBlobVerified(ckpt.blobHash);
            if (!buf) {
              skipped.push({ path: checked.relPath, reason: '快照数据块已过期或损坏' });
              continue;
            }
            plans.push({
              absPath: checked.absPath,
              relPath: checked.relPath,
              action: 'write',
              buffer: buf,
              source: 'snapshot',
            });
          }
        } else {
          if (fileOps.some((o) => o.cwdGuessed)) {
            skipped.push({ path: checked.relPath, reason: '缺少会话原始工作区记录且无 PreToolUse 精确快照，为防误改其他工作树已跳过' });
            continue;
          }
          const rev = applyReversePatchOps(checked.absPath, fileOps);
          if (!rev.ok) {
            skipped.push({ path: checked.relPath, reason: rev.reason || '无法安全还原' });
            continue;
          }
          if (rev.action === 'write') {
            plans.push({
              absPath: checked.absPath,
              relPath: checked.relPath,
              action: 'write',
              buffer: rev.buffer,
              source: 'reverse-patch',
            });
          } else if (rev.action === 'delete') {
            plans.push({
              absPath: checked.absPath,
              relPath: checked.relPath,
              action: 'delete',
              source: 'reverse-patch',
            });
          }
        }
      }
    } else {
      // Git / Session single-file restore: resolve actual Git top-level of the active target!
      if (!relPath) {
        return { ok: false, error: 'Git/会话视图仅支持单文件撤回，请点击具体文件上的撤回按钮' };
      }
      const gitRoot = await resolveGitTopLevel(rootCanon);
      if (!gitRoot) {
        return { ok: false, error: '当前目录不是 Git 仓库，无法恢复至 Git HEAD（请切到「本轮改动」按快照回滚）' };
      }
      const checked = validateSafeRewindTarget(rootCanon, relPath);
      if (!checked.ok) return { ok: false, error: checked.error };

      const gitRel = relative(gitRoot, checked.absPath).replace(/\\/g, '/');
      if (!isStrictSubpath(gitRel) || isGitInternalPath(gitRel) || !isDirectMemberOfRoot(gitRoot, checked.absPath)) {
        return { ok: false, error: '目标文件不在有效 Git 仓库工作树内' };
      }

      const statusRes = await inspectGitPathStatus(gitRoot, gitRel);
      if (!statusRes.ok) {
        return { ok: false, error: statusRes.error || '无法检查 Git 文件状态' };
      }

      // Handle renamed file (`R` in index): restore original path from HEAD + delete new path + unstage both!
      if (statusRes.found && statusRes.xy[0] === 'R' && statusRes.origPath) {
        const origAbsCandidate = join(gitRoot, statusRes.origPath);
        const origChecked = validateSafeRewindTarget(gitRoot, origAbsCandidate);
        if (!origChecked.ok) return { ok: false, error: origChecked.error };
        const origHead = await readGitHeadFileStrict(gitRoot, origChecked.relPath);
        if (origHead.status !== 'found' || !origHead.buffer) {
          return { ok: false, error: origHead.error || `无法从 HEAD 读取重命名前的原文件: ${origChecked.relPath}` };
        }
        label = `撤销重命名 ${basename(origChecked.relPath)} → ${basename(checked.relPath)}`;
        plans.push({
          absPath: origChecked.absPath,
          relPath: relative(rootCanon, origChecked.absPath).replace(/\\/g, '/'),
          gitRoot,
          gitRel: origChecked.relPath,
          action: 'write',
          buffer: origHead.buffer,
          source: 'git-head',
          unstageAfter: true,
        });
        plans.push({
          absPath: checked.absPath,
          relPath: checked.relPath,
          gitRoot,
          gitRel,
          action: 'delete',
          source: 'git-head',
          unstageAfter: true,
        });
      } else {
        const headObj = await readGitHeadFileStrict(gitRoot, gitRel);
        if (headObj.status === 'error') {
          return { ok: false, error: headObj.error };
        }
        if (headObj.status === 'found' && headObj.buffer) {
          label = `恢复 ${basename(checked.relPath)} 至 HEAD`;
          plans.push({
            absPath: checked.absPath,
            relPath: checked.relPath,
            gitRoot,
            gitRel,
            action: 'write',
            buffer: headObj.buffer,
            source: 'git-head',
            unstageAfter: true,
          });
        } else if (statusRes.found && (statusRes.xy === '??' || statusRes.xy[0] === 'A') && checked.exists) {
          label = `移除新建文件 ${basename(checked.relPath)}`;
          plans.push({
            absPath: checked.absPath,
            relPath: checked.relPath,
            gitRoot,
            gitRel,
            action: 'delete',
            source: 'git-untracked',
            unstageAfter: statusRes.xy[0] === 'A',
          });
        } else {
          return {
            ok: false,
            error: '该文件在 Git HEAD 中不存在（如尚未首次提交），为防止误删已拒绝自动移除；请切到「本轮改动」按快照回滚',
          };
        }
      }
    }

    if (plans.length === 0) {
      const firstReason = skipped[0]?.reason || '没有可执行回滚的文件';
      return {
        ok: false,
        error: firstReason,
        skippedFiles: skipped,
      };
    }

    // 1. Capture pre-rewind Undo backup for EVERY file BEFORE mutating anything!
    const backupRes = captureUndoSnapshotForFiles(storageDir, rootCanon, plans);
    if (!backupRes.ok) {
      return { ok: false, error: backupRes.error };
    }

    // 2. Apply planned mutations safely and record post-rewind content hashes (prevents Undo overwriting later edits!)
    const restoredFiles = [];
    const deletedFiles = [];
    const backupModeByAbs = new Map(backupRes.backups.map((b) => [b.absPath, b.mode || 0o644]));
    const postStateByAbs = new Map(); // absPath -> { postExisted, postHash }

    for (const plan of plans) {
      try {
        if (plan.action === 'write') {
          atomicWriteBuffer(plan.absPath, plan.buffer, backupModeByAbs.get(plan.absPath) || 0o644);
          if (plan.unstageAfter) {
            await unstageGitPath(plan.gitRoot || rootCanon, plan.gitRel || plan.relPath);
          }
          restoredFiles.push({ path: plan.relPath, source: plan.source });
          postStateByAbs.set(plan.absPath, {
            postExisted: true,
            postHash: createHash('sha256').update(plan.buffer).digest('hex'),
          });
        } else if (plan.action === 'delete') {
          if (plan.unstageAfter) {
            await unstageGitPath(plan.gitRoot || rootCanon, plan.gitRel || plan.relPath);
          }
          if (existsSync(plan.absPath)) {
            rmSync(plan.absPath, { force: true });
          }
          deletedFiles.push({ path: plan.relPath, source: plan.source });
          postStateByAbs.set(plan.absPath, { postExisted: false, postHash: null });
        }
      } catch (err) {
        skipped.push({ path: plan.relPath, reason: err?.message || '写入失败' });
      }
    }

    const totalTouched = restoredFiles.length + deletedFiles.length;
    if (totalTouched === 0) {
      return {
        ok: false,
        error: skipped[0]?.reason || '回滚写入失败，所有目标文件均未修改',
        skippedFiles: skipped,
      };
    }

    // Persist Undo record ONLY for files that were actually mutated, with post-rewind hashes!
    const undoId = `undo_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    saveUndoRecord({
      undoId,
      ts: Date.now(),
      conversationId: conversationId || '',
      workspace: rootCanon,
      label,
      consumed: false,
      files: backupRes.backups
        .filter((b) => postStateByAbs.has(b.absPath))
        .map((b) => ({ ...b, ...postStateByAbs.get(b.absPath) })),
    });
    rewindInfoCache.clear();

    const sources = [...new Set([...restoredFiles, ...deletedFiles].map((f) => f.source))];
    const sourceLabel = sources.includes('snapshot')
      ? '精确快照'
      : (sources.includes('git-head') ? 'Git HEAD' : (sources.includes('git-untracked') ? '移除新建文件' : '反向补丁'));

    return {
      ok: true,
      undoId,
      label,
      sourceLabel,
      restoredFiles,
      deletedFiles,
      skippedFiles: skipped,
      summary: `已回滚 ${totalTouched} 个文件（${sourceLabel}）${skipped.length ? `，跳过 ${skipped.length} 个` : ''}`,
    };
  });
}

/**
 * 1-click Undo of a previous rewind operation.
 * Pre-validates ALL paths and pre-loads/SHA-256 verifies ALL blobs BEFORE mutating any file on disk!
 */
export async function undoRewind({ workspace, undoId }) {
  if (!workspace || !undoId) {
    return { ok: false, error: '缺少 workspace 或 undoId 参数' };
  }
  const rootCanon = canonicalizePath(workspace);

  return withWorkspaceLock(rootCanon, async () => {
    const storageDir = getPrimaryStorageDir();
    const records = loadUndoRecords();
    const idx = records.findIndex((r) => r && r.undoId === undoId);
    if (idx < 0) {
      return { ok: false, error: '未找到对应的撤销快照（可能已过期）' };
    }
    const rec = records[idx];
    if (canonicalizePath(rec.workspace) !== rootCanon) {
      return { ok: false, error: '工作区不匹配，拒绝执行撤销' };
    }
    if (rec.consumed) {
      return { ok: false, error: '该回滚记录已撤销过' };
    }

    // Phase 1: Pre-validate EVERY path, verify no intervening edits occurred after Rewind, and verify ALL blobs!
    const verifiedOps = [];
    for (const f of rec.files || []) {
      const checked = validateSafeRewindTarget(rootCanon, f.relPath || f.absPath);
      if (!checked.ok) {
        return { ok: false, error: `撤销中止：${checked.error}` };
      }
      // Divergence check: refuse to overwrite files the user modified after Rewind!
      if (typeof f.postExisted === 'boolean') {
        if (f.postExisted !== checked.exists) {
          return {
            ok: false,
            error: `撤销已中止：${checked.relPath} 在回滚后发生变动，为防覆盖新修改已取消撤销`,
          };
        }
        if (f.postExisted && f.postHash) {
          const curHash = createHash('sha256').update(readFileSync(checked.absPath)).digest('hex');
          if (curHash !== f.postHash) {
            return {
              ok: false,
              error: `撤销已中止：${checked.relPath} 在回滚后有新的编辑内容，为防覆盖已取消撤销`,
            };
          }
        }
      }
      if (!f.existed) {
        verifiedOps.push({ ...checked, existed: false, origEntry: f });
      } else {
        const buf = readBlobVerified(f.blobHash);
        if (!buf) {
          return { ok: false, error: `撤销中止：备份数据块缺失或损坏 (${checked.relPath})，未改动任何文件` };
        }
        verifiedOps.push({ ...checked, existed: true, buf, mode: f.mode || 0o644, origEntry: f });
      }
    }

    // Phase 2: Apply verified mutations (retaining any failed entries for safe retry instead of discarding them)
    const restoredFiles = [];
    const deletedFiles = [];
    const failedFiles = [];
    const remainingEntries = [];
    for (const op of verifiedOps) {
      try {
        if (!op.existed) {
          if (existsSync(op.absPath)) {
            rmSync(op.absPath, { force: true });
            deletedFiles.push(op.relPath);
          }
        } else {
          atomicWriteBuffer(op.absPath, op.buf, op.mode);
          restoredFiles.push(op.relPath);
        }
      } catch (err) {
        failedFiles.push({ path: op.relPath, reason: err?.message || '写入失败' });
        remainingEntries.push(op.origEntry);
      }
    }

    if (failedFiles.length > 0 && restoredFiles.length + deletedFiles.length === 0) {
      return { ok: false, error: `撤销写入失败: ${failedFiles[0].reason}` };
    }

    if (remainingEntries.length > 0) {
      records[idx] = { ...rec, consumed: false, files: remainingEntries };
    } else {
      records[idx] = { ...rec, consumed: true };
    }
    writeUndoRecords(storageDir, records);
    rewindInfoCache.clear();

    return {
      ok: true,
      restoredFiles,
      deletedFiles,
      failedFiles,
      summary: `已撤销回滚，恢复 ${restoredFiles.length + deletedFiles.length} 个文件${failedFiles.length ? `（${failedFiles.length} 个失败）` : ''}`,
    };
  });
}

const MAX_EXTERNAL_DIFF_BYTES = 5 * 1024 * 1024;
const MAX_BATCH_DIFF_FILES = 80;

function isCreateOpKind(op) {
  return op?.tool === 'write_file' || op?.tool === 'apply_edits_create';
}

function isEditOpKind(op) {
  return op?.tool === 'edit_file' || op?.tool === 'apply_edits_hunk';
}

function normalizeForLineEnding(str, useCrlf) {
  const s = String(str ?? '');
  return useCrlf ? s.replace(/\r?\n/g, '\r\n') : s.replace(/\r\n/g, '\n');
}

function findBestTargetIndex(text, tgtNorm, startLine = 0) {
  const firstIdx = text.indexOf(tgtNorm);
  if (firstIdx < 0) return -1;
  const secondIdx = text.indexOf(tgtNorm, firstIdx + 1);
  if (secondIdx < 0 || !startLine || startLine <= 1) return firstIdx;

  // Disambiguate repeated targets using 1-based line proximity when available
  let bestIdx = firstIdx;
  let bestDist = Infinity;
  let pos = firstIdx;
  while (pos >= 0) {
    let lineNum = 1;
    for (let i = 0; i < pos; i++) {
      if (text.charCodeAt(i) === 10) lineNum++;
    }
    const dist = Math.abs(lineNum - startLine);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = pos;
    }
    pos = text.indexOf(tgtNorm, pos + 1);
  }
  return bestIdx;
}

/**
 * Forward-applies an ordered list of transcript edit operations onto `initialText`
 * to reconstruct the exact post-turn text state for historical turn diff viewing.
 */
export function applyForwardOpsToText(initialText, ops = [], initialExisted = true) {
  if (!Array.isArray(ops) || ops.length === 0) {
    return { ok: true, existed: initialExisted, text: String(initialText ?? '') };
  }
  if (ops.some((op) => op.targetTruncated || op.replacementTruncated || op.contentTruncated)) {
    return { ok: false };
  }

  let existed = Boolean(initialExisted);
  let text = existed ? String(initialText ?? '') : '';

  for (const op of ops) {
    if (isCreateOpKind(op)) {
      const content = String(op.content ?? '');
      if (op.append && existed) {
        text += content;
      } else {
        text = content;
        existed = true;
      }
      continue;
    }
    if (!isEditOpKind(op) || !existed) {
      return { ok: false };
    }
    const useCrlf = text.includes('\r\n');
    const tgtNorm = normalizeForLineEnding(op.target, useCrlf);
    const repNorm = normalizeForLineEnding(op.replacement, useCrlf);
    if (!tgtNorm) {
      return { ok: false };
    }
    if (op.replaceAll) {
      if (!text.includes(tgtNorm)) return { ok: false };
      text = text.split(tgtNorm).join(repNorm);
    } else {
      const idx = findBestTargetIndex(text, tgtNorm, Number(op.startLineHint || op.startLine) || 0);
      if (idx < 0) return { ok: false };
      text = text.slice(0, idx) + repNorm + text.slice(idx + tgtNorm.length);
    }
  }

  return { ok: true, existed, text };
}

function reversePatchTextOps(initialText, ops = []) {
  if (!Array.isArray(ops) || ops.length === 0) {
    return { ok: true, existed: true, text: String(initialText ?? '') };
  }
  if (ops.some((op) => op.targetTruncated || op.replacementTruncated || op.contentTruncated)) {
    return { ok: false };
  }

  const firstOp = ops[0];
  if (ops.length === 1 && isCreateOpKind(firstOp) && !firstOp.overwrite && !firstOp.append) {
    const normCur = String(initialText ?? '').replace(/\r\n/g, '\n');
    const normWritten = String(firstOp.content ?? '').replace(/\r\n/g, '\n');
    if (normCur !== normWritten) return { ok: false };
    return { ok: true, existed: false, text: '' };
  }

  let text = String(initialText ?? '');
  const useCrlf = text.includes('\r\n');

  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i];
    if (!isEditOpKind(op) || op.replaceAll) return { ok: false };
    const repNorm = normalizeForLineEnding(op.replacement, useCrlf);
    const tgtNorm = normalizeForLineEnding(op.target, useCrlf);
    if (!repNorm) return { ok: false };
    const firstIdx = text.indexOf(repNorm);
    if (firstIdx < 0) return { ok: false };
    const secondIdx = text.indexOf(repNorm, firstIdx + 1);
    if (secondIdx >= 0) return { ok: false };
    text = text.slice(0, firstIdx) + tgtNorm + text.slice(firstIdx + repNorm.length);
  }

  return { ok: true, existed: true, text };
}

function synthesizeOpsBeforeAfter(ops = []) {
  const beforeParts = [];
  const afterParts = [];
  let hasBefore = false;
  let hasAfter = false;

  for (const op of ops) {
    if (isCreateOpKind(op)) {
      const content = String(op.content ?? '');
      if (op.overwrite || op.append) {
        beforeParts.push('// (previous file content unavailable without snapshot)');
        hasBefore = true;
      }
      afterParts.push(content);
      hasAfter = true;
    } else if (isEditOpKind(op)) {
      beforeParts.push(String(op.target ?? ''));
      afterParts.push(String(op.replacement ?? ''));
      hasBefore = true;
      hasAfter = true;
    }
  }

  return {
    beforeExisted: hasBefore,
    beforeBuf: hasBefore ? Buffer.from(beforeParts.join('\n\n// ---\n\n'), 'utf-8') : Buffer.alloc(0),
    afterExisted: hasAfter,
    afterBuf: hasAfter ? Buffer.from(afterParts.join('\n\n// ---\n\n'), 'utf-8') : Buffer.alloc(0),
  };
}

function readLiveDiskBuffer(absPath) {
  try {
    if (!existsSync(absPath)) return { ok: true, existed: false, buf: Buffer.alloc(0) };
    const st = statSync(absPath);
    if (st.isDirectory()) return { ok: false, error: '目标路径是目录，无法打开文件对比' };
    if (!st.isFile()) return { ok: false, error: '目标不是普通文件' };
    if (st.size > MAX_EXTERNAL_DIFF_BYTES) {
      return { ok: false, error: '文件超过 5 MB 对比上限' };
    }
    return { ok: true, existed: true, buf: readFileSync(absPath) };
  } catch (err) {
    return { ok: false, error: err?.message || '读取文件失败' };
  }
}

async function readHeadCandidatesBuffer(gitRoot, relCandidates = []) {
  if (!gitRoot) return { existed: false, buf: Buffer.alloc(0) };
  for (const gitRel of relCandidates) {
    if (!gitRel) continue;
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['--literal-pathspecs', '-c', 'core.quotepath=false', 'show', `HEAD:${gitRel}`],
        {
          cwd: gitRoot,
          encoding: 'buffer',
          maxBuffer: 10 * 1024 * 1024,
          timeout: 5000,
        },
      );
      return { existed: true, buf: stdout };
    } catch {
      // try next candidate
    }
  }
  return { existed: false, buf: Buffer.alloc(0) };
}

function readCheckpointState(ckpt) {
  if (!ckpt) return null;
  if (!ckpt.existed) return { existed: false, buf: Buffer.alloc(0) };
  const buf = readBlobVerified(ckpt.blobHash);
  if (!buf) return null;
  return { existed: true, buf };
}

/**
 * Resolves exact scope-aware `(before, after)` file buffers for external IDE diff viewing.
 * - `git`: `HEAD` vs live working-tree file.
 * - `turn`: exact before/after state of the selected turn (using PreToolUse snapshots + forward/reverse op reconstruction)
 *   so inspecting Turn 1 NEVER shows unrelated changes from Turn 2+ or HEAD.
 * - `session`: earliest session PreToolUse snapshot (or HEAD / reverse-patched session ops) vs live file.
 */
export async function resolveScopedFileBeforeAfter({
  workspace,
  relPath,
  oldPath = '',
  scope = 'git',
  conversationId = '',
  turnNumber = null,
  fallbackCwd = '',
}) {
  if (!workspace || typeof workspace !== 'string' || !relPath || typeof relPath !== 'string') {
    return { ok: false, error: '缺少 workspace 或 relPath 参数' };
  }
  const wsCanon = canonicalizePath(workspace);
  if (!existsSync(wsCanon)) {
    return { ok: false, error: `工作区不存在: ${workspace}` };
  }

  const gitRoot = await resolveGitTopLevel(wsCanon);
  const baseRoot = gitRoot || wsCanon;
  const checked = resolvePathInsideRoot(baseRoot, relPath, { allowMissing: true });
  if (!checked.ok) {
    return { ok: false, error: checked.error };
  }
  const safeRel = checked.relPath;
  const absPath = checked.absPath;

  const disk = readLiveDiskBuffer(absPath);
  if (!disk.ok) {
    return { ok: false, error: `${disk.error}: ${safeRel}` };
  }

  const headCandidates = [safeRel];
  if (oldPath && typeof oldPath === 'string' && oldPath !== safeRel) {
    const checkedOld = resolvePathInsideRoot(baseRoot, oldPath, { allowMissing: true });
    if (checkedOld.ok) headCandidates.push(checkedOld.relPath);
  }

  const normScope = ALLOWED_SCOPES.has(scope) ? scope : 'git';

  // 1. Turn-scoped exact before/after reconstruction
  if (normScope === 'turn' && conversationId) {
    const parsed = parseConversationTurns(conversationId, { fallbackCwd: fallbackCwd || wsCanon });
    if (parsed.found && parsed.turns.length > 0) {
      const scopedTurns = parsed.turns
        .map((t) => ({
          ...t,
          ops: t.ops.filter((op) => isDirectMemberOfRoot(baseRoot, op.absPath)),
        }))
        .filter((t) => t.ops.length > 0);

      if (scopedTurns.length > 0) {
        let turnIdx = scopedTurns.length - 1;
        if (turnNumber) {
          const foundIdx = scopedTurns.findIndex((t) => t.turnNumber === Number(turnNumber));
          if (foundIdx >= 0) turnIdx = foundIdx;
        }
        const chosenTurn = scopedTurns[turnIdx];
        const fileOps = chosenTurn.ops.filter((op) => op.absPath === absPath);

        if (fileOps.length > 0) {
          let laterTurnIdx = -1;
          for (let i = turnIdx + 1; i < scopedTurns.length; i++) {
            if (scopedTurns[i].ops.some((op) => op.absPath === absPath)) {
              laterTurnIdx = i;
              break;
            }
          }
          const hasLaterTurnOps = laterTurnIdx >= 0;

          const { entries } = loadRewindIndex();
          const convEntries = entries.filter((e) => e.conversationId === conversationId && e.canonAbs === absPath);
          const beforeCkpt = findEarliestCheckpointForTurn(convEntries, {
            conversationId,
            canonAbs: absPath,
            firstCallId: fileOps[0]?.callId || '',
            callIds: new Set(fileOps.map((o) => o.callId).filter(Boolean)),
            window: computeTurnWindow(scopedTurns, turnIdx),
          });
          const beforeState = readCheckpointState(beforeCkpt);

          let nextState = null;
          if (hasLaterTurnOps) {
            const nextOps = scopedTurns[laterTurnIdx].ops.filter((op) => op.absPath === absPath);
            const nextCkpt = findEarliestCheckpointForTurn(convEntries, {
              conversationId,
              canonAbs: absPath,
              firstCallId: nextOps[0]?.callId || '',
              callIds: new Set(nextOps.map((o) => o.callId).filter(Boolean)),
              window: computeTurnWindow(scopedTurns, laterTurnIdx),
            });
            nextState = readCheckpointState(nextCkpt);
          }

          if (beforeState) {
            if (!hasLaterTurnOps) {
              return {
                ok: true,
                repoRoot: baseRoot,
                relPath: safeRel,
                absPath,
                beforeExisted: beforeState.existed,
                beforeBuf: beforeState.buf,
                afterExisted: disk.existed,
                afterBuf: disk.buf,
                canUseLiveRightFile: disk.existed,
                scope: 'turn',
                turnNumber: chosenTurn.turnNumber,
                leftTag: `T${chosenTurn.turnNumber}-BEFORE`,
                rightTag: `T${chosenTurn.turnNumber}-AFTER`,
                source: 'turn-snapshot',
              };
            }
            // Historical turn with later turns touching this file -> reconstruct exact post-turn state
            if (!beforeState.buf.includes(0)) {
              const fwd = applyForwardOpsToText(
                beforeState.existed ? beforeState.buf.toString('utf-8') : '',
                fileOps,
                beforeState.existed,
              );
              if (fwd.ok) {
                return {
                  ok: true,
                  repoRoot: baseRoot,
                  relPath: safeRel,
                  absPath,
                  beforeExisted: beforeState.existed,
                  beforeBuf: beforeState.buf,
                  afterExisted: fwd.existed,
                  afterBuf: fwd.existed ? Buffer.from(fwd.text, 'utf-8') : Buffer.alloc(0),
                  canUseLiveRightFile: false,
                  scope: 'turn',
                  turnNumber: chosenTurn.turnNumber,
                  leftTag: `T${chosenTurn.turnNumber}-BEFORE`,
                  rightTag: `T${chosenTurn.turnNumber}-AFTER`,
                  source: 'turn-snapshot-forward',
                };
              }
            }
            if (nextState) {
              return {
                ok: true,
                repoRoot: baseRoot,
                relPath: safeRel,
                absPath,
                beforeExisted: beforeState.existed,
                beforeBuf: beforeState.buf,
                afterExisted: nextState.existed,
                afterBuf: nextState.buf,
                canUseLiveRightFile: false,
                scope: 'turn',
                turnNumber: chosenTurn.turnNumber,
                leftTag: `T${chosenTurn.turnNumber}-BEFORE`,
                rightTag: `T${chosenTurn.turnNumber}-AFTER`,
                source: 'turn-snapshot-next',
              };
            }
          }

          // No usable PreToolUse snapshot: try reverse-patching from nextState or live disk file
          const anchorAfter = hasLaterTurnOps && nextState && nextState.existed && !nextState.buf.includes(0)
            ? { text: nextState.buf.toString('utf-8'), existed: true, canLive: false }
            : (disk.existed && !disk.buf.includes(0)
                ? { text: disk.buf.toString('utf-8'), existed: true, canLive: !hasLaterTurnOps }
                : null);

          if (anchorAfter) {
            let afterText = anchorAfter.text;
            let afterOk = true;
            if (hasLaterTurnOps && anchorAfter.canLive === false && !nextState) {
              // Unwind later turns in reverse from live disk
              for (let i = scopedTurns.length - 1; i > turnIdx; i--) {
                const opsI = scopedTurns[i].ops.filter((op) => op.absPath === absPath);
                if (!opsI.length) continue;
                const revLater = reversePatchTextOps(afterText, opsI);
                if (!revLater.ok || !revLater.existed) {
                  afterOk = false;
                  break;
                }
                afterText = revLater.text;
              }
            }
            if (afterOk) {
              const revTurn = reversePatchTextOps(afterText, fileOps);
              if (revTurn.ok) {
                return {
                  ok: true,
                  repoRoot: baseRoot,
                  relPath: safeRel,
                  absPath,
                  beforeExisted: revTurn.existed,
                  beforeBuf: revTurn.existed ? Buffer.from(revTurn.text, 'utf-8') : Buffer.alloc(0),
                  afterExisted: true,
                  afterBuf: Buffer.from(afterText, 'utf-8'),
                  canUseLiveRightFile: !hasLaterTurnOps && disk.existed,
                  scope: 'turn',
                  turnNumber: chosenTurn.turnNumber,
                  leftTag: `T${chosenTurn.turnNumber}-BEFORE`,
                  rightTag: `T${chosenTurn.turnNumber}-AFTER`,
                  source: 'turn-reverse-patch',
                };
              }
            }
          }

          // Try applying turn ops onto HEAD (gives full file context when turn edited HEAD directly)
          const headRes = await readHeadCandidatesBuffer(gitRoot, headCandidates);
          if (headRes.existed && !headRes.buf.includes(0)) {
            const fwdHead = applyForwardOpsToText(headRes.buf.toString('utf-8'), fileOps, true);
            if (fwdHead.ok) {
              return {
                ok: true,
                repoRoot: baseRoot,
                relPath: safeRel,
                absPath,
                beforeExisted: true,
                beforeBuf: headRes.buf,
                afterExisted: fwdHead.existed,
                afterBuf: fwdHead.existed ? Buffer.from(fwdHead.text, 'utf-8') : Buffer.alloc(0),
                canUseLiveRightFile: false,
                scope: 'turn',
                turnNumber: chosenTurn.turnNumber,
                leftTag: `T${chosenTurn.turnNumber}-BEFORE`,
                rightTag: `T${chosenTurn.turnNumber}-AFTER`,
                source: 'turn-head-forward',
              };
            }
          }

          // Last-resort turn-scoped synthetic hunks (never mislead with unrelated later-turn Git diff)
          const synth = synthesizeOpsBeforeAfter(fileOps);
          return {
            ok: true,
            repoRoot: baseRoot,
            relPath: safeRel,
            absPath,
            beforeExisted: synth.beforeExisted,
            beforeBuf: synth.beforeBuf,
            afterExisted: synth.afterExisted,
            afterBuf: synth.afterBuf,
            canUseLiveRightFile: false,
            scope: 'turn',
            turnNumber: chosenTurn.turnNumber,
            leftTag: `T${chosenTurn.turnNumber}-BEFORE`,
            rightTag: `T${chosenTurn.turnNumber}-AFTER`,
            source: 'turn-synthetic',
          };
        }
      }
    }
  }

  // 2. Session-scoped before/after: earliest PreToolUse snapshot in conversation -> HEAD -> reverse-patch
  if (normScope === 'session' && conversationId) {
    const { entries } = loadRewindIndex();
    const earliest = entries.find((e) => e.conversationId === conversationId && e.canonAbs === absPath);
    const earliestState = readCheckpointState(earliest);
    if (earliestState) {
      return {
        ok: true,
        repoRoot: baseRoot,
        relPath: safeRel,
        absPath,
        beforeExisted: earliestState.existed,
        beforeBuf: earliestState.buf,
        afterExisted: disk.existed,
        afterBuf: disk.buf,
        canUseLiveRightFile: disk.existed,
        scope: 'session',
        turnNumber: null,
        leftTag: 'SESSION-BEFORE',
        rightTag: 'SESSION-AFTER',
        source: 'session-snapshot',
      };
    }

    const headRes = await readHeadCandidatesBuffer(gitRoot, headCandidates);
    const sameAsHead = headRes.existed && disk.existed && headRes.buf.equals(disk.buf);
    if (sameAsHead && !disk.buf.includes(0)) {
      // File was already committed during this session -> reconstruct session diff from transcript ops
      const parsed = parseConversationTurns(conversationId, { fallbackCwd: fallbackCwd || wsCanon });
      const allOps = [];
      for (const t of parsed.turns || []) {
        for (const op of t.ops || []) {
          if (op.absPath === absPath) allOps.push(op);
        }
      }
      if (allOps.length > 0) {
        const rev = reversePatchTextOps(disk.buf.toString('utf-8'), allOps);
        if (rev.ok) {
          return {
            ok: true,
            repoRoot: baseRoot,
            relPath: safeRel,
            absPath,
            beforeExisted: rev.existed,
            beforeBuf: rev.existed ? Buffer.from(rev.text, 'utf-8') : Buffer.alloc(0),
            afterExisted: disk.existed,
            afterBuf: disk.buf,
            canUseLiveRightFile: disk.existed,
            scope: 'session',
            turnNumber: null,
            leftTag: 'SESSION-BEFORE',
            rightTag: 'SESSION-AFTER',
            source: 'session-reverse-patch',
          };
        }
      }
    }
  }

  // 3. Git working-tree diff (default & fallback): HEAD vs live working-tree file
  const headRes = await readHeadCandidatesBuffer(gitRoot, headCandidates);
  if (!disk.existed && !headRes.existed) {
    return { ok: false, error: `文件既不在工作区也不在 HEAD 中: ${safeRel}` };
  }
  return {
    ok: true,
    repoRoot: baseRoot,
    relPath: safeRel,
    absPath,
    beforeExisted: headRes.existed,
    beforeBuf: headRes.buf,
    afterExisted: disk.existed,
    afterBuf: disk.buf,
    canUseLiveRightFile: disk.existed,
    scope: normScope,
    turnNumber: null,
    leftTag: headRes.existed ? 'HEAD' : 'EMPTY',
    rightTag: disk.existed ? 'WORKTREE' : 'DELETED',
    source: 'git-head',
  };
}

/**
 * Resolves `(before, after)` file snapshots for ALL files in the active scope
 * (`turn`, `session`, or `git`) to power multi-file / directory external IDE diff.
 */
export async function resolveAllScopedFilesBeforeAfter({
  workspace,
  scope = 'git',
  conversationId = '',
  turnNumber = null,
  fallbackCwd = '',
  hideNoise = false,
}) {
  if (!workspace || typeof workspace !== 'string') {
    return { ok: false, error: '缺少 workspace 参数' };
  }
  const wsCanon = canonicalizePath(workspace);
  if (!existsSync(wsCanon)) {
    return { ok: false, error: `工作区不存在: ${workspace}` };
  }

  const gitRoot = await resolveGitTopLevel(wsCanon);
  const baseRoot = gitRoot || wsCanon;
  const normScope = ALLOWED_SCOPES.has(scope) ? scope : 'git';

  const targets = []; // { relPath, oldPath }
  const seenRel = new Set();
  const addTarget = (relPath, oldPath = '') => {
    const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm || seenRel.has(norm) || isGitInternalPath(norm)) return;
    seenRel.add(norm);
    targets.push({ relPath: norm, oldPath: String(oldPath || '').replace(/\\/g, '/') });
  };

  let label = normScope;
  let resolvedTurnNumber = turnNumber ? Number(turnNumber) : null;

  if (normScope === 'turn' && conversationId) {
    const parsed = parseConversationTurns(conversationId, { fallbackCwd: fallbackCwd || wsCanon });
    const scopedTurns = (parsed.turns || [])
      .map((t) => ({
        ...t,
        ops: t.ops.filter((op) => isDirectMemberOfRoot(baseRoot, op.absPath)),
      }))
      .filter((t) => t.ops.length > 0);
    if (scopedTurns.length > 0) {
      const chosenTurn = (resolvedTurnNumber
        ? scopedTurns.find((t) => t.turnNumber === resolvedTurnNumber)
        : null) || scopedTurns[scopedTurns.length - 1];
      resolvedTurnNumber = chosenTurn.turnNumber;
      label = `turn-${chosenTurn.turnNumber}`;
      for (const op of chosenTurn.ops) {
        const rel = relative(baseRoot, op.absPath).replace(/\\/g, '/');
        if (isStrictSubpath(rel)) addTarget(rel);
      }
    }
  } else if (normScope === 'session') {
    if (!conversationId) {
      return { ok: false, error: '当前视图缺少对话 ID，无法生成会话级对比' };
    }
    label = 'session';
    const convInfo = getConversationEditedPaths(conversationId, { fallbackCwd: fallbackCwd || wsCanon });
    const agentState = loadAgentEditsState();
    const hookEdits = Array.isArray(agentState?.editsByConversation?.[conversationId])
      ? agentState.editsByConversation[conversationId]
      : [];
    for (const rawPath of [...convInfo.orderedPaths, ...hookEdits]) {
      if (!rawPath) continue;
      const canon = canonicalizePath(rawPath);
      if (!isDirectMemberOfRoot(baseRoot, canon)) continue;
      const rel = relative(baseRoot, canon).replace(/\\/g, '/');
      if (isStrictSubpath(rel)) addTarget(rel);
    }
  } else if (normScope === 'git' && gitRoot) {
    label = 'git';
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'],
        { cwd: gitRoot, maxBuffer: 8 * 1024 * 1024, timeout: 5000 },
      );
      const { statusMap, renameMap } = parseStatusMapZ(stdout);
      for (const [rel, code] of statusMap.entries()) {
        if (!isDirectMemberOfRoot(gitRoot, join(gitRoot, rel))) continue;
        const isDeleted = code.includes('D');
        if (hideNoise && (isGeneratedPath(rel) || isDeleted)) continue;
        addTarget(rel, renameMap.get(rel) || '');
      }
    } catch (err) {
      return { ok: false, error: err?.message || '读取 Git 变更列表失败' };
    }
  }

  if (targets.length === 0) {
    return { ok: false, error: '当前视图下没有可对比的变更文件' };
  }

  const capped = targets.slice(0, MAX_BATCH_DIFF_FILES);
  const files = [];
  let skippedCount = Math.max(0, targets.length - capped.length);

  for (const item of capped) {
    const res = await resolveScopedFileBeforeAfter({
      workspace: baseRoot,
      relPath: item.relPath,
      oldPath: item.oldPath,
      scope: normScope,
      conversationId,
      turnNumber: resolvedTurnNumber,
      fallbackCwd: fallbackCwd || wsCanon,
    });
    if (!res.ok) {
      skippedCount++;
      continue;
    }
    files.push(res);
  }

  if (files.length === 0) {
    return { ok: false, error: '未能读取到可对比的变更文件（可能均为大文件或已失效）' };
  }

  return {
    ok: true,
    repoRoot: baseRoot,
    scope: normScope,
    turnNumber: resolvedTurnNumber,
    label,
    files,
    totalCount: targets.length,
    skippedCount,
  };
}
