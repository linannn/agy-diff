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
  type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { AgentEditEntry } from '../shared/types.ts';

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024; // 2 MB per pre-edit snapshot
const MAX_CHECKPOINTS = 2000;
const COMPACT_TRIGGER_LINES = 2400;
const MAX_BLOBS_BEFORE_GC = 160;
const GC_INTERVAL_MS = 60 * 60 * 1000; // Periodic hourly budget check even when blob count is small
const DEFAULT_MAX_STORAGE_MB = 64;
const UNDO_TTL_MS = 60 * 60 * 1000;
const BLOB_GC_GRACE_MS = 120 * 1000; // Never delete blobs newer than 2 minutes (concurrent hooks/undo safety)
const DELETED_SESSION_GRACE_MS = 120 * 1000; // Never prune conversations newer than 2 minutes
const STALE_LOCK_MS = 30 * 1000;
const MAX_RECENT_EDITS = 200;
const MAX_CONV_EDITS = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGY_FAST_APPLY_EDITS_TOOL = 'mcp_agy-fast_fast_apply_edits';
const AGY_FAST_SERVER = 'agy-fast_fast';
const realpathNative = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;

interface HookState {
  lastWorkspace: string;
  workspaces: string[];
  conversationWorkspaces: Record<string, string>;
  conversationUpdatedAt: Record<string, number>;
  editsByConversation: Record<string, string[]>;
  recentEdits: AgentEditEntry[];
  updatedAt: number;
}

interface LiveSessionsSnapshot {
  liveIds: Set<string>;
}

interface SnapshotEntry {
  id: string;
  ts: number;
  conversationId: string;
  toolCallId: string;
  stepIdx?: number;
  workspace: string;
  absPath: string;
  tool: string;
  existed: boolean;
  blobHash: string | null;
  size: number;
}

interface UndoRecordLike {
  consumed?: boolean;
  ts?: number;
  conversationId?: string;
  files?: Array<{ blobHash?: string | null }>;
}

interface ApplyEditsTarget {
  rawPath: string;
  absCandidate: string;
  leafAbs: string;
  relKeys: Set<string>;
  isExplicitAbs: boolean;
}

interface ResolvedHookTool {
  kind: 'single' | 'apply_edits';
  toolName: string;
  args: Record<string, unknown>;
}

interface HookPayload {
  hookEventName?: string;
  toolCall?: {
    name?: string;
    id?: string;
    callId?: string;
    args?: Record<string, unknown>;
  };
  workspacePaths?: string[];
  cwd?: string;
  conversationId?: string;
  stepIdx?: number;
  error?: unknown;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

function atomicWriteJson(filePath: string, obj: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmpFile, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmpFile, filePath);
  } catch {
    try { rmSync(tmpFile, { force: true }); } catch { /* ignore */ }
  }
}

