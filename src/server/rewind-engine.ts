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
  type Stats,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import type {
  RewindFileAction,
  RewindInfo,
  RewindResult,
  RewindSkippedFile,
  TurnSnapshotSummary,
  UndoRewindResult,
  UndoSummary,
} from '../shared/types.ts';
import { canonicalizePath, isStrictSubpath, resolvePathInsideRoot } from './path-safety.ts';
import { getAllDataDirs, resolveDataDir } from './prefs-store.ts';
import { atomicWriteJson, withAsyncDirLock } from './runtime-utils.ts';
import { parseConversationTurns, type TranscriptOp, type TranscriptTurn } from './transcript-tracker.ts';
import { isDirectMemberOfRoot } from './worktree-discovery.ts';

const execFileAsync = promisify(execFile);
const MAX_BACKUP_BYTES = 4 * 1024 * 1024;
const MAX_UNDO_RECORDS = 20;
const BLOB_GC_GRACE_MS = 120 * 1000;
const ALLOWED_SCOPES = new Set(['turn', 'git', 'session']);

export interface GitIndexState {
  existed: boolean;
  mode?: string;
  oid?: string;
  intentToAdd?: boolean;
}

export interface RewindCheckpointEntry {
  id: string;
  ts?: number;
  conversationId?: string;
  toolCallId?: string;
  absPath: string;
  canonAbs: string;
  existed: boolean;
  blobHash?: string | null;
  size?: number;
  mode?: number;
  [key: string]: unknown;
}

export interface UndoBackupFileEntry {
  absPath: string;
  relPath: string;
  existed: boolean;
  blobHash: string | null;
  mode: number;
  postExisted?: boolean;
  postHash?: string | null;
  postMode?: number;
  gitRoot?: string;
  gitRel?: string;
  preIndex?: GitIndexState;
  postIndex?: GitIndexState;
}

export interface UndoRecord {
  undoId: string;
  ts: number;
  conversationId: string;
  workspace: string;
  label: string;
  consumed: boolean;
  files: UndoBackupFileEntry[];
}

export interface TurnTimeWindow {
  hasTimestamps: boolean;
  startMs: number;
  endMs: number;
}

// Mtime-keyed caches so 2.5s idle polls do O(1) lookups with ZERO re-parsing or syscall storms
const indexFileCache = new Map<string, { sig: string; entries: RewindCheckpointEntry[]; updatedAt: number }>();
const undoFileCache = new Map<string, { sig: string; records: UndoRecord[] }>();
const rewindInfoCache = new Map<string, RewindInfo>();
// Tracks undoIds whose files were already restored on disk when the final lock-protected
// `consumed: true` write timed out, preventing stale Undo banners and duplicate replays.
const locallyConsumedUndoIds = new Set<string>();
const workspaceMutex = new Map<string, Promise<void>>();

export function invalidateRewindCaches(): void {
  indexFileCache.clear();
  undoFileCache.clear();
  rewindInfoCache.clear();
}

