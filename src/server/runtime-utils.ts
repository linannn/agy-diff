import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { canonicalizePath } from './path-safety.ts';

const DEFAULT_STALE_LOCK_MS = 30 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LiveSessionsSnapshot {
  liveIds: Set<string>;
}

export function resolveFallbackDataDir(): string {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(base, 'agy-diff');
  }
  const cacheHome = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(cacheHome, 'agy-diff');
}

export function isExistingDirectory(dirPath: string): boolean {
  if (!dirPath || typeof dirPath !== 'string' || dirPath.includes('\0')) return false;
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function atomicWriteText(filePath: string, content: string): void {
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

export function atomicWriteJson(filePath: string, obj: unknown): void {
  atomicWriteText(filePath, JSON.stringify(obj, null, 2) + '\n');
}

/**
 * Acquires an exclusive lock file via `O_CREAT | O_EXCL` (`'wx'`).
 * Stale-lock recovery renames the lock away before unlinking and checks inode identity on POSIX release
 * so two racing processes do not unlink each other's freshly created lock file.
 */
export function tryAcquireExclusiveLock(lockFile: string, staleLockMs = DEFAULT_STALE_LOCK_MS): number | null {
  try {
    return openSync(lockFile, 'wx', 0o600);
  } catch (err: unknown) {
    const e = err as { code?: string };
    if (e?.code !== 'EEXIST') return null;
    try {
      const st = statSync(lockFile);
      if (Date.now() - st.mtimeMs <= staleLockMs) return null;
      const staleTmp = `${lockFile}.stale.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`;
      renameSync(lockFile, staleTmp);
      // Verify the renamed file was still stale (guards against rare race where a live lock replaced it before rename)
      let renamedFresh = false;
      try {
        const renamedSt = statSync(staleTmp);
        if (Date.now() - renamedSt.mtimeMs <= staleLockMs) renamedFresh = true;
      } catch {
        // ignore
      }
      if (renamedFresh) {
        try { renameSync(staleTmp, lockFile); } catch { /* ignore */ }
        return null;
      }
      try { rmSync(staleTmp, { force: true }); } catch { /* ignore */ }
      return openSync(lockFile, 'wx', 0o600);
    } catch {
      return null;
    }
  }
}

export function releaseExclusiveLock(fd: number, lockFile: string): void {
  let shouldUnlink = true;
  if (process.platform !== 'win32') {
    try {
      const fdSt = fstatSync(fd);
      const pathSt = statSync(lockFile);
      if (fdSt.ino !== pathSt.ino || fdSt.dev !== pathSt.dev) {
        shouldUnlink = false;
      }
    } catch {
      shouldUnlink = false;
    }
  }
  try { closeSync(fd); } catch { /* ignore */ }
  if (shouldUnlink) {
    try { rmSync(lockFile, { force: true }); } catch { /* ignore */ }
  }
}

export async function withAsyncDirLock(
  dir: string,
  { waitMs = 0, staleLockMs = DEFAULT_STALE_LOCK_MS }: { waitMs?: number; staleLockMs?: number } = {},
  fn: () => Promise<void> | void,
): Promise<boolean> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockFile = join(dir, '.rewind-gc.lock');
  const deadline = Date.now() + waitMs;
  let fd = tryAcquireExclusiveLock(lockFile, staleLockMs);
  while (fd === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    fd = tryAcquireExclusiveLock(lockFile, staleLockMs);
  }
  if (fd === null) return false;
  try {
    await fn();
    return true;
  } finally {
    releaseExclusiveLock(fd, lockFile);
  }
}

/**
 * Discovers Antigravity AppData roots (`~/.gemini/antigravity*`, host env vars, and plugin/sidecar parents).
 * When an explicit `ANTIGRAVITY_APP_DATA_DIR` is set AND none of `targetDataDirs` is the shared fallback cache,
 * restricts results to explicit/derived host stores so isolated tests/hosts never cross-pollinate.
 */
export function discoverSessionAppDataDirs(targetDataDirs: string[] = []): string[] {
  const explicit = String(process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  const candidates: string[] = [];
  if (explicit) candidates.push(explicit);

  const fallbackCanon = canonicalizePath(resolveFallbackDataDir());
  let includesSharedFallback = targetDataDirs.length === 0;

  for (const dataDir of targetDataDirs) {
    if (!dataDir) continue;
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

  const execData = String(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '').trim();
  if (execData) {
    for (let d = execData; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        candidates.push(dirname(d));
        break;
      }
    }
  }

  if (explicit && !includesSharedFallback) {
    return [...new Set(candidates.filter(Boolean))];
  }

  for (const name of ['antigravity', 'antigravity-cli', 'antigravity-ide']) {
    candidates.push(join(homedir(), '.gemini', name));
  }
  return [...new Set(candidates.filter(Boolean))];
}

export function buildLiveSessionsSnapshot(targetDataDirs: string[] = []): LiveSessionsSnapshot | null {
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