function canonicalizePath(targetPath: string): string {
  const abs = resolve(String(targetPath || ''));
  if (existsSync(abs)) {
    try {
      return realpathNative(abs);
    } catch {
      return abs;
    }
  }
  const tail: string[] = [];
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

function isGitInternalRel(relPath: string): boolean {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .some((seg) => seg.toLowerCase() === '.git');
}

function isFilesystemRoot(dirPath: string): boolean {
  const canon = canonicalizePath(dirPath);
  return !canon || dirname(canon) === canon;
}

function isExistingDirectory(dirPath: string): boolean {
  if (!dirPath || typeof dirPath !== 'string' || dirPath.includes('\0')) return false;
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function hasGitMarkerSync(dirPath: string): boolean {
  if (!dirPath) return false;
  try {
    const lst = lstatSync(join(dirPath, '.git'));
    return !lst.isSymbolicLink() && (lst.isDirectory() || lst.isFile());
  } catch {
    return false;
  }
}

function findNearestGitRootSync(fileOrDirPath: string): string {
  if (!fileOrDirPath) return '';
  let cur = canonicalizePath(fileOrDirPath);
  try {
    const st = statSync(cur);
    if (!st.isDirectory()) cur = dirname(cur);
  } catch {
    cur = dirname(cur);
  }
  while (cur && dirname(cur) !== cur) {
    if (hasGitMarkerSync(cur)) return cur;
    cur = dirname(cur);
  }
  return '';
}

function parseMaybeJson(val: unknown): unknown {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isDryRunArgs(args: Record<string, unknown> | undefined): boolean {
  return args?.dryRun === true || args?.dryRun === 'true';
}

function expandHomePath(p: string): string {
  const s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') return homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(homedir(), s.slice(2));
  return s;
}

function canonicalizeLeafPath(targetPath: string): string {
  const abs = resolve(String(targetPath || ''));
  const parentReal = canonicalizePath(dirname(abs));
  const leaf = basename(abs);
  return leaf ? join(parentReal, leaf) : parentReal;
}

function normalizeRelPosix(p: string): string {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '');
}

function discoverSessionAppDataDirs(dataDir: string): string[] {
  const explicit = String(process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  const candidates: string[] = [];
  if (explicit) candidates.push(explicit);
  if (dataDir) {
    const parent1 = dirname(dataDir);
    if (basename(parent1) === 'plugin_data') {
      candidates.push(dirname(parent1));
    }
  }
  const execData = String(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '').trim();
  if (execData) {
    for (let d = execData; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        candidates.push(dirname(d));
        break;
      }
    }
  }

  // Only restrict to explicit/derived host stores when dataDir is NOT the shared fallback cache
  const isSharedFallback = !dataDir || canonicalizePath(dataDir) === canonicalizePath(resolveFallbackDataDir());
  if (explicit && !isSharedFallback) {
    return [...new Set(candidates.filter(Boolean))];
  }

  for (const name of ['antigravity', 'antigravity-cli', 'antigravity-ide']) {
    candidates.push(join(homedir(), '.gemini', name));
  }
  return [...new Set(candidates.filter(Boolean))];
}

function buildLiveSessionsSnapshot(dataDir: string): LiveSessionsSnapshot | null {
  const appDirs = discoverSessionAppDataDirs(dataDir);
  let foundSessionStore = false;
  const liveIds = new Set<string>();

  for (const appDir of appDirs) {
    const convDir = join(appDir, 'conversations');
    if (isExistingDirectory(convDir)) {
      let entries: string[];
      try {
        entries = readdirSync(convDir);
      } catch {
        // Fail closed: never infer deletion from a partially unreadable session store
        return null;
      }
      foundSessionStore = true;
      for (const name of entries) {
        const id = name.replace(/\.(?:db(?:-wal|-shm)?|pb|json)$/i, '');
        if (UUID_RE.test(id)) liveIds.add(id.toLowerCase());
      }
    }

    const brainDir = join(appDir, 'brain');
    if (isExistingDirectory(brainDir)) {
      let entries: string[];
      try {
        entries = readdirSync(brainDir);
      } catch {
        // Fail closed: never infer deletion from a partially unreadable brain store
        return null;
      }
      for (const name of entries) {
        if (!UUID_RE.test(name)) continue;
        const entryDir = join(brainDir, name);
        if (
          existsSync(join(entryDir, '.system_generated'))
          || existsSync(join(entryDir, 'transcript_full.jsonl'))
          || existsSync(join(entryDir, 'transcript.jsonl'))
        ) {
          foundSessionStore = true;
          liveIds.add(name.toLowerCase());
        }
      }
    }
  }

  return foundSessionStore ? { liveIds } : null;
}

function isConversationDeleted(
  convId: string | undefined,
  liveSnapshot: LiveSessionsSnapshot | null,
  { activeConvId = '', entryTs = 0, now = Date.now() }: { activeConvId?: string; entryTs?: number; now?: number } = {},
): boolean {
  if (!liveSnapshot) return false;
  const id = String(convId || '').trim();
  if (!id || !UUID_RE.test(id)) return false;
  if (activeConvId && id.toLowerCase() === String(activeConvId).trim().toLowerCase()) return false;
  if (entryTs && now - entryTs < DELETED_SESSION_GRACE_MS) return false;
  return !liveSnapshot.liveIds.has(id.toLowerCase());
}

function readIndexLatestTsByConv(dataDir: string): Map<string, number> {
  const map = new Map<string, number>();
  const jsonlFile = join(dataDir, 'rewind-index.jsonl');
  if (!existsSync(jsonlFile)) return map;
  try {
    for (const line of readFileSync(jsonlFile, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as { conversationId?: string; ts?: number } | null;
        const cid = String(e?.conversationId || '').trim().toLowerCase();
        const ts = Number(e?.ts) || 0;
        if (cid && ts > (map.get(cid) || 0)) map.set(cid, ts);
      } catch {
        // skip corrupt line
      }
    }
  } catch {
    // ignore
  }
  return map;
}

function pruneDeletedSessionsFromState(
  state: HookState,
  liveSnapshot: LiveSessionsSnapshot | null,
  { activeConvId = '', extraTsByConv = null, now = Date.now() }: { activeConvId?: string; extraTsByConv?: Map<string, number> | null; now?: number } = {},
): boolean {
  if (!liveSnapshot || !state) return false;
  let dirty = false;

  const latestTsByConv = new Map<string, number>(extraTsByConv instanceof Map ? extraTsByConv : []);
  for (const [cidRaw, rawTs] of Object.entries(state.conversationUpdatedAt || {})) {
    const cid = String(cidRaw || '').trim().toLowerCase();
    const ts = Number(rawTs) || 0;
    if (cid && ts > (latestTsByConv.get(cid) || 0)) latestTsByConv.set(cid, ts);
  }
  for (const e of state.recentEdits || []) {
    const cid = String(e?.conversationId || '').trim().toLowerCase();
    const ts = Number(e?.ts) || 0;
    if (cid && ts > (latestTsByConv.get(cid) || 0)) latestTsByConv.set(cid, ts);
  }

  for (const cid of Object.keys(state.editsByConversation || {})) {
    const entryTs = latestTsByConv.get(cid.toLowerCase()) || 0;
    if (isConversationDeleted(cid, liveSnapshot, { activeConvId, entryTs, now })) {
      delete state.editsByConversation[cid];
      dirty = true;
    }
  }
  for (const cid of Object.keys(state.conversationWorkspaces || {})) {
    const entryTs = latestTsByConv.get(cid.toLowerCase()) || 0;
    if (isConversationDeleted(cid, liveSnapshot, { activeConvId, entryTs, now })) {
      delete state.conversationWorkspaces[cid];
      dirty = true;
    }
  }
  for (const cid of Object.keys(state.conversationUpdatedAt || {})) {
    const entryTs = latestTsByConv.get(cid.toLowerCase()) || 0;
    if (isConversationDeleted(cid, liveSnapshot, { activeConvId, entryTs, now })) {
      delete state.conversationUpdatedAt[cid];
      dirty = true;
    }
  }
  if (Array.isArray(state.recentEdits) && state.recentEdits.length > 0) {
    const nextRecent = state.recentEdits.filter((e) => !isConversationDeleted(e?.conversationId, liveSnapshot, {
      activeConvId,
      entryTs: Math.max(Number(e?.ts) || 0, latestTsByConv.get(String(e?.conversationId || '').trim().toLowerCase()) || 0),
      now,
    }));
    if (nextRecent.length !== state.recentEdits.length) {
      state.recentEdits = nextRecent;
      dirty = true;
    }
  }
  return dirty;
}

function isStrictSubpath(rel: string): boolean {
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
function resolveSafeLeafInsideWorkspace(
  wsRoot: string,
  targetPath: string,
): { canonWs: string; leafAbs: string; relPath: string } | null {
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

function loadState(stateFile: string): HookState {
  try {
    if (existsSync(stateFile)) {
      const parsed: unknown = JSON.parse(readFileSync(stateFile, 'utf-8'));
      if (isPlainObject(parsed)) {
        return {
          lastWorkspace: typeof parsed.lastWorkspace === 'string' ? parsed.lastWorkspace : '',
          workspaces: Array.isArray(parsed.workspaces) ? (parsed.workspaces as string[]) : [],
          conversationWorkspaces: isPlainObject(parsed.conversationWorkspaces)
            ? (parsed.conversationWorkspaces as Record<string, string>)
            : {},
          conversationUpdatedAt: isPlainObject(parsed.conversationUpdatedAt)
            ? (parsed.conversationUpdatedAt as Record<string, number>)
            : {},
          editsByConversation: isPlainObject(parsed.editsByConversation)
            ? (parsed.editsByConversation as Record<string, string[]>)
            : {},
          recentEdits: Array.isArray(parsed.recentEdits) ? (parsed.recentEdits as AgentEditEntry[]) : [],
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
    conversationUpdatedAt: {},
    editsByConversation: {},
    recentEdits: [],
    updatedAt: 0,
  };
}

function withShortDirLock(dataDir: string, fn: () => void): void {
  const lockFile = join(dataDir, '.rewind-gc.lock');
  let acquired = false;
  const deadline = Date.now() + 150;
  while (!acquired && Date.now() <= deadline) {
    acquired = tryWithExclusiveLock(lockFile, fn);
    if (!acquired) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
  if (!acquired) {
    fn();
  }
}

function capObjectKeys<T>(obj: Record<string, T>, maxKeys = 30): Record<string, T> {
  const entries = Object.entries(obj || {});
  if (entries.length <= maxKeys) return obj;
  return Object.fromEntries(entries.slice(-maxKeys));
}

function resolveFallbackDataDir(): string {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(base, 'agy-diff');
  }
  const cacheHome = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(cacheHome, 'agy-diff');
}

function tryWithExclusiveLock(lockFile: string, fn: () => void): boolean {
  let fd: number | null = null;
  try {
    try {
      fd = openSync(lockFile, 'wx', 0o600);
    } catch (err: unknown) {
      const e = err as { code?: string };
      if (e?.code === 'EEXIST') {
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

function loadMaxStorageMb(dataDir: string): number {
  const candidates = [
    join(dataDir, 'prefs.json'),
    join(dirname(dirname(dataDir)), 'sidecar_data', 'agy-diff', 'diff_panel', 'data', 'prefs.json'),
  ];
  let best: { maxStorageMb?: unknown } | null = null;
  let bestMtime = -1;
  for (const p of candidates) {
    try {
      if (!existsSync(p)) continue;
      const st = statSync(p);
      if (st.mtimeMs > bestMtime) {
        best = JSON.parse(readFileSync(p, 'utf-8')) as { maxStorageMb?: unknown };
        bestMtime = st.mtimeMs;
      }
    } catch {
      // ignore
    }
  }
  const maxMb = Number(best?.maxStorageMb);
  return [16, 32, 64, 128, 256].includes(maxMb) ? maxMb : DEFAULT_MAX_STORAGE_MB;
}

function maybeCompactAndGc(
  dataDir: string,
  { pruneDeletedSessions = false, activeConvId = '', liveSnapshot: providedSnapshot = null }: {
    pruneDeletedSessions?: boolean;
    activeConvId?: string;
    liveSnapshot?: LiveSessionsSnapshot | null;
  } = {},
): void {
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
  if (!pruneDeletedSessions && !needPeriodicGc && !needCompact && !needGc) return;

  const maxBytes = loadMaxStorageMb(dataDir) * 1024 * 1024;
  const liveSnapshot = pruneDeletedSessions ? (providedSnapshot || buildLiveSessionsSnapshot(dataDir)) : null;

  tryWithExclusiveLock(join(dataDir, '.rewind-gc.lock'), () => {
    const blobSizes = new Map<string, { size: number; mtimeMs: number }>();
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

    const keep = new Set<string>();
    let usedBytes = 0;

    // 1. Read active Undo records (<1h) read-only so Sidecar owns rewind-undo.json mutations without cross-process clobbering
    const undoFile = join(dataDir, 'rewind-undo.json');
    if (existsSync(undoFile)) {
      try {
        const parsedUndo = JSON.parse(readFileSync(undoFile, 'utf-8')) as { records?: UndoRecordLike[] } | null;
        const rawRecords = Array.isArray(parsedUndo?.records) ? parsedUndo.records : [];
        const activeUndo = rawRecords.filter((r) => (
          r
          && !r.consumed
          && (Number(r.ts) || 0) >= now - UNDO_TTL_MS
          && !isConversationDeleted(r.conversationId, liveSnapshot, { activeConvId, entryTs: Number(r.ts) || 0, now })
        ));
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

    // 2. Filter checkpoints by deleted-session pruning + count + byte quota (newest-first!)
    let entries: Partial<SnapshotEntry>[] = [];
    if (existsSync(jsonlFile)) {
      const lines = readFileSync(jsonlFile, 'utf-8').split('\n').filter(Boolean);
      const rawEntries: Partial<SnapshotEntry>[] = [];
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as Partial<SnapshotEntry> | null;
          if (parsed && typeof parsed.absPath === 'string') rawEntries.push(parsed);
        } catch {
          // ignore partial line
        }
      }

      const aliveEntries: Partial<SnapshotEntry>[] = [];
      for (const e of rawEntries) {
        if (isConversationDeleted(e.conversationId, liveSnapshot, { activeConvId, entryTs: Number(e.ts) || 0, now })) {
          continue;
        }
        aliveEntries.push(e);
      }

      const bounded = aliveEntries.slice(-MAX_CHECKPOINTS);

      // Admit newest checkpoints first within `maxBytes` (strict dashcam FIFO rolling cap!)
      const admittedNewestFirst: Partial<SnapshotEntry>[] = [];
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
        const parsed = JSON.parse(readFileSync(legacyIndex, 'utf-8')) as { entries?: Partial<SnapshotEntry>[] } | null;
        for (const e of parsed?.entries || []) {
          if (e?.blobHash && !isConversationDeleted(e.conversationId, liveSnapshot, { activeConvId, entryTs: Number(e.ts) || 0, now })) {
            keep.add(e.blobHash);
          }
        }
      } catch {
        // ignore
      }
    }

    // 4. Sweep unreferenced blobs (always honor BLOB_GC_GRACE_MS & re-stat mtimeMs for concurrent writers!)
    if (existsSync(blobsDir)) {
      for (const [name, info] of blobSizes.entries()) {
        if (keep.has(name)) continue;
        if (now - info.mtimeMs < BLOB_GC_GRACE_MS) continue;
        const p = join(blobsDir, name);
        try {
          const fresh = lstatSync(p);
          if (Date.now() - fresh.mtimeMs < BLOB_GC_GRACE_MS || fresh.mtimeMs > info.mtimeMs) continue;
          rmSync(p, { force: true });
        } catch {
          // ignore
        }
      }
    }

    if (needPeriodicGc || needCompact || needGc) {
      try {
        writeFileSync(lastGcFile, String(now), { encoding: 'utf-8', mode: 0o600 });
      } catch {
        // ignore
      }
    }
  });
}

function isLogicallyInsideWorkspace(ws: string, absInput: string): boolean {
  const wsCanon = canonicalizePath(ws);
  if (!wsCanon || !absInput) return false;
  let cur = dirname(absInput);
  while (cur && cur !== dirname(cur)) {
    if (canonicalizePath(cur) === wsCanon) return true;
    cur = dirname(cur);
  }
  return false;
}

function resolveSnapshotTarget(
  targetPath: string,
  candidateWorkspaces: string[],
  { allowAnyProjectDir = false }: { allowAnyProjectDir?: boolean } = {},
): { canonWs: string; leafAbs: string; relPath: string } | null {
  const expandedTarget = expandHomePath(targetPath);
  if (!expandedTarget || expandedTarget.includes('\0') || isGitInternalRel(expandedTarget)) return null;
  const wsCandidates = (candidateWorkspaces || []).filter((w) => w && !isFilesystemRoot(w));
  const absInput = isAbsolute(expandedTarget) ? resolve(expandedTarget) : '';
  let claimedByWorkspace = false;

  for (const ws of wsCandidates) {
    const resolved = resolveSafeLeafInsideWorkspace(ws, expandedTarget);
    if (resolved && !isGitInternalRel(resolved.leafAbs)) return resolved;
    // If any lexical ancestor of targetPath resolves to a candidate workspace (even across OS symlinks like /var -> /private/var),
    // failing containment means a parent-symlink escape or `.git` path — hard-reject instead of falling through!
    if (absInput && isLogicallyInsideWorkspace(ws, absInput)) {
      claimedByWorkspace = true;
    }
  }

  if (claimedByWorkspace || !allowAnyProjectDir || !absInput) return null;
  const parentReal = canonicalizePath(dirname(absInput));
  const leaf = basename(absInput);
  if (!leaf || isFilesystemRoot(parentReal)) return null;
  const leafAbs = join(parentReal, leaf);
  if (isGitInternalRel(leafAbs)) return null;

  const gitRoot = findNearestGitRootSync(parentReal);
  const rootDir = gitRoot && !isFilesystemRoot(gitRoot) ? gitRoot : parentReal;
  return resolveSafeLeafInsideWorkspace(rootDir, leafAbs);
}

interface BuildPreEditSnapshotOptions {
  convId: string;
  candidateWorkspaces: string[];
  targetPath: string;
  toolName: string;
  toolCallId: string;
  stepIdx?: number | null;
  allowAnyProjectDir?: boolean;
}

function buildPreEditSnapshotEntry(
  dataDir: string,
  { convId, candidateWorkspaces, targetPath, toolName, toolCallId, stepIdx = null, allowAnyProjectDir = false }: BuildPreEditSnapshotOptions,
): SnapshotEntry | null {
  const resolved = resolveSnapshotTarget(targetPath, candidateWorkspaces, { allowAnyProjectDir });
  if (!resolved) return null;

  const { canonWs, leafAbs } = resolved;

  let existed = false;
  let blobHash: string | null = null;
  let size = 0;

  try {
    let lst: Stats | null = null;
    try {
      // lstatSync directly (NOT existsSync!) so broken/dangling symlinks are caught and rejected
      lst = lstatSync(leafAbs);
    } catch (err: unknown) {
      const e = err as { code?: string };
      if (e?.code !== 'ENOENT') return null;
    }

    if (lst) {
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
      if (lst.size > MAX_SNAPSHOT_BYTES) return null;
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
          return null;
        }
      }
    }
  } catch {
    return null;
  }

  const ts = Date.now();
  return {
    id: `ckpt_${ts}_${process.pid}_${Math.random().toString(16).slice(2, 8)}`,
    ts,
    conversationId: convId,
    toolCallId: toolCallId || '',
    ...(typeof stepIdx === 'number' && Number.isInteger(stepIdx) ? { stepIdx } : {}),
    workspace: canonWs,
    absPath: leafAbs,
    tool: toolName,
    existed,
    blobHash,
    size,
  };
}

function appendPreEditSnapshots(
  dataDir: string,
  entries: SnapshotEntry[],
  { activeConvId = '' }: { activeConvId?: string } = {},
): void {
  if (!entries || entries.length === 0) return;
  try {
    const jsonlFile = join(dataDir, 'rewind-index.jsonl');
    mkdirSync(dirname(jsonlFile), { recursive: true, mode: 0o700 });
    const lockFile = join(dataDir, '.rewind-gc.lock');
    const chunkStr = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
    // Serialize append against concurrent GC `renameSync` so lines never land on a replaced inode
    let appended = false;
    const deadline = Date.now() + 150;
    while (!appended && Date.now() <= deadline) {
      appended = tryWithExclusiveLock(lockFile, () => {
        appendFileSync(jsonlFile, chunkStr, { encoding: 'utf-8', mode: 0o600 });
      });
      if (!appended) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      }
    }
    if (!appended) {
      appendFileSync(jsonlFile, chunkStr, { encoding: 'utf-8', mode: 0o600 });
    }
    maybeCompactAndGc(dataDir, { activeConvId });
  } catch {
    // never block tool execution
  }
}

interface CapturePreEditSnapshotsOptions {
  convId: string;
  candidateWorkspaces: string[];
  targetPaths: Array<string | { path: string; allowAnyProjectDir?: boolean }>;
  toolName: string;
  toolCallId: string;
  stepIdx?: number | null;
  allowAnyProjectDir?: boolean;
}

function capturePreEditSnapshots(
  dataDir: string,
  { convId, candidateWorkspaces, targetPaths, toolName, toolCallId, stepIdx = null, allowAnyProjectDir = false }: CapturePreEditSnapshotsOptions,
): void {
  const entries: SnapshotEntry[] = [];
  for (const item of targetPaths) {
    const targetPath = typeof item === 'string' ? item : item?.path;
    const allowAny = typeof item === 'string' ? allowAnyProjectDir : Boolean(item?.allowAnyProjectDir);
    if (!targetPath) continue;
    const entry = buildPreEditSnapshotEntry(dataDir, {
      convId,
      candidateWorkspaces,
      targetPath,
      toolName,
      toolCallId,
      stepIdx,
      allowAnyProjectDir: allowAny,
    });
    if (entry) entries.push(entry);
  }
  appendPreEditSnapshots(dataDir, entries, { activeConvId: convId });
}

function readRecentPreSnapshots(
  dataDir: string,
  { convId, toolCallId, stepIdx, toolName, absPaths }: {
    convId: string;
    toolCallId: string;
    stepIdx: number | null;
    toolName: string;
    absPaths: string[];
  },
): Map<string, Partial<SnapshotEntry>> {
  const jsonlFile = join(dataDir, 'rewind-index.jsonl');
  if (!existsSync(jsonlFile)) return new Map();
  const wanted = new Set(absPaths.map((p) => canonicalizeLeafPath(p)));
  const matched = new Map<string, Partial<SnapshotEntry>>();
  const now = Date.now();
  try {
    const raw = readFileSync(jsonlFile, 'utf-8');
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let e: Partial<SnapshotEntry> | null;
      try {
        e = JSON.parse(line) as Partial<SnapshotEntry> | null;
      } catch {
        continue;
      }
      if (!e || typeof e.absPath !== 'string') continue;
      if (convId && e.conversationId !== convId) continue;
      const leafAbs = canonicalizeLeafPath(e.absPath);
      if (!wanted.has(leafAbs) || matched.has(leafAbs)) continue;

      if (toolCallId) {
        if (e.toolCallId !== toolCallId) continue;
      } else if (typeof stepIdx === 'number' && Number.isInteger(stepIdx) && typeof e.stepIdx === 'number' && Number.isInteger(e.stepIdx)) {
        if (e.stepIdx !== stepIdx) continue;
      } else {
        if (e.tool !== toolName) continue;
        if (now - (Number(e.ts) || 0) > 180 * 1000) continue;
      }

      matched.set(leafAbs, e);
      if (matched.size >= wanted.size) break;
    }
  } catch {
    // ignore read failures
  }
  return matched;
}

function didFileChangeSinceSnapshot(absPath: string, snap: Partial<SnapshotEntry>): boolean {
  let lst: Stats | null = null;
  try {
    lst = lstatSync(absPath);
  } catch (err: unknown) {
    const e = err as { code?: string };
    if (e?.code === 'ENOENT') return false;
    return false;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return false;
  if (!snap.existed) return true;
  if (lst.size !== snap.size) return true;
  if (lst.size > MAX_SNAPSHOT_BYTES) return true;
  try {
    const buf = readFileSync(absPath);
    const hash = createHash('sha256').update(buf).digest('hex');
    return hash !== snap.blobHash;
  } catch {
    return false;
  }
}

interface PartialApplyParseResult {
  writtenCount: number;
  noOpCount: number;
  failedCount: number;
  applied: Set<string>;
  unchanged: Set<string>;
  failed: Set<string>;
  appliedOmitted: boolean;
  failedOmitted: boolean;
}

function parsePartialApplyErrorPaths(errorText: string): PartialApplyParseResult | null {
  const text = String(errorText || '').replace(/^Encountered error in step execution:\s*/i, '').trim();
  const headerMatch = /^Partial edit applied \((\d+)\/(\d+) file\(s\) written(?:, (\d+) unchanged)?; (\d+) file\(s\) failed/i.exec(text);
  if (!headerMatch) return null;

  const writtenCount = Number(headerMatch[1]);
  const noOpCount = Number(headerMatch[3] || 0);
  const failedCount = Number(headerMatch[4]);
  const applied = new Set<string>();
  const unchanged = new Set<string>();
  const failed = new Set<string>();
  let appliedOmitted = /\blist omitted\b/i.test(text) || /\.\.\.\s*\(\+\d+\s+more applied file\(s\) omitted/i.test(text);
  let failedOmitted = false;

  let section = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^Failed\b/i.test(line)) {
      section = 'failed';
      continue;
    }
    if (/^Applied:/i.test(line)) {
      section = 'applied';
      if (/list omitted/i.test(line)) appliedOmitted = true;
      continue;
    }
    if (/^Verify\b/i.test(line)) {
      section = '';
      continue;
    }
    if (section === 'failed' && /^\.\.\./.test(line)) {
      failedOmitted = true;
      continue;
    }
    if (section === 'applied' && /^\.\.\./.test(line)) {
      appliedOmitted = true;
      continue;
    }
    if (section === 'applied' && line.startsWith('- ')) {
      const m = /^- (.+?):\s*(.+)$/.exec(line);
      if (m) {
        const key = normalizeRelPosix(m[1]);
        if (/^unchanged\s*\(no-op\b/i.test(m[2].trim())) {
          unchanged.add(key);
        } else {
          applied.add(key);
        }
      }
    } else if (section === 'failed' && line.startsWith('- ')) {
      const m = /^- (.+?)(?:\s+hunk\s+#\d+)?:/.exec(line);
      if (m) {
        failed.add(normalizeRelPosix(m[1]));
      }
    }
  }
  return { writtenCount, noOpCount, failedCount, applied, unchanged, failed, appliedOmitted, failedOmitted };
}

function isSafeNoSnapshotTarget(absPath: string): boolean {
  if (!absPath || absPath.includes('\0') || isGitInternalRel(absPath)) return false;
  try {
    const lst = lstatSync(absPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return false;
  } catch (err: unknown) {
    const e = err as { code?: string };
    if (e?.code !== 'ENOENT') return false;
  }
  return true;
}

function resolveAppliedBatchPaths(
  dataDir: string,
  { convId, toolCallId, stepIdx, toolName, targets, error, candidateWorkspaces = [] }: {
    convId: string;
    toolCallId: string;
    stepIdx: number | null;
    toolName: string;
    targets: ApplyEditsTarget[];
    error: unknown;
    candidateWorkspaces?: string[];
  },
): string[] {
  const absPaths = targets.map((t) => t.leafAbs);
  const preSnaps = readRecentPreSnapshots(dataDir, {
    convId,
    toolCallId,
    stepIdx,
    toolName,
    absPaths,
  });
  const errStr = typeof error === 'string' ? error : (error ? String(error) : '');
  const partial = errStr ? parsePartialApplyErrorPaths(errStr) : null;

  const applied: string[] = [];
  for (const target of targets) {
    const snap = preSnaps.get(target.leafAbs);
    if (snap) {
      if (didFileChangeSinceSnapshot(target.leafAbs, snap)) {
        applied.push(target.leafAbs);
      }
      continue;
    }
    const safeTarget = resolveSnapshotTarget(target.absCandidate, candidateWorkspaces, {
      allowAnyProjectDir: target.isExplicitAbs,
    });
    if (!safeTarget || !isSafeNoSnapshotTarget(safeTarget.leafAbs)) continue;
    // No PreToolUse snapshot (e.g. >2MB file or PostToolUse invoked standalone): fall back to error signal
    if (!errStr) {
      applied.push(safeTarget.leafAbs);
    } else if (partial) {
      if (partial.writtenCount === 0) continue;
      const keys = target.relKeys;
      const inUnchanged = [...keys].some((k) => partial.unchanged.has(k));
      if (inUnchanged) continue;
      const inApplied = [...keys].some((k) => partial.applied.has(k));
      if (inApplied) {
        applied.push(safeTarget.leafAbs);
      } else if (partial.appliedOmitted) {
        // Only infer an omitted file was written when counts uniquely determine the remainder
        const uniquelyDetermined = !partial.failedOmitted
          && partial.noOpCount === 0
          && partial.failed.size >= partial.failedCount;
        if (uniquelyDetermined) {
          const inFailed = [...keys].some((k) => partial.failed.has(k));
          if (!inFailed) applied.push(safeTarget.leafAbs);
        }
      }
    }
  }
  return applied;
}

const EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

function resolveHookTool(rawToolName: string, rawArgs: unknown): ResolvedHookTool | null {
  if (EDIT_TOOLS.has(rawToolName)) {
    return { kind: 'single', toolName: rawToolName, args: isPlainObject(rawArgs) ? rawArgs : {} };
  }
  if (rawToolName === AGY_FAST_APPLY_EDITS_TOOL) {
    return { kind: 'apply_edits', toolName: AGY_FAST_APPLY_EDITS_TOOL, args: isPlainObject(rawArgs) ? rawArgs : {} };
  }
  if (rawToolName === 'call_mcp_tool') {
    const argsObj = isPlainObject(rawArgs) ? rawArgs : {};
    const server = String(argsObj.ServerName || '').trim();
    const tool = String(argsObj.ToolName || '').trim();
    if (server === AGY_FAST_SERVER && tool === 'apply_edits') {
      const inner = parseMaybeJson(argsObj.Arguments);
      return {
        kind: 'apply_edits',
        toolName: AGY_FAST_APPLY_EDITS_TOOL,
        args: isPlainObject(inner) ? inner : {},
      };
    }
  }
  return null;
}

function extractApplyEditsTargets(
  args: Record<string, unknown> | undefined,
  fallbackCwd: string,
): { effectiveCwd: string; targets: ApplyEditsTarget[] } {
  const rawEdits = parseMaybeJson(args?.edits);
  if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
    return { effectiveCwd: '', targets: [] };
  }
  const argCwd = expandHomePath(typeof args?.cwd === 'string' ? args.cwd : '');
  const expandedFallback = expandHomePath(fallbackCwd);
  let effectiveCwd = '';
  if (argCwd && !argCwd.includes('\0')) {
    effectiveCwd = isAbsolute(argCwd)
      ? resolve(argCwd)
      : (expandedFallback ? resolve(expandedFallback, argCwd) : '');
  } else if (expandedFallback) {
    effectiveCwd = resolve(expandedFallback);
  }
  const canonCwd = effectiveCwd ? canonicalizePath(effectiveCwd) : '';

  const byLeaf = new Map<string, ApplyEditsTarget>();
  for (const item of rawEdits) {
    if (!isPlainObject(item)) continue;
    const rawPathOrig = String(item.path || item.Path || item.file_path || '').trim();
    const rawPath = expandHomePath(rawPathOrig);
    if (!rawPath || rawPath.includes('\0')) continue;
    const isExplicitAbs = isAbsolute(rawPath);
    let absCandidate = '';
    if (isExplicitAbs) {
      absCandidate = resolve(rawPath);
    } else if (effectiveCwd) {
      absCandidate = resolve(effectiveCwd, rawPath);
    } else {
      continue;
    }
    // Preserve leaf symlink identity so buildPreEditSnapshotEntry's lstatSync rejects symlinks!
    const leafAbs = canonicalizeLeafPath(absCandidate);
    const relKeys = new Set<string>();
    const normRaw = normalizeRelPosix(rawPathOrig);
    if (normRaw && !isExplicitAbs) relKeys.add(normRaw);
    if (effectiveCwd) {
      const relRaw = normalizeRelPosix(relative(effectiveCwd, absCandidate));
      if (relRaw) relKeys.add(relRaw);
    }
    if (canonCwd) {
      const relCanon = normalizeRelPosix(relative(canonCwd, leafAbs));
      if (relCanon) relKeys.add(relCanon);
    }
    const existing = byLeaf.get(leafAbs);
    if (existing) {
      if (isExplicitAbs) existing.isExplicitAbs = true;
      for (const k of relKeys) existing.relKeys.add(k);
    } else {
      byLeaf.set(leafAbs, { rawPath: rawPathOrig, absCandidate, leafAbs, relKeys, isExplicitAbs });
    }
  }
  return { effectiveCwd: canonCwd, targets: [...byLeaf.values()] };
}

function getCliEventOverride(): string {
  const idx = process.argv.indexOf('--event');
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : '';
}

const CLI_EVENT = getCliEventOverride();

function writeHookResponse(eventName: string): void {
  if (eventName === 'PreToolUse') {
    process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n');
  } else {
    process.stdout.write('{}\n');
  }
}

async function main(): Promise<void> {
  const raw = await readStdin();
  let payload: HookPayload = {};
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    if (isPlainObject(parsed)) payload = parsed as HookPayload;
  } catch {
    payload = {};
  }

  const eventName = CLI_EVENT || payload.hookEventName || '';
  const rawToolName = payload.toolCall?.name || '';
  const rawArgs = payload.toolCall?.args || {};

  // Fast-path exit with zero disk IO for unrelated call_mcp_tool or dryRun apply_edits
  let resolvedTool: ResolvedHookTool | null = null;
  if (eventName === 'PreToolUse' || eventName === 'PostToolUse') {
    resolvedTool = resolveHookTool(rawToolName, rawArgs);
    if (!resolvedTool || (resolvedTool.kind === 'apply_edits' && isDryRunArgs(resolvedTool.args))) {
      writeHookResponse(eventName);
      return;
    }
  }

  const dataDir = process.env.PLUGIN_DATA || resolveFallbackDataDir();
  const stateFile = join(dataDir, 'agent-edits.json');
  mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
  const initialState = loadState(stateFile);

  const wsList = Array.isArray(payload.workspacePaths) ? payload.workspacePaths.filter(Boolean) : [];
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : '';
  const explicitWs = wsList[0] || cwd;
  const convId = typeof payload.conversationId === 'string' ? payload.conversationId : '';
  const toolCallId = String(payload.toolCall?.id || payload.toolCall?.callId || '').trim();
  const stepIdx = typeof payload.stepIdx === 'number' && Number.isInteger(payload.stepIdx) ? payload.stepIdx : null;

  const baseRoots = wsList.length > 0
    ? wsList
    : (cwd ? [cwd] : (convId && initialState.conversationWorkspaces[convId] ? [initialState.conversationWorkspaces[convId]] : []));
  // Match agy-fast MCP roots/list priority: prefer workspacePaths[0] over payload.cwd
  const fallbackCwd = wsList[0] || cwd || (convId ? initialState.conversationWorkspaces[convId] : '') || '';

  const applyWorkspaceMeta = (state: HookState, now: number): boolean => {
    let dirty = false;
    if (explicitWs && state.lastWorkspace !== explicitWs) {
      state.lastWorkspace = explicitWs;
      state.workspaces = [explicitWs, ...state.workspaces.filter((w) => w !== explicitWs)].slice(0, 12);
      dirty = true;
    }
    if (convId && explicitWs && state.conversationWorkspaces[convId] !== explicitWs) {
      state.conversationWorkspaces[convId] = explicitWs;
      dirty = true;
    }
    if (convId && (!state.conversationUpdatedAt[convId] || now - state.conversationUpdatedAt[convId] > 5000)) {
      state.conversationUpdatedAt[convId] = now;
      dirty = true;
    }
    return dirty;
  };

  if (eventName === 'PreToolUse' && resolvedTool) {
    if (resolvedTool.kind === 'single') {
      const editedPath = String(resolvedTool.args.Path || resolvedTool.args.path || resolvedTool.args.TargetFile || '').trim();
      capturePreEditSnapshots(dataDir, {
        convId,
        candidateWorkspaces: baseRoots,
        targetPaths: editedPath ? [editedPath] : [],
        toolName: resolvedTool.toolName,
        toolCallId,
        stepIdx,
        allowAnyProjectDir: true,
      });
    } else if (resolvedTool.kind === 'apply_edits') {
      const { effectiveCwd, targets } = extractApplyEditsTargets(resolvedTool.args, fallbackCwd);
      const candidateWorkspaces = [
        ...(effectiveCwd && isExistingDirectory(effectiveCwd) && !isFilesystemRoot(effectiveCwd) ? [effectiveCwd] : []),
        ...baseRoots,
      ];
      capturePreEditSnapshots(dataDir, {
        convId,
        candidateWorkspaces,
        // Pass raw un-dereferenced absCandidate so parent-symlink escapes & leaf symlinks are both caught!
        targetPaths: targets.map((t) => ({ path: t.absCandidate, allowAnyProjectDir: t.isExplicitAbs })),
        toolName: resolvedTool.toolName,
        toolCallId,
        stepIdx,
        allowAnyProjectDir: false,
      });
    }
    // Avoid rewriting agent-edits.json unnecessarily on PreToolUse unless workspace metadata changed
    const needMeta = (explicitWs && initialState.lastWorkspace !== explicitWs)
      || (convId && explicitWs && initialState.conversationWorkspaces[convId] !== explicitWs);
    if (needMeta) {
      withShortDirLock(dataDir, () => {
        const fresh = loadState(stateFile);
        const now = Date.now();
        if (applyWorkspaceMeta(fresh, now)) {
          fresh.conversationWorkspaces = capObjectKeys(fresh.conversationWorkspaces, 30);
          fresh.conversationUpdatedAt = capObjectKeys(fresh.conversationUpdatedAt, 30);
          fresh.editsByConversation = capObjectKeys(fresh.editsByConversation, 30);
          fresh.updatedAt = now;
          atomicWriteJson(stateFile, fresh);
        }
      });
    }
  } else if (eventName === 'PostToolUse' && resolvedTool) {
    let appliedPaths: string[] = [];
    if (resolvedTool.kind === 'single') {
      if (!payload.error) {
        const rawSingle = expandHomePath(String(resolvedTool.args.Path || resolvedTool.args.path || resolvedTool.args.TargetFile || ''));
        if (rawSingle && !rawSingle.includes('\0')) {
          const absSingle = isAbsolute(rawSingle)
            ? rawSingle
            : (fallbackCwd ? resolve(fallbackCwd, rawSingle) : rawSingle);
          appliedPaths = [absSingle];
        }
      }
    } else if (resolvedTool.kind === 'apply_edits') {
      const { effectiveCwd, targets } = extractApplyEditsTargets(resolvedTool.args, fallbackCwd);
      if (targets.length > 0) {
        const candidateWorkspaces = [
          ...(effectiveCwd && isExistingDirectory(effectiveCwd) && !isFilesystemRoot(effectiveCwd) ? [effectiveCwd] : []),
          ...baseRoots,
        ];
        appliedPaths = resolveAppliedBatchPaths(dataDir, {
          convId,
          toolCallId,
          stepIdx,
          toolName: resolvedTool.toolName,
          targets,
          error: payload.error,
          candidateWorkspaces,
        });
      }
    }

    withShortDirLock(dataDir, () => {
      const fresh = loadState(stateFile);
      const now = Date.now();
      let dirty = applyWorkspaceMeta(fresh, now);
      if (appliedPaths.length > 0) {
        for (const editedPath of appliedPaths) {
          if (!editedPath || editedPath.includes('\0')) continue;
          const entry: AgentEditEntry = {
            path: editedPath,
            tool: resolvedTool.toolName,
            conversationId: convId,
            ts: now,
          };
          fresh.recentEdits = [entry, ...fresh.recentEdits.filter((e) => e.path !== editedPath)].slice(0, MAX_RECENT_EDITS);
          if (convId) {
            const list = Array.isArray(fresh.editsByConversation[convId]) ? fresh.editsByConversation[convId] : [];
            fresh.editsByConversation[convId] = [editedPath, ...list.filter((p) => p !== editedPath)].slice(0, MAX_CONV_EDITS);
          }
        }
        if (convId) fresh.conversationUpdatedAt[convId] = now;
        dirty = true;
      }
      if (dirty) {
        fresh.conversationWorkspaces = capObjectKeys(fresh.conversationWorkspaces, 30);
        fresh.conversationUpdatedAt = capObjectKeys(fresh.conversationUpdatedAt, 30);
        fresh.editsByConversation = capObjectKeys(fresh.editsByConversation, 30);
        fresh.updatedAt = now;
        atomicWriteJson(stateFile, fresh);
      }
    });
  } else if (eventName === 'SessionStart') {
    const liveSnapshot = buildLiveSessionsSnapshot(dataDir);
    maybeCompactAndGc(dataDir, { pruneDeletedSessions: true, activeConvId: convId, liveSnapshot });
    withShortDirLock(dataDir, () => {
      const fresh = loadState(stateFile);
      const now = Date.now();
      let dirty = !existsSync(stateFile);
      if (applyWorkspaceMeta(fresh, now)) dirty = true;
      const indexTs = readIndexLatestTsByConv(dataDir);
      if (pruneDeletedSessionsFromState(fresh, liveSnapshot, { activeConvId: convId, extraTsByConv: indexTs, now })) {
        dirty = true;
      }
      if (dirty) {
        fresh.conversationWorkspaces = capObjectKeys(fresh.conversationWorkspaces, 30);
        fresh.conversationUpdatedAt = capObjectKeys(fresh.conversationUpdatedAt, 30);
        fresh.editsByConversation = capObjectKeys(fresh.editsByConversation, 30);
        fresh.updatedAt = now;
        atomicWriteJson(stateFile, fresh);
      }
    });
  }

  writeHookResponse(eventName);
}

main().catch(() => {
  // Emit the contract-matched non-blocking response for this hook event
  if (CLI_EVENT === 'PreToolUse') {
    process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n');
  } else {
    process.stdout.write('{}\n');
  }
});