function withWorkspaceLock<T>(rootCanon: string, fn: () => Promise<T>): Promise<T> {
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

export function isGitInternalPath(relPath: string): boolean {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .some((seg) => seg.toLowerCase() === '.git');
}

function getCandidateDataDirs(): string[] {
  return getAllDataDirs();
}

function getPrimaryStorageDir(): string {
  return resolveDataDir();
}

let undoStoreMutex: Promise<void> = Promise.resolve();

async function withUndoStoreLock<T>(
  storageDir: string,
  fn: () => T | Promise<T>,
  { waitMs = 1500 }: { waitMs?: number } = {},
): Promise<T> {
  const prev = undoStoreMutex;
  let release!: () => void;
  undoStoreMutex = new Promise<void>((r) => { release = r; });
  await prev;
  try {
    let result!: T;
    const locked = await withAsyncDirLock(storageDir, { waitMs }, async () => {
      result = await fn();
    });
    if (!locked) {
      throw new Error('存储目录正被占用，请稍后重试');
    }
    return result;
  } finally {
    release();
  }
}

function atomicWriteBuffer(targetPath: string, buf: Buffer, mode = 0o644): void {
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

function storeBlob(storageDir: string, buf: Buffer): string {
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

export function readBlobVerified(hash: string | null | undefined): Buffer | null {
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

type SafeRewindTargetResult =
  | {
      ok: true;
      absPath: string;
      relPath: string;
      exists: boolean;
      stat: Stats | null;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Validates that `relOrAbsPath` is strictly inside `rootCanon`, NOT inside any `.git` directory
 * (case-insensitive, including submodules), and NOT a symlink (including broken/dangling symlinks!).
 */
function validateSafeRewindTarget(rootCanon: string, relOrAbsPath: string): SafeRewindTargetResult {
  const leafCheck = resolvePathInsideRoot(rootCanon, relOrAbsPath, {
    allowMissing: true,
    resolveLeafSymlink: false,
  });
  if (!leafCheck.ok) return { ok: false, error: leafCheck.error };
  if (isGitInternalPath(leafCheck.relPath) || isGitInternalPath(leafCheck.absPath)) {
    return { ok: false, error: `禁止修改受保护的 .git 目录文件: ${leafCheck.relPath}` };
  }

  let lst: Stats | null = null;
  try {
    lst = lstatSync(leafCheck.absPath);
  } catch (err: unknown) {
    const e = err as { code?: string };
    if (e?.code !== 'ENOENT') {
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

function readCachedIndexFile(filePath: string, isJsonl: boolean): { entries: RewindCheckpointEntry[]; updatedAt: number } {
  let st: Stats;
  try {
    st = statSync(filePath);
  } catch {
    indexFileCache.delete(filePath);
    return { entries: [], updatedAt: 0 };
  }
  const sig = `${st.ino}:${st.mtimeMs}:${st.size}`;
  const hit = indexFileCache.get(filePath);
  if (hit && hit.sig === sig) return hit;

  const entries: RewindCheckpointEntry[] = [];
  let updatedAt = st.mtimeMs;
  try {
    const raw = readFileSync(filePath, 'utf-8');
    if (isJsonl) {
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as Partial<RewindCheckpointEntry> | null;
          if (e && typeof e.id === 'string' && typeof e.absPath === 'string') {
            entries.push({ ...e, id: e.id, absPath: e.absPath, existed: Boolean(e.existed), canonAbs: canonicalizePath(e.absPath) });
            if ((Number(e.ts) || 0) > updatedAt) updatedAt = Number(e.ts) || 0;
          }
        } catch {
          // ignore partial/corrupt line
        }
      }
    } else {
      const parsed = JSON.parse(raw) as { updatedAt?: number; entries?: Array<Partial<RewindCheckpointEntry>> } | null;
      if (parsed && Array.isArray(parsed.entries)) {
        if ((Number(parsed.updatedAt) || 0) > updatedAt) updatedAt = Number(parsed.updatedAt) || 0;
        for (const e of parsed.entries) {
          if (e && typeof e.id === 'string' && typeof e.absPath === 'string') {
            entries.push({ ...e, id: e.id, absPath: e.absPath, existed: Boolean(e.existed), canonAbs: canonicalizePath(e.absPath) });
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

export function loadRewindIndex(): { entries: RewindCheckpointEntry[]; updatedAt: number } {
  const byId = new Map<string, RewindCheckpointEntry>();
  let newestUpdatedAt = 0;
  for (const dir of getCandidateDataDirs()) {
    const files: Array<[string, boolean]> = [['rewind-index.jsonl', true], ['rewind-index.json', false]];
    for (const [fileName, isJsonl] of files) {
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

function loadUndoRecords(): UndoRecord[] {
  const p = join(getPrimaryStorageDir(), 'rewind-undo.json');
  let st: Stats;
  try {
    st = statSync(p);
  } catch {
    undoFileCache.delete(p);
    return [];
  }
  const sig = `${st.ino}:${st.mtimeMs}:${st.size}`;
  const hit = undoFileCache.get(p);
  if (hit && hit.sig === sig) return hit.records;

  let records: UndoRecord[] = [];
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf-8')) as { records?: UndoRecord[] } | null;
    if (parsed && Array.isArray(parsed.records)) records = parsed.records;
  } catch {
    records = [];
  }
  undoFileCache.set(p, { sig, records });
  return records;
}

function gcSidecarUndoBlobs(storageDir: string, activeRecords: UndoRecord[]): void {
  try {
    const blobsDir = join(storageDir, 'rewind-blobs');
    if (!existsSync(blobsDir)) return;
    const files = readdirSync(blobsDir);
    if (files.length <= 80) return;

    const keep = new Set<string>();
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

function writeUndoRecords(storageDir: string, records: UndoRecord[]): void {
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

async function saveUndoRecord(record: UndoRecord): Promise<void> {
  const storageDir = getPrimaryStorageDir();
  await withUndoStoreLock(storageDir, () => {
    undoFileCache.delete(join(storageDir, 'rewind-undo.json'));
    const records = loadUndoRecords()
      .filter((r) => r && r.undoId !== record.undoId)
      .map((r) => (!r.consumed && locallyConsumedUndoIds.has(r.undoId) ? { ...r, consumed: true } : r));
    records.push(record);
    writeUndoRecords(storageDir, records);
    locallyConsumedUndoIds.clear();
  });
}

function parseTsMs(isoOrMs: string | number | null | undefined): number {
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
export function computeTurnWindow(scopedTurns: TranscriptTurn[], turnIdx: number): TurnTimeWindow {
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

export interface FindCheckpointOptions {
  conversationId: string;
  canonAbs: string;
  firstCallId?: string;
  callIds?: Set<string> | null;
  firstOpEndMs?: number;
  window?: TurnTimeWindow | null;
}

/**
 * Computes an upper timestamp bound for the first op when multiple ops touch the same file
 * across distinct steps in one turn (used to exclude later-step checkpoints when firstCallId is empty).
 */
export function computeFirstOpEndMs(fileOps: TranscriptOp[]): number {
  if (!fileOps || fileOps.length < 2) return 0;
  const firstMs = parseTsMs(fileOps[0]?.createdAt);
  if (!firstMs) return 0;
  for (let i = 1; i < fileOps.length; i++) {
    const ms = parseTsMs(fileOps[i]?.createdAt);
    if (ms > firstMs) return ms;
  }
  return 0;
}

function selectConfirmedTurnOps(fileOps: TranscriptOp[]): {
  confirmedOps: TranscriptOp[];
  hasPriorUnconfirmed: boolean;
} {
  const confirmedOps = fileOps.filter((o) => o.resolved);
  return {
    confirmedOps,
    hasPriorUnconfirmed: confirmedOps.length > 0 && confirmedOps[0] !== fileOps[0],
  };
}

export function findEarliestCheckpointForTurn(
  entries: RewindCheckpointEntry[],
  { conversationId, canonAbs, firstCallId = '', callIds = null, firstOpEndMs = 0, window }: FindCheckpointOptions,
): RewindCheckpointEntry | null {
  // Priority 1: Exact first-op toolCallId match.
  // When `firstCallId` is known, never fall back to a later callId in the same turn,
  // because a later checkpoint only reflects an intermediate post-edit state.
  if (firstCallId) {
    const exactFirst = entries.find(
      (e) => (!conversationId || e.conversationId === conversationId)
        && e.toolCallId === firstCallId
        && e.canonAbs === canonAbs,
    );
    if (exactFirst) return exactFirst;
  }

  // Priority 2: Non-overlapping timestamp window (for legacy entries without toolCallId;
  // never accept an entry whose toolCallId or step timestamp proves it belongs to a later call)
  if (!window || !window.hasTimestamps) return null;

  let earliest: RewindCheckpointEntry | null = null;
  for (const e of entries) {
    if (conversationId && e.conversationId !== conversationId) continue;
    if (firstCallId && e.toolCallId && e.toolCallId !== firstCallId) continue;
    if (!firstCallId && e.toolCallId && callIds?.has(e.toolCallId)) continue;
    const ts = Number(e.ts) || 0;
    if (ts < window.startMs) continue;
    if (Number.isFinite(window.endMs) && ts >= window.endMs) continue;
    if (firstOpEndMs > 0 && ts >= firstOpEndMs) continue;
    if (e.canonAbs !== canonAbs) continue;
    if (!earliest || ts < (earliest.ts || 0)) earliest = e;
  }
  return earliest;
}

export function getRewindInfo(
  conversationId: string,
  workspaceRoot: string,
  { fallbackCwd = '' }: { fallbackCwd?: string } = {},
): RewindInfo {
  const rootCanon = workspaceRoot ? canonicalizePath(workspaceRoot) : '';
  const { entries, updatedAt } = loadRewindIndex();
  const parsed = conversationId
    ? parseConversationTurns(conversationId, { fallbackCwd: fallbackCwd || rootCanon })
    : { found: false, etag: 'none', turns: [] as TranscriptTurn[] };
  const records = loadUndoRecords();

  const cutoff = Date.now() - 15 * 60 * 1000;
  let lastUndo: UndoSummary | null = null;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (!r || r.consumed || locallyConsumedUndoIds.has(r.undoId)) continue;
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
  const entriesByAbs = new Map<string, RewindCheckpointEntry[]>();
  for (const e of entries) {
    if (conversationId && e.conversationId !== conversationId) continue;
    let bucket = entriesByAbs.get(e.canonAbs);
    if (!bucket) {
      bucket = [];
      entriesByAbs.set(e.canonAbs, bucket);
    }
    bucket.push(e);
  }

  // Reverse pass computes later-turn overlap in O(T * F) instead of O(T^2 * F)
  const turnSnapshots: Record<number, TurnSnapshotSummary> = {};
  const seenInLaterTurns = new Set<string>();
  for (let i = scopedTurns.length - 1; i >= 0; i--) {
    const t = scopedTurns[i];
    const win = computeTurnWindow(scopedTurns, i);
    const opsByAbs = new Map<string, TranscriptOp[]>();
    for (const op of t.ops) {
      let bucket = opsByAbs.get(op.absPath);
      if (!bucket) {
        bucket = [];
        opsByAbs.set(op.absPath, bucket);
      }
      bucket.push(op);
    }

    let laterOverlapCount = 0;
    let snapFiles = 0;
    for (const [absPath, fileOps] of opsByAbs.entries()) {
      if (seenInLaterTurns.has(absPath)) laterOverlapCount++;
      const { confirmedOps, hasPriorUnconfirmed } = selectConfirmedTurnOps(fileOps);
      if (confirmedOps.length === 0) continue;
      const callIds = new Set(confirmedOps.map((o) => o.callId).filter(Boolean));
      const ckpt = findEarliestCheckpointForTurn(entriesByAbs.get(absPath) || [], {
        conversationId,
        canonAbs: absPath,
        firstCallId: confirmedOps[0]?.callId || '',
        callIds,
        firstOpEndMs: computeFirstOpEndMs(confirmedOps),
        window: hasPriorUnconfirmed ? null : win,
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

  const result: RewindInfo = {
    etag: `${updatedAt}:${Object.keys(turnSnapshots).length}:${lastUndo?.undoId || ''}`,
    turnSnapshots,
    lastUndo,
  };
  rewindInfoCache.set(memoKey, result);
  if (rewindInfoCache.size > 16) {
    const oldest = rewindInfoCache.keys().next().value;
    if (oldest !== undefined) rewindInfoCache.delete(oldest);
  }
  return result;
}

type CaptureUndoResult =
  | { ok: true; backups: UndoBackupFileEntry[] }
  | { ok: false; error: string };

function captureUndoSnapshotForFiles(
  storageDir: string,
  rootCanon: string,
  fileTargets: Array<{ relPath?: string; absPath: string }>,
): CaptureUndoResult {
  const backups: UndoBackupFileEntry[] = [];
  for (const target of fileTargets) {
    const checked = validateSafeRewindTarget(rootCanon, target.relPath || target.absPath);
    if (!checked.ok) return { ok: false, error: checked.error };

    let existed = false;
    let blobHash: string | null = null;
    let mode = 0o644;
    if (checked.exists && checked.stat) {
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

type ReversePatchResult =
  | { ok: false; reason: string }
  | { ok: true; action: 'noop' | 'delete' }
  | { ok: true; action: 'write'; buffer: Buffer };

function applyReversePatchOps(absPath: string, ops: TranscriptOp[]): ReversePatchResult {
  const firstOp = ops[0];
  const existsNow = existsSync(absPath);

  if (ops.some((op) => ('targetTruncated' in op && (op.targetTruncated || op.replacementTruncated)) || ('contentTruncated' in op && op.contentTruncated))) {
    return { ok: false, reason: '修改文本超过 128 KB 已被截断且无精确快照，为防丢失代码已跳过' };
  }

  // Enforce size, binary, and lossless UTF-8 guard BEFORE reading/decoding file
  let rawBuf: Buffer | null = null;
  let currentText = '';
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
    currentText = rawBuf.toString('utf-8');
    if (!Buffer.from(currentText, 'utf-8').equals(rawBuf)) {
      return { ok: false, reason: '非 UTF-8 编码文件且无精确快照，为防破坏原有字节已跳过反向补丁还原' };
    }
  }

  if (ops.length === 1 && (firstOp.tool === 'write_file' || firstOp.tool === 'apply_edits_create') && !firstOp.overwrite && !firstOp.append) {
    if (!firstOp.resolved) {
      return { ok: false, reason: '写入操作尚未确认成功，为防误删已跳过' };
    }
    if (!existsNow || !rawBuf) return { ok: true, action: 'noop' };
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

  let text = currentText;
  const useCrlf = text.includes('\r\n');

  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i];
    if (!op.resolved) {
      return { ok: false, reason: '编辑操作尚未确认成功落盘且无 PreToolUse 快照，为防误改已跳过' };
    }
    if (op.tool !== 'edit_file' && op.tool !== 'apply_edits_hunk') {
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

export async function resolveGitTopLevel(rootCanon: string): Promise<string> {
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

type GitPathStatusResult =
  | { ok: true; found: boolean; xy: string; xyList: string[]; path: string; origPath: string }
  | { ok: false; error: string };

/**
 * Inspects exact Git porcelain status for `relPath` (collecting all entries for the path,
 * including staged delete `D ` paired with untracked `??`, staged new `A`, and rename `R`).
 */
async function inspectGitPathStatus(rootCanon: string, relPath: string): Promise<GitPathStatusResult> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'],
      { cwd: rootCanon, maxBuffer: 4 * 1024 * 1024, timeout: 4000 },
    );
    const tokens = stdout.split('\0');
    const xyList: string[] = [];
    let primaryXy = '';
    let primaryOrigPath = '';
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok || tok.length < 4) continue;
      const xy = tok.slice(0, 2);
      const pathA = tok.slice(3).replace(/\\/g, '/');
      if (xy[0] === 'R' || xy[0] === 'C') {
        const origPath = (tokens[i + 1] || '').replace(/\\/g, '/');
        i++;
        if (pathA === relPath) {
          xyList.push(xy);
          if (!primaryXy) {
            primaryXy = xy;
            primaryOrigPath = origPath;
          }
        }
      } else if (pathA === relPath) {
        xyList.push(xy);
        if (!primaryXy) {
          primaryXy = xy;
        }
      }
    }
    return {
      ok: true,
      found: xyList.length > 0,
      xy: primaryXy,
      xyList,
      path: relPath,
      origPath: primaryOrigPath,
    };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : 'git status 查询失败' };
  }
}

type ReadGitHeadResult =
  | { status: 'found'; buffer: Buffer; mode: number }
  | { status: 'missing'; buffer: null }
  | { status: 'error'; error: string };

async function readGitHeadFileStrict(rootCanon: string, relPath: string): Promise<ReadGitHeadResult> {
  // Inspect exact tree entry mode/type/oid in HEAD via `ls-tree -z` so:
  // 1) errors (timeout/maxBuffer) are NEVER mistaken for "untracked",
  // 2) non-regular Git entries (120000 symlink, 160000 gitlink, 040000 tree) are NEVER materialized as regular files.
  let blobOid = '';
  let fileMode = 0o644;
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--literal-pathspecs', 'ls-tree', '-z', 'HEAD', '--', relPath],
      { cwd: rootCanon, encoding: 'utf-8', maxBuffer: 256 * 1024, timeout: 3000 },
    );
    const records = stdout.split('\0').filter(Boolean);
    if (records.length === 0) {
      return { status: 'missing', buffer: null };
    }
    let matchedEntry: { mode: string; type: string; oid: string } | null = null;
    for (const rec of records) {
      const m = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t([\s\S]*)$/.exec(rec);
      if (m && m[4] === relPath) {
        matchedEntry = { mode: m[1], type: m[2], oid: m[3] };
        break;
      }
    }
    if (!matchedEntry) {
      return { status: 'missing', buffer: null };
    }
    if (matchedEntry.mode === '120000') {
      return { status: 'error', error: 'Git HEAD 中该路径为符号链接（symlink），出于安全限制拒绝自动回滚' };
    }
    if (matchedEntry.mode === '160000') {
      return { status: 'error', error: 'Git HEAD 中该路径为子模块（gitlink），拒绝自动回滚' };
    }
    if (matchedEntry.type !== 'blob' || (matchedEntry.mode !== '100644' && matchedEntry.mode !== '100755')) {
      return {
        status: 'error',
        error: `Git HEAD 中该路径不是普通文件（mode=${matchedEntry.mode}, type=${matchedEntry.type}），拒绝自动回滚`,
      };
    }
    blobOid = matchedEntry.oid;
    fileMode = matchedEntry.mode === '100755' ? 0o755 : 0o644;
  } catch (err: unknown) {
    const e = err as { stderr?: string; message?: string; killed?: boolean; code?: string | number };
    const stderr = String(e?.stderr || e?.message || '');
    if (e?.killed || e?.code === 'ETIMEDOUT') {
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
      ['--literal-pathspecs', 'cat-file', 'blob', blobOid],
      { cwd: rootCanon, encoding: 'buffer', maxBuffer: MAX_BACKUP_BYTES + 1, timeout: 5000 },
    );
    if (stdout.length > MAX_BACKUP_BYTES) {
      return { status: 'error', error: 'Git HEAD 版本超过 4 MB 安全上限，拒绝自动覆盖' };
    }
    return { status: 'found', buffer: stdout, mode: fileMode };
  } catch (err: unknown) {
    const e = err as { code?: string | number; message?: string };
    const msg = String(e?.message || '');
    if (e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || e?.code === 'ERR_CHILD_PROCESS_STDOUT_MAXBUFFER' || /maxBuffer/i.test(msg)) {
      return { status: 'error', error: 'Git HEAD 版本超过 4 MB 安全上限，拒绝自动覆盖' };
    }
    return { status: 'error', error: `读取 Git HEAD 内容失败: ${msg || '未知错误'}` };
  }
}

const UNMERGED_GIT_XY = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function computeRestoredGitMode(gitMode: number, existingBackup?: UndoBackupFileEntry): number {
  if (!existingBackup || !existingBackup.existed) return gitMode;
  const base = existingBackup.mode & 0o777;
  if ((gitMode & 0o111) !== 0) {
    const execBits = (base & 0o444) >> 2;
    return base | (execBits || 0o100);
  }
  return base & ~0o111;
}

type ReadGitIndexResult =
  | { ok: true; state: GitIndexState | null; unmerged?: boolean }
  | { ok: false; error: string };

async function readGitIndexEntry(rootCanon: string, relPath: string): Promise<ReadGitIndexResult> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--no-optional-locks', '--literal-pathspecs', 'ls-files', '--stage', '-z', '--', relPath],
      { cwd: rootCanon, encoding: 'utf-8', maxBuffer: 256 * 1024, timeout: 3000 },
    );
    const records = stdout.split('\0').filter(Boolean);
    const matched: Array<{ mode: string; oid: string; stage: string }> = [];
    for (const rec of records) {
      const m = /^(\d{6}) ([0-9a-f]{40,64}) (\d+)\t([\s\S]*)$/.exec(rec);
      if (m && m[4] === relPath) {
        matched.push({ mode: m[1], oid: m[2], stage: m[3] });
      }
    }
    if (matched.length === 0) {
      return { ok: true, state: { existed: false } };
    }
    if (matched.length > 1 || matched[0].stage !== '0') {
      // Unmerged conflict stages: signal conflict so caller rejects instead of wiping stages
      return { ok: true, state: null, unmerged: true };
    }
    return { ok: true, state: { existed: true, mode: matched[0].mode, oid: matched[0].oid } };
  } catch (err: unknown) {
    const e = err as { stderr?: string; message?: string };
    return { ok: false, error: `读取 Git 暂存区状态失败: ${String(e?.stderr || e?.message || '未知错误').trim().slice(0, 140)}` };
  }
}

function gitIndexStateEquals(a: GitIndexState, b: GitIndexState): boolean {
  if (a.existed !== b.existed) return false;
  if (!a.existed) return true;
  return a.mode === b.mode && a.oid === b.oid && Boolean(a.intentToAdd) === Boolean(b.intentToAdd);
}

async function restoreGitIndexEntry(
  rootCanon: string,
  relPath: string,
  target: GitIndexState,
): Promise<{ ok: boolean; error?: string }> {
  try {
    if (!target.existed) {
      await execFileAsync(
        'git',
        ['--literal-pathspecs', 'rm', '--cached', '--ignore-unmatch', '-q', '--', relPath],
        { cwd: rootCanon, timeout: 3000 },
      );
      return { ok: true };
    }
    if (target.intentToAdd) {
      await execFileAsync(
        'git',
        ['--literal-pathspecs', 'add', '-N', '-f', '--', relPath],
        { cwd: rootCanon, timeout: 3000 },
      );
      return { ok: true };
    }
    if (!target.mode || !target.oid) {
      return { ok: false, error: '暂存区快照缺少模式或对象哈希' };
    }
    await execFileAsync(
      'git',
      ['--literal-pathspecs', 'update-index', '--add', '--cacheinfo', target.mode, target.oid, relPath],
      { cwd: rootCanon, timeout: 3000 },
    );
    return { ok: true };
  } catch (err: unknown) {
    const e = err as { stderr?: string; message?: string };
    return { ok: false, error: `恢复 Git 暂存区失败: ${String(e?.stderr || e?.message || '未知错误').trim().slice(0, 140)}` };
  }
}

function restoreBackupToDisk(backup: UndoBackupFileEntry): void {
  if (!backup.existed) {
    if (existsSync(backup.absPath)) {
      rmSync(backup.absPath, { force: true });
    }
    return;
  }
  const buf = readBlobVerified(backup.blobHash);
  if (!buf) {
    throw new Error(`备份数据块缺失或损坏 (${backup.relPath})`);
  }
  atomicWriteBuffer(backup.absPath, buf, backup.mode || 0o644);
}

async function unstageGitPath(rootCanon: string, relPath: string): Promise<{ ok: boolean; error?: string }> {
  try {
    await execFileAsync(
      'git',
      ['--literal-pathspecs', 'reset', '-q', 'HEAD', '--', relPath],
      { cwd: rootCanon, timeout: 3000 },
    );
    return { ok: true };
  } catch (err: unknown) {
    const e = err as { stderr?: string; message?: string };
    const stderr = String(e?.stderr || e?.message || '').trim();
    // Check unborn HEAD in a locale-independent way before falling back to `git rm --cached`
    let headExists = true;
    try {
      await execFileAsync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: rootCanon, timeout: 2000 });
    } catch {
      headExists = false;
    }
    if (!headExists) {
      try {
        await execFileAsync(
          'git',
          ['--literal-pathspecs', 'rm', '--cached', '--ignore-unmatch', '-q', '--', relPath],
          { cwd: rootCanon, timeout: 3000 },
        );
        return { ok: true };
      } catch (rmErr: unknown) {
        const rmE = rmErr as { stderr?: string; message?: string };
        return { ok: false, error: `取消暂存失败: ${String(rmE?.stderr || rmE?.message || '未知错误').trim().slice(0, 140)}` };
      }
    }
    return { ok: false, error: `取消暂存失败: ${(stderr || '未知错误').slice(0, 140)}` };
  }
}

export interface RewindChangesOptions {
  workspace: string;
  scope?: string;
  conversationId?: string;
  turnNumber?: number | null;
  relPath?: string;
  fallbackCwd?: string;
}

type RewindPlan =
  | {
      absPath: string;
      relPath: string;
      action: 'write';
      buffer: Buffer;
      mode?: number;
      source: string;
      gitRoot?: string;
      gitRel?: string;
      unstageAfter?: boolean;
    }
  | {
      absPath: string;
      relPath: string;
      action: 'delete';
      source: string;
      gitRoot?: string;
      gitRel?: string;
      unstageAfter?: boolean;
      preIntentToAdd?: boolean;
    };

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
}: RewindChangesOptions): Promise<RewindResult> {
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

  return withWorkspaceLock(rootCanon, async (): Promise<RewindResult> => {
    const storageDir = getPrimaryStorageDir();
    const plans: RewindPlan[] = [];
    const skipped: RewindSkippedFile[] = [];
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

      const opsByAbs = new Map<string, TranscriptOp[]>();
      for (const op of chosenTurn.ops) {
        let list = opsByAbs.get(op.absPath);
        if (!list) {
          list = [];
          opsByAbs.set(op.absPath, list);
        }
        list.push(op);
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
        const { confirmedOps, hasPriorUnconfirmed } = selectConfirmedTurnOps(fileOps);
        if (confirmedOps.length === 0) {
          skipped.push({ path: checked.relPath, reason: '本轮工具调用尚未确认落盘，为防误删或误改已跳过' });
          continue;
        }
        const callIds = new Set(confirmedOps.map((o) => o.callId).filter(Boolean));
        const ckpt = findEarliestCheckpointForTurn(convEntries, {
          conversationId,
          canonAbs: checked.absPath,
          firstCallId: confirmedOps[0]?.callId || '',
          callIds,
          firstOpEndMs: computeFirstOpEndMs(confirmedOps),
          window: hasPriorUnconfirmed ? null : win,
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
              ...(typeof ckpt.mode === 'number' && Number.isFinite(ckpt.mode) ? { mode: ckpt.mode & 0o777 } : {}),
              source: 'snapshot',
            });
          }
        } else {
          if (confirmedOps.some((o) => o.cwdGuessed)) {
            skipped.push({ path: checked.relPath, reason: '缺少会话原始工作区记录且无 PreToolUse 精确快照，为防误改其他工作树已跳过' });
            continue;
          }
          const rev = applyReversePatchOps(checked.absPath, confirmedOps);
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
      if (!statusRes.found) {
        return {
          ok: false,
          error: '该文件当前没有未提交的 Git 变更，无需按 Git HEAD 撤回（如需撤回历史改动，请切到「本轮改动」按轮次回滚）',
        };
      }
      if (statusRes.xyList.some((xy) => UNMERGED_GIT_XY.has(xy))) {
        return {
          ok: false,
          error: '该文件处于 Git 合并冲突状态，请先使用 Git 解决冲突（如 git checkout --ours/--theirs），已拒绝自动撤回',
        };
      }
      const hasUntrackedOrIntentAdd = statusRes.xyList.some((xy) => xy === '??' || xy === ' A');
      const hasStagedDeleteWithLocalFile = checked.exists && statusRes.xyList.some((xy) => xy[0] === 'D');
      if (statusRes.xyList.length > 1 || hasStagedDeleteWithLocalFile) {
        return {
          ok: false,
          error: hasStagedDeleteWithLocalFile
            ? `路径 ${checked.relPath} 已暂存删除但磁盘上仍存在本地副本（如 git rm --cached 或已加入 .gitignore），为防覆盖本地文件已拒绝自动恢复，请手动处理`
            : `路径 ${checked.relPath} 同时存在未跟踪新文件与暂存区变更（如暂存删除后保留本地副本），为防覆盖或破坏暂存区已拒绝自动撤回，请分别处理`,
        };
      }

      // Handle renamed file (`R` in index): restore original path from HEAD + delete new path + unstage both!
      if (statusRes.found && statusRes.xy[0] === 'R' && statusRes.origPath) {
        if (statusRes.origPath.toLowerCase() === gitRel.toLowerCase() && statusRes.origPath !== gitRel) {
          return {
            ok: false,
            error: `该文件为仅修改大小写的重命名（${statusRes.origPath} → ${gitRel}），为避免大小写不敏感文件系统误删已拒绝自动撤回，请使用 git mv 恢复`,
          };
        }
        const origAbsCandidate = join(gitRoot, statusRes.origPath);
        const origChecked = validateSafeRewindTarget(gitRoot, origAbsCandidate);
        if (!origChecked.ok) return { ok: false, error: origChecked.error };
        if (origChecked.exists) {
          return {
            ok: false,
            error: `原路径 ${origChecked.relPath} 已被其他文件占用，为防覆盖已拒绝自动撤销重命名，请先分别处理`,
          };
        }
        const origHead = await readGitHeadFileStrict(gitRoot, origChecked.relPath);
        if (origHead.status !== 'found') {
          return {
            ok: false,
            error: origHead.status === 'error'
              ? origHead.error
              : `无法从 HEAD 读取重命名前的原文件: ${origChecked.relPath}`,
          };
        }
        label = `撤销重命名 ${basename(origChecked.relPath)} → ${basename(checked.relPath)}`;
        plans.push({
          absPath: origChecked.absPath,
          relPath: relative(rootCanon, origChecked.absPath).replace(/\\/g, '/'),
          gitRoot,
          gitRel: origChecked.relPath,
          action: 'write',
          buffer: origHead.buffer,
          mode: origHead.mode,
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
        if (hasUntrackedOrIntentAdd && headObj.status === 'found') {
          return {
            ok: false,
            error: `路径 ${checked.relPath} 同时存在未跟踪新文件与 Git HEAD 历史记录（可能涉及重命名或暂存删除），为防覆盖或破坏暂存区已拒绝自动撤回，请分别处理`,
          };
        }
        if (headObj.status === 'found') {
          label = `恢复 ${basename(checked.relPath)} 至 HEAD`;
          plans.push({
            absPath: checked.absPath,
            relPath: checked.relPath,
            gitRoot,
            gitRel,
            action: 'write',
            buffer: headObj.buffer,
            mode: headObj.mode,
            source: 'git-head',
            unstageAfter: true,
          });
        } else if (statusRes.found && ((statusRes.xy === '??' && checked.exists) || statusRes.xy[0] === 'A' || statusRes.xy === ' A')) {
          label = checked.exists
            ? `移除新建文件 ${basename(checked.relPath)}`
            : `取消暂存新建文件 ${basename(checked.relPath)}`;
          plans.push({
            absPath: checked.absPath,
            relPath: checked.relPath,
            gitRoot,
            gitRel,
            action: 'delete',
            source: 'git-untracked',
            unstageAfter: statusRes.xy[0] === 'A' || statusRes.xy === ' A',
            preIntentToAdd: statusRes.xy === ' A',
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

    // 1b. Capture pre-rewind Git index state for any path whose index will be reset
    const preIndexByAbs = new Map<string, { gitRoot: string; gitRel: string; state: GitIndexState }>();
    for (const plan of plans) {
      if (!plan.unstageAfter) continue;
      const gRoot = plan.gitRoot || rootCanon;
      const gRel = plan.gitRel || plan.relPath;
      const idxRes = await readGitIndexEntry(gRoot, gRel);
      if (!idxRes.ok) {
        return { ok: false, error: idxRes.error };
      }
      if (idxRes.unmerged) {
        return {
          ok: false,
          error: '该文件在 Git 暂存区包含未合并冲突阶段，已拒绝自动撤回以防破坏冲突状态',
        };
      }
      if (idxRes.state) {
        const state: GitIndexState = plan.action === 'delete' && plan.preIntentToAdd && idxRes.state.existed
          ? { ...idxRes.state, intentToAdd: true }
          : idxRes.state;
        preIndexByAbs.set(plan.absPath, { gitRoot: gRoot, gitRel: gRel, state });
      }
    }

    // 2. Apply planned mutations safely and record post-rewind content hashes (prevents Undo overwriting later edits!)
    const restoredFiles: RewindFileAction[] = [];
    const deletedFiles: RewindFileAction[] = [];
    const backupByAbs = new Map(backupRes.backups.map((b) => [b.absPath, b]));
    const backupModeByAbs = new Map(backupRes.backups.map((b) => [b.absPath, b.mode || 0o644]));
    const postStateByAbs = new Map<
      string,
      {
        postExisted: boolean;
        postHash: string | null;
        postMode?: number;
        gitRoot?: string;
        gitRel?: string;
        preIndex?: GitIndexState;
        postIndex?: GitIndexState;
      }
    >();

    for (const plan of plans) {
      try {
        if (plan.action === 'write') {
          const writeMode = plan.source === 'git-head' && typeof plan.mode === 'number'
            ? computeRestoredGitMode(plan.mode, backupByAbs.get(plan.absPath))
            : (plan.mode ?? backupModeByAbs.get(plan.absPath) ?? 0o644);
          atomicWriteBuffer(plan.absPath, plan.buffer, writeMode);
          let indexMeta: { gitRoot: string; gitRel: string; preIndex: GitIndexState; postIndex: GitIndexState } | null = null;
          if (plan.unstageAfter) {
            const gRoot = plan.gitRoot || rootCanon;
            const gRel = plan.gitRel || plan.relPath;
            const unstageRes = await unstageGitPath(gRoot, gRel);
            if (!unstageRes.ok) {
              const origBackup = backupByAbs.get(plan.absPath);
              if (origBackup) {
                try {
                  restoreBackupToDisk(origBackup);
                  skipped.push({ path: plan.relPath, reason: unstageRes.error || '取消暂存失败' });
                  continue;
                } catch (rbErr) {
                  // Disk could not be reverted after unstage failed: keep Undo tracking for the mutated disk file
                  const rbMsg = rbErr instanceof Error ? rbErr.message : '恢复失败';
                  skipped.push({ path: plan.relPath, reason: `${unstageRes.error || '取消暂存失败'}（工作文件回退失败: ${rbMsg}）` });
                }
              } else {
                skipped.push({ path: plan.relPath, reason: unstageRes.error || '取消暂存失败' });
                continue;
              }
            } else {
              const pre = preIndexByAbs.get(plan.absPath);
              if (pre) {
                const postIdxRes = await readGitIndexEntry(gRoot, gRel);
                if (postIdxRes.ok && postIdxRes.state && !gitIndexStateEquals(pre.state, postIdxRes.state)) {
                  indexMeta = { gitRoot: pre.gitRoot, gitRel: pre.gitRel, preIndex: pre.state, postIndex: postIdxRes.state };
                }
              }
            }
          }
          let postMode: number | undefined;
          if (process.platform !== 'win32') {
            try {
              postMode = lstatSync(plan.absPath).mode & 0o777;
            } catch {
              postMode = writeMode & 0o777;
            }
          }
          restoredFiles.push({ path: plan.relPath, source: plan.source });
          postStateByAbs.set(plan.absPath, {
            postExisted: true,
            postHash: createHash('sha256').update(plan.buffer).digest('hex'),
            ...(typeof postMode === 'number' ? { postMode } : {}),
            ...(indexMeta || {}),
          });
        } else if (plan.action === 'delete') {
          let indexMeta: { gitRoot: string; gitRel: string; preIndex: GitIndexState; postIndex: GitIndexState } | null = null;
          let unstagedPre: { gitRoot: string; gitRel: string; state: GitIndexState } | null = null;
          if (plan.unstageAfter) {
            const gRoot = plan.gitRoot || rootCanon;
            const gRel = plan.gitRel || plan.relPath;
            const unstageRes = await unstageGitPath(gRoot, gRel);
            if (!unstageRes.ok) {
              skipped.push({ path: plan.relPath, reason: unstageRes.error || '取消暂存失败' });
              continue;
            }
            const pre = preIndexByAbs.get(plan.absPath);
            if (pre) {
              unstagedPre = pre;
              const postIdxRes = await readGitIndexEntry(gRoot, gRel);
              if (postIdxRes.ok && postIdxRes.state && !gitIndexStateEquals(pre.state, postIdxRes.state)) {
                indexMeta = { gitRoot: pre.gitRoot, gitRel: pre.gitRel, preIndex: pre.state, postIndex: postIdxRes.state };
              }
            }
          }
          try {
            if (existsSync(plan.absPath)) {
              rmSync(plan.absPath, { force: true });
            }
          } catch (rmErr) {
            if (unstagedPre) {
              await restoreGitIndexEntry(unstagedPre.gitRoot, unstagedPre.gitRel, unstagedPre.state);
            }
            throw rmErr;
          }
          deletedFiles.push({ path: plan.relPath, source: plan.source });
          postStateByAbs.set(plan.absPath, {
            postExisted: false,
            postHash: null,
            ...(indexMeta || {}),
          });
        }
      } catch (err) {
        skipped.push({ path: plan.relPath, reason: err instanceof Error ? err.message : '写入失败' });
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

    // Persist Undo record ONLY for files that were actually mutated, with post-rewind hashes & index states.
    // If Undo persistence fails (e.g. ENOSPC), best-effort restore freshly mutated files so the user isn't stranded.
    const undoId = `undo_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    try {
      await saveUndoRecord({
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
    } catch (err) {
      const rollbackErrors: string[] = [];
      for (const [absPath, post] of postStateByAbs.entries()) {
        const b = backupByAbs.get(absPath);
        if (b) {
          try {
            restoreBackupToDisk(b);
          } catch (rbErr) {
            rollbackErrors.push(`${b.relPath}: ${rbErr instanceof Error ? rbErr.message : '恢复失败'}`);
          }
        }
        if (post.gitRoot && post.gitRel && post.preIndex) {
          const idxRb = await restoreGitIndexEntry(post.gitRoot, post.gitRel, post.preIndex);
          if (!idxRb.ok) {
            rollbackErrors.push(`${post.gitRel}: ${idxRb.error || '索引恢复失败'}`);
          }
        }
      }
      const reason = err instanceof Error ? err.message : '保存撤销记录失败';
      return {
        ok: false,
        error: rollbackErrors.length
          ? `保存撤销记录失败（${reason}），且部分现场恢复失败: ${rollbackErrors[0]}`
          : `保存撤销记录失败（${reason}），已自动恢复工作区文件`,
      };
    }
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

export interface UndoRewindOptions {
  workspace: string;
  undoId: string;
}

type VerifiedUndoOp =
  | {
      absPath: string;
      relPath: string;
      existed: false;
      origEntry: UndoBackupFileEntry;
    }
  | {
      absPath: string;
      relPath: string;
      existed: true;
      buf: Buffer;
      mode: number;
      origEntry: UndoBackupFileEntry;
    };

/**
 * 1-click Undo of a previous rewind operation.
 * Pre-validates ALL paths and pre-loads/SHA-256 verifies ALL blobs BEFORE mutating any file on disk!
 */
export async function undoRewind({ workspace, undoId }: UndoRewindOptions): Promise<UndoRewindResult> {
  if (!workspace || !undoId) {
    return { ok: false, error: '缺少 workspace 或 undoId 参数' };
  }
  const rootCanon = canonicalizePath(workspace);

  return withWorkspaceLock(rootCanon, async (): Promise<UndoRewindResult> => {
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
    if (rec.consumed || locallyConsumedUndoIds.has(undoId)) {
      return { ok: false, error: '该回滚记录已撤销过' };
    }

    // Phase 1: Pre-validate EVERY path, verify no intervening edits occurred after Rewind, and verify ALL blobs!
    const verifiedOps: VerifiedUndoOp[] = [];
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
          if (checked.stat && checked.stat.size > MAX_BACKUP_BYTES) {
            return {
              ok: false,
              error: `撤销已中止：${checked.relPath} 在回滚后体积过大，为防覆盖已取消撤销`,
            };
          }
          const curHash = createHash('sha256').update(readFileSync(checked.absPath)).digest('hex');
          if (curHash !== f.postHash) {
            return {
              ok: false,
              error: `撤销已中止：${checked.relPath} 在回滚后有新的编辑内容，为防覆盖已取消撤销`,
            };
          }
          if (process.platform !== 'win32' && typeof f.postMode === 'number' && checked.stat) {
            if ((checked.stat.mode & 0o777) !== (f.postMode & 0o777)) {
              return {
                ok: false,
                error: `撤销已中止：${checked.relPath} 在回滚后权限发生变动，为防覆盖已取消撤销`,
              };
            }
          }
        }
      }
      if (f.gitRoot && f.gitRel && f.preIndex && f.postIndex) {
        const curIdx = await readGitIndexEntry(f.gitRoot, f.gitRel);
        if (!curIdx.ok) {
          return { ok: false, error: `撤销中止：${curIdx.error}` };
        }
        if (!curIdx.state || !gitIndexStateEquals(curIdx.state, f.postIndex)) {
          return {
            ok: false,
            error: `撤销已中止：${checked.relPath} 的 Git 暂存区在回滚后发生变动，为防覆盖新暂存内容已取消撤销`,
          };
        }
      }
      if (!f.existed) {
        verifiedOps.push({ absPath: checked.absPath, relPath: checked.relPath, existed: false, origEntry: f });
      } else {
        const buf = readBlobVerified(f.blobHash);
        if (!buf) {
          return { ok: false, error: `撤销中止：备份数据块缺失或损坏 (${checked.relPath})，未改动任何文件` };
        }
        verifiedOps.push({ absPath: checked.absPath, relPath: checked.relPath, existed: true, buf, mode: f.mode || 0o644, origEntry: f });
      }
    }

    // Phase 2: Apply verified mutations (retaining any failed entries for safe retry instead of discarding them)
    const restoredFiles: string[] = [];
    const deletedFiles: string[] = [];
    const failedFiles: RewindSkippedFile[] = [];
    const remainingEntries: UndoBackupFileEntry[] = [];
    for (const op of verifiedOps) {
      let indexRestored = false;
      const deferIntentToAddIndex = Boolean(op.existed && op.origEntry.preIndex?.intentToAdd);
      try {
        if (!deferIntentToAddIndex && op.origEntry.gitRoot && op.origEntry.gitRel && op.origEntry.preIndex) {
          const idxRes = await restoreGitIndexEntry(op.origEntry.gitRoot, op.origEntry.gitRel, op.origEntry.preIndex);
          if (!idxRes.ok) {
            throw new Error(idxRes.error || '恢复 Git 暂存区失败');
          }
          indexRestored = true;
        }
        let didDelete = false;
        let didRestore = false;
        if (!op.existed) {
          if (existsSync(op.absPath)) {
            rmSync(op.absPath, { force: true });
            didDelete = true;
          }
        } else {
          atomicWriteBuffer(op.absPath, op.buf, op.mode);
          didRestore = true;
        }
        if (deferIntentToAddIndex && op.origEntry.gitRoot && op.origEntry.gitRel && op.origEntry.preIndex) {
          const idxRes = await restoreGitIndexEntry(op.origEntry.gitRoot, op.origEntry.gitRel, op.origEntry.preIndex);
          if (!idxRes.ok) {
            if (op.origEntry.postExisted === false && existsSync(op.absPath)) {
              try { rmSync(op.absPath, { force: true }); } catch { /* ignore */ }
            }
            throw new Error(idxRes.error || '恢复 Git 暂存区失败');
          }
          indexRestored = true;
        }
        if (didDelete) deletedFiles.push(op.relPath);
        else if (didRestore) restoredFiles.push(op.relPath);
        else if (op.origEntry.preIndex) restoredFiles.push(op.relPath);
      } catch (err) {
        if (indexRestored && op.origEntry.gitRoot && op.origEntry.gitRel && op.origEntry.postIndex) {
          await restoreGitIndexEntry(op.origEntry.gitRoot, op.origEntry.gitRel, op.origEntry.postIndex);
        }
        failedFiles.push({ path: op.relPath, reason: err instanceof Error ? err.message : '写入失败' });
        remainingEntries.push(op.origEntry);
      }
    }

    if (failedFiles.length > 0 && restoredFiles.length + deletedFiles.length === 0) {
      return { ok: false, error: `撤销写入失败: ${failedFiles[0].reason}` };
    }

    try {
      await withUndoStoreLock(storageDir, () => {
        undoFileCache.delete(join(storageDir, 'rewind-undo.json'));
        const latestRecords = loadUndoRecords().map((r) => (
          r && !r.consumed && locallyConsumedUndoIds.has(r.undoId) ? { ...r, consumed: true } : r
        ));
        const latestIdx = latestRecords.findIndex((r) => r && r.undoId === undoId);
        if (latestIdx >= 0) {
          if (remainingEntries.length > 0) {
            latestRecords[latestIdx] = { ...latestRecords[latestIdx], consumed: false, files: remainingEntries };
          } else {
            latestRecords[latestIdx] = { ...latestRecords[latestIdx], consumed: true };
          }
          writeUndoRecords(storageDir, latestRecords);
          locallyConsumedUndoIds.clear();
        }
      }, { waitMs: 2000 });
    } catch {
      // Lock busy after files were already restored: never write unlocked or fail a completed undo;
      // track in-process consumption so UI hides the Undo button and retries are cleanly rejected.
      if (remainingEntries.length === 0) {
        locallyConsumedUndoIds.add(undoId);
      }
    }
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
