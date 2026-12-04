import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { AgentEditsState, StorageCleanupResult, StorageStats } from '../shared/types.ts';
import { canonicalizePath } from './path-safety.ts';
import { getAllDataDirs, loadPrefs, resolveFallbackDataDir } from './prefs-store.ts';
import { invalidateRewindCaches, type UndoRecord } from './rewind-engine.ts';
import { invalidateTranscriptCache } from './transcript-tracker.ts';

const HOUR_MS = 60 * 60 * 1000;
const DIFF_CACHE_TTL_MS = 6 * HOUR_MS;
const UNDO_TTL_MS = 1 * HOUR_MS;
const BLOB_GC_GRACE_MS = 120 * 1000;
const DELETED_SESSION_GRACE_MS = 120 * 1000;
const STALE_TMP_MS = 5 * 60 * 1000;
const STALE_LOCK_MS = 30 * 1000;
const MAX_CHECKPOINTS = 2000;
const MAX_UNDO_RECORDS = 15;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RawIndexEntry {
  id: string;
  absPath: string;
  ts?: number;
  conversationId?: string;
  blobHash?: string | null;
  size?: number;
  [key: string]: unknown;
}

interface LiveSessionsSnapshot {
  liveIds: Set<string>;
}

function isExistingDirectory(dirPath: string): boolean {
  if (!dirPath || typeof dirPath !== 'string' || dirPath.includes('\0')) return false;
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function discoverSessionAppDataDirs(targetDataDirs: string[] = []): string[] {
  const explicit = String(process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  const candidates: string[] = [];
  if (explicit) candidates.push(explicit);

  const dirsToCheck = targetDataDirs.length > 0 ? targetDataDirs : getAllDataDirs();
  const fallbackCanon = canonicalizePath(resolveFallbackDataDir());
  let includesSharedFallback = false;

  for (const dataDir of dirsToCheck) {
    if (canonicalizePath(dataDir) === fallbackCanon) includesSharedFallback = true;
    const parent1 = dirname(dataDir);
    if (basename(parent1) === 'plugin_data') {
      candidates.push(dirname(parent1));
    }
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        candidates.push(dirname(d));
        break;
      }
    }
  }

  // Only restrict to explicit/derived host stores when cleaning isolated per-host data dirs, never for shared fallback cache
  if (explicit && !includesSharedFallback) {
    return [...new Set(candidates.filter(Boolean))];
  }

  for (const name of ['antigravity', 'antigravity-cli', 'antigravity-ide']) {
    candidates.push(join(homedir(), '.gemini', name));
  }
  return [...new Set(candidates.filter(Boolean))];
}

