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
import { dirname, join } from 'node:path';
import { getAllDataDirs, loadPrefs } from './prefs-store.mjs';
import { invalidateRewindCaches } from './rewind-engine.mjs';

const HOUR_MS = 60 * 60 * 1000;
const DIFF_CACHE_TTL_MS = 6 * HOUR_MS;
const UNDO_TTL_MS = 1 * HOUR_MS;
const BLOB_GC_GRACE_MS = 120 * 1000;
const STALE_TMP_MS = 5 * 60 * 1000;
const STALE_LOCK_MS = 30 * 1000;
const MAX_CHECKPOINTS = 2000;
const MAX_UNDO_RECORDS = 15;

function atomicWriteText(filePath, content) {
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

function atomicWriteJson(filePath, obj) {
  atomicWriteText(filePath, JSON.stringify(obj, null, 2) + '\n');
}

function tryAcquireLock(lockFile) {
  try {
    return openSync(lockFile, 'wx', 0o600);
  } catch (err) {
    if (err?.code === 'EEXIST') {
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

async function withDirLock(dir, { waitMs = 0 } = {}, fn) {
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

function safeFileSize(filePath) {
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return 0;
    return lst.size;
  } catch {
    return 0;
  }
}

function parseIndexJsonl(filePath) {
  if (!existsSync(filePath)) return [];
  const out = [];
  try {
    const lines = readFileSync(filePath, 'utf-8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed.id === 'string' && typeof parsed.absPath === 'string') {
          out.push(parsed);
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

function parseLegacyIndexJson(filePath) {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (parsed && Array.isArray(parsed.entries)) {
      return parsed.entries.filter((e) => e && typeof e.id === 'string' && typeof e.absPath === 'string');
    }
  } catch {
    // ignore
  }
  return [];
}

function parseUndoJson(filePath) {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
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
export function getStorageStats() {
  const prefs = loadPrefs();
  const maxStorageMb = prefs.maxStorageMb || 64;
  const maxBytes = maxStorageMb * 1024 * 1024;
  const dirs = getAllDataDirs();

  let blobCount = 0;
  let blobBytes = 0;
  let diffCacheCount = 0;
  let diffCacheBytes = 0;
  let metaBytes = 0;
  const checkpointIds = new Set();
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
          const sz = safeFileSize(join(diffCacheDir, name));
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

/**
 * Rolling storage cap janitor & 1-click manual cache cleaner.
 * - `mode: 'auto'`: enforces `maxStorageMb` hard byte quota via newest-first FIFO rolling eviction
 *   (keeping snapshots indefinitely as long as usage <= `maxStorageMb`), while silently sweeping
 *   temporary IDE diff-cache files (>6h), consumed/expired Undo backups (>1h), and stale `.tmp.*` files.
 * - `mode: 'manual'`: clears all snapshots, Undo backups, diff-cache files, and edit history while preserving `prefs.json`.
 */
export async function runStorageCleanup({ mode = 'auto' } = {}) {
  const isManual = mode === 'manual';
  const before = getStorageStats();
  const prefs = loadPrefs();
  const maxBytes = (prefs.maxStorageMb || 64) * 1024 * 1024;
  const now = Date.now();

  const dirs = getAllDataDirs();
  let removedFiles = 0;

  // Step 1: Acquire per-dir locks and clean local metadata, diff-cache, and stale temp files
  const lockedDirs = [];
  const dirState = new Map(); // dir -> { survivingEntries, survivingUndo, blobSizes, remainingDiffCacheBytes }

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
          const dcEntries = [];
          for (const name of readdirSync(diffCacheDir)) {
            const p = join(diffCacheDir, name);
            try {
              const st = lstatSync(p);
              if (st.isSymbolicLink() || !st.isFile()) continue;
              if (isManual || now - st.mtimeMs > DIFF_CACHE_TTL_MS) {
                rmSync(p, { force: true });
                removedFiles++;
              } else {
                dcEntries.push({ p, mtimeMs: st.mtimeMs, size: st.size });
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
                rmSync(item.p, { force: true });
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
      let survivingUndo = [];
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
            .filter((r) => !r.consumed && (Number(r.ts) || 0) >= now - UNDO_TTL_MS)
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

      // 1d. Merge `rewind-index.jsonl` + legacy `rewind-index.json` (rolling count cap only; byte quota applied in Step 2)
      const jsonlPath = join(dir, 'rewind-index.jsonl');
      const legacyJsonPath = join(dir, 'rewind-index.json');
      let survivingEntries = [];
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
        const mergedById = new Map();
        for (const e of [...legacyEntries, ...jsonlEntries]) {
          mergedById.set(e.id, e);
        }
        const allCount = mergedById.size;
        survivingEntries = [...mergedById.values()]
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

      // 1e. Clear `agent-edits.json` history on manual cleanup
      const editsPath = join(dir, 'agent-edits.json');
      if (isManual && existsSync(editsPath)) {
        try {
          const parsed = JSON.parse(readFileSync(editsPath, 'utf-8'));
          if (parsed && typeof parsed === 'object') {
            parsed.recentEdits = [];
            parsed.editsByConversation = {};
            parsed.updatedAt = now;
            atomicWriteJson(editsPath, parsed);
          }
        } catch {
          // ignore
        }
      }

      // 1f. Inventory blob sizes in this dir
      const blobSizes = new Map(); // name -> { size, mtimeMs }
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
  const globalBlobSize = new Map();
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

  const keepHashes = new Set();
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
    const allTaggedEntries = [];
    for (const [dir, st] of dirState.entries()) {
      for (const e of st.survivingEntries) {
        allTaggedEntries.push({ dir, entry: e });
      }
    }
    allTaggedEntries.sort((a, b) => (Number(b.entry.ts) || 0) - (Number(a.entry.ts) || 0));

    const keptIdsByDir = new Map();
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
      keptIdsByDir.get(dir).add(entry.id);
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
            if (now - curMtime < BLOB_GC_GRACE_MS) continue;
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
        const concurrentKeep = new Set();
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

  invalidateRewindCaches();
  const after = getStorageStats();

  return {
    ok: true,
    mode,
    beforeBytes: before.totalBytes,
    afterBytes: after.totalBytes,
    freedBytes: Math.max(0, before.totalBytes - after.totalBytes),
    removedFiles,
    stats: after,
  };
}