function buildLiveSessionsSnapshot(targetDataDirs: string[] = []): LiveSessionsSnapshot | null {
  const appDirs = discoverSessionAppDataDirs(targetDataDirs);
  let foundSessionStore = false;
  const liveIds = new Set<string>();

  for (const appDir of appDirs) {
    const convDir = join(appDir, 'conversations');
    if (isExistingDirectory(convDir)) {
      let entries: string[];
      try {
        entries = readdirSync(convDir);
      } catch {
        // Fail closed: never infer session deletion when a store directory cannot be read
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
        // Fail closed: never infer session deletion when a brain directory cannot be read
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

function atomicWriteText(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmp, content, { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function atomicWriteJson(filePath: string, obj: unknown): void {
  atomicWriteText(filePath, JSON.stringify(obj, null, 2) + '\n');
}

function tryAcquireLock(lockFile: string): number | null {
  try {
    return openSync(lockFile, 'wx', 0o600);
  } catch (err: unknown) {
    const e = err as { code?: string };
    if (e?.code === 'EEXIST') {
      try {
        const st = statSync(lockFile);
        if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
          rmSync(lockFile, { force: true });
          return openSync(lockFile, 'wx', 0o600);
        }
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function withDirLock(
  dir: string,
  { waitMs = 0 }: { waitMs?: number } = {},
  fn: () => Promise<void>,
): Promise<boolean> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockFile = join(dir, '.rewind-gc.lock');
  const deadline = Date.now() + waitMs;
  let fd = tryAcquireLock(lockFile);
  while (fd === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    fd = tryAcquireLock(lockFile);
  }
  if (fd === null) return false;
  try {
    await fn();
    return true;
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
    try { rmSync(lockFile, { force: true }); } catch { /* ignore */ }
  }
}

function safeFileSize(filePath: string): number {
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return 0;
    return lst.size;
  } catch {
    return 0;
  }
}

function safeEntrySizeRecursive(entryPath: string, depth = 0): number {
  if (depth > 32) return 0;
  try {
    const lst = lstatSync(entryPath);
    if (lst.isSymbolicLink()) return 0;
    if (lst.isFile()) return lst.size;
    if (!lst.isDirectory()) return 0;
    let total = 0;
    for (const name of readdirSync(entryPath)) {
      total += safeEntrySizeRecursive(join(entryPath, name), depth + 1);
    }
    return total;
  } catch {
    return 0;
  }
}

function parseIndexJsonl(filePath: string): RawIndexEntry[] {
  if (!existsSync(filePath)) return [];
  const out: RawIndexEntry[] = [];
  try {
    const lines = readFileSync(filePath, 'utf-8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Partial<RawIndexEntry> | null;
        if (parsed && typeof parsed.id === 'string' && typeof parsed.absPath === 'string') {
          out.push(parsed as RawIndexEntry);
        }
      } catch {
        // skip partial/corrupt line
      }
    }
  } catch {
    // ignore
  }
  return out;
}

function parseLegacyIndexJson(filePath: string): RawIndexEntry[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as { entries?: Array<Partial<RawIndexEntry>> } | null;
    if (parsed && Array.isArray(parsed.entries)) {
      return parsed.entries.filter(
        (e): e is RawIndexEntry => Boolean(e && typeof e.id === 'string' && typeof e.absPath === 'string'),
      );
    }
  } catch {
    // ignore
  }
  return [];
}

function parseUndoJson(filePath: string): UndoRecord[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as { records?: UndoRecord[] } | null;
    if (parsed && Array.isArray(parsed.records)) {
      return parsed.records.filter(Boolean);
    }
  } catch {
    // ignore
  }
  return [];
}

/**
 * Inspects exact disk footprint across all `agy-diff` storage directories
 * (`rewind-blobs`, `diff-cache`, `rewind-index.jsonl`, `rewind-undo.json`, `agent-edits.json`).
 */
export function getStorageStats(): StorageStats {
  const prefs = loadPrefs();
  const maxStorageMb = prefs.maxStorageMb || 64;
  const maxBytes = maxStorageMb * 1024 * 1024;
  const dirs = getAllDataDirs();

  let blobCount = 0;
  let blobBytes = 0;
  let diffCacheCount = 0;
  let diffCacheBytes = 0;
  let metaBytes = 0;
  const checkpointIds = new Set<string>();
  let undoCount = 0;

  for (const dir of dirs) {
    if (!existsSync(dir)) continue;

    const blobsDir = join(dir, 'rewind-blobs');
    if (existsSync(blobsDir)) {
      try {
        for (const name of readdirSync(blobsDir)) {
          if (name.startsWith('.')) continue;
          const sz = safeFileSize(join(blobsDir, name));
          if (sz > 0 || existsSync(join(blobsDir, name))) {
            blobCount++;
            blobBytes += sz;
          }
        }
      } catch {
        // ignore
      }
    }

    const diffCacheDir = join(dir, 'diff-cache');
    if (existsSync(diffCacheDir)) {
      try {
        for (const name of readdirSync(diffCacheDir)) {
          if (name.startsWith('.')) continue;
          const sz = safeEntrySizeRecursive(join(diffCacheDir, name));
          diffCacheCount++;
          diffCacheBytes += sz;
        }
      } catch {
        // ignore
      }
    }

    for (const metaName of ['rewind-index.jsonl', 'rewind-index.json', 'rewind-undo.json', 'agent-edits.json']) {
      metaBytes += safeFileSize(join(dir, metaName));
    }

    for (const e of parseIndexJsonl(join(dir, 'rewind-index.jsonl'))) {
      checkpointIds.add(e.id);
    }
    for (const e of parseLegacyIndexJson(join(dir, 'rewind-index.json'))) {
      checkpointIds.add(e.id);
    }
    undoCount += parseUndoJson(join(dir, 'rewind-undo.json')).filter((r) => !r.consumed).length;
  }

  const totalBytes = blobBytes + diffCacheBytes + metaBytes;

  return {
    ok: true,
    totalBytes,
    maxBytes,
    maxStorageMb,
    blobCount,
    blobBytes,
    checkpointCount: checkpointIds.size,
    undoCount,
    diffCacheCount,
    diffCacheBytes,
    metaBytes,
  };
}

export interface RunStorageCleanupOptions {
  mode?: 'auto' | 'manual';
  activeConversationId?: string;
  pruneDeletedSessions?: boolean;
}

interface DirCleanupState {
  survivingEntries: RawIndexEntry[];
  survivingUndo: UndoRecord[];
  blobSizes: Map<string, { size: number; mtimeMs: number }>;
  remainingDiffCacheBytes: number;
}

/**
 * Rolling storage cap janitor & 1-click manual cache cleaner.
 * - `mode: 'auto'`: enforces `maxStorageMb` hard byte quota via newest-first FIFO rolling eviction
 *   (keeping snapshots indefinitely as long as usage <= `maxStorageMb`), while silently sweeping
 *   temporary IDE diff-cache files (>6h), consumed/expired Undo backups (>1h), and stale `.tmp.*` files.
 * - `mode: 'manual'`: clears all snapshots, Undo backups, diff-cache files, and edit history while preserving `prefs.json`.
 */
export async function runStorageCleanup({
  mode = 'auto',
  activeConversationId = '',
  pruneDeletedSessions = false,
}: RunStorageCleanupOptions = {}): Promise<StorageCleanupResult> {
  const isManual = mode === 'manual';
  const before = getStorageStats();
  const prefs = loadPrefs();
  const maxBytes = (prefs.maxStorageMb || 64) * 1024 * 1024;
  const now = Date.now();
  const dirs = getAllDataDirs();
  const liveSnapshot = !isManual && pruneDeletedSessions ? buildLiveSessionsSnapshot(dirs) : null;
  let removedFiles = 0;
  const deletedSessionIds = new Set<string>();

  // Step 1: Acquire per-dir locks and clean local metadata, diff-cache, and stale temp files
  const lockedDirs: string[] = [];
  const dirState = new Map<string, DirCleanupState>();

  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const locked = await withDirLock(dir, { waitMs: isManual ? 400 : 0 }, async () => {
      lockedDirs.push(dir);

      // 1a. Clean root stale `.tmp.*` files
      try {
        for (const name of readdirSync(dir)) {
          if (!name.includes('.tmp.')) continue;
          const p = join(dir, name);
          try {
            const st = lstatSync(p);
            if (isManual || now - st.mtimeMs > STALE_TMP_MS) {
              rmSync(p, { force: true });
              removedFiles++;
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }

      // 1b. Clean `diff-cache/`
      let remainingDiffCacheBytes = 0;
      const diffCacheDir = join(dir, 'diff-cache');
      if (existsSync(diffCacheDir)) {
        try {
          const dcEntries: Array<{ p: string; mtimeMs: number; size: number }> = [];
          for (const name of readdirSync(diffCacheDir)) {
            const p = join(diffCacheDir, name);
            try {
              const st = lstatSync(p);
              if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) continue;
              if (isManual || now - st.mtimeMs > DIFF_CACHE_TTL_MS) {
                rmSync(p, { recursive: true, force: true });
                removedFiles++;
              } else {
                dcEntries.push({ p, mtimeMs: st.mtimeMs, size: st.isDirectory() ? safeEntrySizeRecursive(p) : st.size });
              }
            } catch {
              // ignore
            }
          }
          // Cap diff-cache at 25% of maxBytes in auto mode
          const dcCap = Math.floor(maxBytes * 0.25);
          dcEntries.sort((a, b) => b.mtimeMs - a.mtimeMs);
          for (const item of dcEntries) {
            if (remainingDiffCacheBytes + item.size > dcCap) {
              try {
                rmSync(item.p, { recursive: true, force: true });
                removedFiles++;
              } catch {
                // ignore
              }
            } else {
              remainingDiffCacheBytes += item.size;
            }
          }
        } catch {
          // ignore
        }
      }

      // 1c. Clean `rewind-undo.json` (UI Undo window is 15m; keep unconsumed <= 1h in auto mode)
      const undoPath = join(dir, 'rewind-undo.json');
      let survivingUndo: UndoRecord[] = [];
      if (existsSync(undoPath)) {
        if (isManual) {
          try {
            rmSync(undoPath, { force: true });
            removedFiles++;
          } catch {
            // ignore
          }
        } else {
          const rawUndo = parseUndoJson(undoPath);
          survivingUndo = rawUndo
            .filter((r) => {
              if (!r || r.consumed || (Number(r.ts) || 0) < now - UNDO_TTL_MS) return false;
              if (isConversationDeleted(r.conversationId, liveSnapshot, {
                activeConvId: activeConversationId,
                entryTs: Number(r.ts) || 0,
                now,
              })) {
                deletedSessionIds.add(String(r.conversationId));
                return false;
              }
              return true;
            })
            .slice(-MAX_UNDO_RECORDS);
          if (survivingUndo.length !== rawUndo.length) {
            if (survivingUndo.length === 0) {
              try { rmSync(undoPath, { force: true }); } catch { /* ignore */ }
            } else {
              atomicWriteJson(undoPath, { version: 1, records: survivingUndo, updatedAt: now });
            }
          }
        }
      }

      // 1d. Merge `rewind-index.jsonl` + legacy `rewind-index.json` (prune deleted sessions + rolling count cap; byte quota applied in Step 2)
      const jsonlPath = join(dir, 'rewind-index.jsonl');
      const legacyJsonPath = join(dir, 'rewind-index.json');
      let survivingEntries: RawIndexEntry[] = [];
      if (isManual) {
        for (const p of [jsonlPath, legacyJsonPath]) {
          if (existsSync(p)) {
            try {
              rmSync(p, { force: true });
              removedFiles++;
            } catch {
              // ignore
            }
          }
        }
      } else {
        const legacyEntries = parseLegacyIndexJson(legacyJsonPath);
        const jsonlEntries = parseIndexJsonl(jsonlPath);
        const mergedById = new Map<string, RawIndexEntry>();
        for (const e of [...legacyEntries, ...jsonlEntries]) {
          mergedById.set(e.id, e);
        }
        const allCount = mergedById.size;
        const aliveEntries: RawIndexEntry[] = [];
        for (const e of mergedById.values()) {
          if (isConversationDeleted(e.conversationId, liveSnapshot, {
            activeConvId: activeConversationId,
            entryTs: Number(e.ts) || 0,
            now,
          })) {
            deletedSessionIds.add(String(e.conversationId));
            continue;
          }
          aliveEntries.push(e);
        }
        survivingEntries = aliveEntries
          .sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0))
          .slice(-MAX_CHECKPOINTS);

        if (existsSync(legacyJsonPath)) {
          try { rmSync(legacyJsonPath, { force: true }); } catch { /* ignore */ }
        }
        if (survivingEntries.length !== allCount || legacyEntries.length > 0) {
          if (survivingEntries.length === 0) {
            try { rmSync(jsonlPath, { force: true }); } catch { /* ignore */ }
          } else {
            atomicWriteText(jsonlPath, survivingEntries.map((e) => JSON.stringify(e)).join('\n') + '\n');
          }
        }
      }

      // 1e. Clear `agent-edits.json` history on manual cleanup, or prune deleted sessions in auto mode
      const editsPath = join(dir, 'agent-edits.json');
      if (existsSync(editsPath)) {
        try {
          const parsed = JSON.parse(readFileSync(editsPath, 'utf-8')) as AgentEditsState | null;
          if (parsed && typeof parsed === 'object') {
            if (isManual) {
              parsed.recentEdits = [];
              parsed.editsByConversation = {};
              parsed.updatedAt = now;
              atomicWriteJson(editsPath, parsed);
            } else if (liveSnapshot) {
              let editsDirty = false;
              const latestTsByConv = new Map<string, number>();
              for (const e of survivingEntries) {
                const cid = String(e?.conversationId || '').trim().toLowerCase();
                const ts = Number(e?.ts) || 0;
                if (cid && ts > (latestTsByConv.get(cid) || 0)) latestTsByConv.set(cid, ts);
              }
              if (parsed.conversationUpdatedAt && typeof parsed.conversationUpdatedAt === 'object') {
                for (const [cidRaw, rawTs] of Object.entries(parsed.conversationUpdatedAt)) {
                  const cid = String(cidRaw || '').trim().toLowerCase();
                  const ts = Number(rawTs) || 0;
                  if (cid && ts > (latestTsByConv.get(cid) || 0)) latestTsByConv.set(cid, ts);
                }
              }
              for (const e of parsed.recentEdits || []) {
                const cid = String(e?.conversationId || '').trim().toLowerCase();
                const ts = Number(e?.ts) || 0;
                if (cid && ts > (latestTsByConv.get(cid) || 0)) latestTsByConv.set(cid, ts);
              }
              if (parsed.editsByConversation && typeof parsed.editsByConversation === 'object') {
                for (const cid of Object.keys(parsed.editsByConversation)) {
                  const entryTs = latestTsByConv.get(cid.toLowerCase()) || 0;
                  if (isConversationDeleted(cid, liveSnapshot, { activeConvId: activeConversationId, entryTs, now })) {
                    delete parsed.editsByConversation[cid];
                    deletedSessionIds.add(cid);
                    editsDirty = true;
                  }
                }
              }
              if (parsed.conversationWorkspaces && typeof parsed.conversationWorkspaces === 'object') {
                for (const cid of Object.keys(parsed.conversationWorkspaces)) {
                  const entryTs = latestTsByConv.get(cid.toLowerCase()) || 0;
                  if (isConversationDeleted(cid, liveSnapshot, { activeConvId: activeConversationId, entryTs, now })) {
                    delete parsed.conversationWorkspaces[cid];
                    deletedSessionIds.add(cid);
                    editsDirty = true;
                  }
                }
              }
              if (parsed.conversationUpdatedAt && typeof parsed.conversationUpdatedAt === 'object') {
                for (const cid of Object.keys(parsed.conversationUpdatedAt)) {
                  const entryTs = latestTsByConv.get(cid.toLowerCase()) || 0;
                  if (isConversationDeleted(cid, liveSnapshot, { activeConvId: activeConversationId, entryTs, now })) {
                    delete parsed.conversationUpdatedAt[cid];
                    deletedSessionIds.add(cid);
                    editsDirty = true;
                  }
                }
              }
              if (Array.isArray(parsed.recentEdits)) {
                const nextRecent = parsed.recentEdits.filter((e) => {
                  const cidKey = String(e?.conversationId || '').trim().toLowerCase();
                  const gone = isConversationDeleted(e?.conversationId, liveSnapshot, {
                    activeConvId: activeConversationId,
                    entryTs: Math.max(Number(e?.ts) || 0, latestTsByConv.get(cidKey) || 0),
                    now,
                  });
                  if (gone && e?.conversationId) deletedSessionIds.add(String(e.conversationId));
                  return !gone;
                });
                if (nextRecent.length !== parsed.recentEdits.length) {
                  parsed.recentEdits = nextRecent;
                  editsDirty = true;
                }
              }
              if (editsDirty) {
                parsed.updatedAt = now;
                atomicWriteJson(editsPath, parsed);
              }
            }
          }
        } catch {
          // ignore
        }
      }

      // 1f. Inventory blob sizes in this dir
      const blobSizes = new Map<string, { size: number; mtimeMs: number }>();
      const blobsDir = join(dir, 'rewind-blobs');
      if (existsSync(blobsDir)) {
        try {
          for (const name of readdirSync(blobsDir)) {
            const p = join(blobsDir, name);
            try {
              const st = lstatSync(p);
              if (st.isSymbolicLink() || !st.isFile()) continue;
              if (name.includes('.tmp.')) {
                if (now - st.mtimeMs > (isManual ? 10_000 : STALE_TMP_MS)) {
                  rmSync(p, { force: true });
                  removedFiles++;
                }
                continue;
              }
              blobSizes.set(name, { size: st.size, mtimeMs: st.mtimeMs });
            } catch {
              // ignore
            }
          }
        } catch {
          // ignore
        }
      }

      dirState.set(dir, {
        survivingEntries,
        survivingUndo,
        blobSizes,
        remainingDiffCacheBytes,
      });
    });
    void locked;
  }

  // Step 2: Global byte-budget enforcement across all locked directories (auto mode) & blob sweep
  const globalBlobSize = new Map<string, number>();
  let totalOverheadBytes = 0;
  for (const [dir, st] of dirState.entries()) {
    totalOverheadBytes += st.remainingDiffCacheBytes;
    for (const metaName of ['rewind-index.jsonl', 'rewind-undo.json', 'agent-edits.json']) {
      totalOverheadBytes += safeFileSize(join(dir, metaName));
    }
    for (const [hash, info] of st.blobSizes.entries()) {
      // Sum physical bytes across all dirs so duplicate copies in separate dirs are accurately accounted for
      globalBlobSize.set(hash, (globalBlobSize.get(hash) || 0) + info.size);
    }
  }

  const keepHashes = new Set<string>();
  let usedBytes = totalOverheadBytes;

  if (!isManual) {
    // Always protect active unconsumed Undo blobs (<1h) first
    for (const st of dirState.values()) {
      for (const rec of st.survivingUndo) {
        for (const f of rec?.files || []) {
          if (f?.blobHash && !keepHashes.has(f.blobHash)) {
            keepHashes.add(f.blobHash);
            usedBytes += globalBlobSize.get(f.blobHash) || 0;
          }
        }
      }
    }

    // Rank all surviving checkpoints across dirs from NEWEST to OLDEST and admit within `maxBytes`
    const allTaggedEntries: Array<{ dir: string; entry: RawIndexEntry }> = [];
    for (const [dir, st] of dirState.entries()) {
      for (const e of st.survivingEntries) {
        allTaggedEntries.push({ dir, entry: e });
      }
    }
    allTaggedEntries.sort((a, b) => (Number(b.entry.ts) || 0) - (Number(a.entry.ts) || 0));

    const keptIdsByDir = new Map<string, Set<string>>();
    for (const dir of dirState.keys()) keptIdsByDir.set(dir, new Set());

    let budgetExhausted = false;
    for (const { dir, entry } of allTaggedEntries) {
      if (budgetExhausted) continue;
      const h = entry.blobHash;
      const marginalBytes = h && !keepHashes.has(h) ? (globalBlobSize.get(h) ?? (Number(entry.size) || 0)) : 0;
      if (marginalBytes > 0 && usedBytes + marginalBytes > maxBytes) {
        // Strict dashcam FIFO cutoff: once budget is reached, evict this and all older checkpoints
        budgetExhausted = true;
        continue;
      }
      if (h) keepHashes.add(h);
      usedBytes += marginalBytes;
      keptIdsByDir.get(dir)?.add(entry.id);
    }

    // Rewrite any dir's `rewind-index.jsonl` if budget eviction dropped entries, then sweep unreferenced blobs
    for (const [dir, st] of dirState.entries()) {
      await withDirLock(dir, { waitMs: 100 }, async () => {
        const jsonlPath = join(dir, 'rewind-index.jsonl');
        const undoPath = join(dir, 'rewind-undo.json');
        const keptIds = keptIdsByDir.get(dir);

        // Always re-read BOTH index and undo inside the lock so any concurrent writes during Step 1->2 are preserved!
        const currentLines = parseIndexJsonl(jsonlPath);
        if (keptIds && keptIds.size < st.survivingEntries.length) {
          const pruned = currentLines.filter((e) => keptIds.has(e.id) || (Number(e.ts) || 0) >= now);
          for (const e of pruned) {
            if (e?.blobHash) keepHashes.add(e.blobHash);
          }
          if (pruned.length === 0) {
            try { rmSync(jsonlPath, { force: true }); } catch { /* ignore */ }
          } else {
            atomicWriteText(jsonlPath, pruned.map((e) => JSON.stringify(e)).join('\n') + '\n');
          }
        } else {
          for (const e of currentLines) {
            if (e?.blobHash) keepHashes.add(e.blobHash);
          }
        }
        for (const rec of parseUndoJson(undoPath)) {
          if (!rec.consumed) {
            for (const f of rec.files || []) {
              if (f?.blobHash) keepHashes.add(f.blobHash);
            }
          }
        }

        const blobsDir = join(dir, 'rewind-blobs');
        if (existsSync(blobsDir)) {
          for (const [hash, info] of st.blobSizes.entries()) {
            if (keepHashes.has(hash)) continue;
            // Re-stat mtimeMs in case a deduplicating writer refreshed mtime via utimesSync!
            let curMtime = info.mtimeMs;
            try {
              curMtime = lstatSync(join(blobsDir, hash)).mtimeMs;
            } catch {
              continue;
            }
            // Always honor BLOB_GC_GRACE_MS & refreshed mtimeMs so concurrent writers never lose a live blob!
            if (now - curMtime < BLOB_GC_GRACE_MS || curMtime > info.mtimeMs) continue;
            try {
              rmSync(join(blobsDir, hash), { force: true });
              removedFiles++;
            } catch {
              // ignore
            }
          }
        }
        try {
          writeFileSync(join(dir, '.last-gc'), String(now), { encoding: 'utf-8', mode: 0o600 });
        } catch {
          // ignore
        }
      });
    }
  } else {
    // Manual mode: sweep ALL non-temp blobs except any brand-new checkpoint/undo written concurrently (`ts >= now`)!
    for (const [dir, st] of dirState.entries()) {
      await withDirLock(dir, { waitMs: 200 }, async () => {
        const concurrentKeep = new Set<string>();
        for (const e of parseIndexJsonl(join(dir, 'rewind-index.jsonl'))) {
          if (e?.blobHash) concurrentKeep.add(e.blobHash);
        }
        for (const rec of parseUndoJson(join(dir, 'rewind-undo.json'))) {
          for (const f of rec?.files || []) {
            if (f?.blobHash) concurrentKeep.add(f.blobHash);
          }
        }
        const blobsDir = join(dir, 'rewind-blobs');
        if (existsSync(blobsDir)) {
          for (const hash of st.blobSizes.keys()) {
            if (concurrentKeep.has(hash)) continue;
            try {
              rmSync(join(blobsDir, hash), { force: true });
              removedFiles++;
            } catch {
              // ignore
            }
          }
        }
        try {
          writeFileSync(join(dir, '.last-gc'), String(now), { encoding: 'utf-8', mode: 0o600 });
        } catch {
          // ignore
        }
      });
    }
  }

  for (const cid of deletedSessionIds) {
    invalidateTranscriptCache(cid);
  }
  invalidateRewindCaches();
  const after = getStorageStats();

  return {
    ok: true,
    mode,
    beforeBytes: before.totalBytes,
    afterBytes: after.totalBytes,
    freedBytes: Math.max(0, before.totalBytes - after.totalBytes),
    removedFiles,
    prunedSessions: deletedSessionIds.size,
    stats: after,
  };
}
