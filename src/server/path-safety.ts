import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

const realpathNative = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;

export function isStrictSubpath(rel: string): boolean {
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
 * Resolves symlinks AND on-disk canonical casing (macOS/Windows realpathSync.native) on the deepest
 * existing ancestor of `targetPath` so paths match consistently across case-insensitive FS & symlinks.
 */
export function canonicalizePath(targetPath: string): string {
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

export interface ResolvePathOptions {
  allowMissing?: boolean;
  resolveLeafSymlink?: boolean;
}

export type ResolvePathResult =
  | {
      ok: true;
      rootDir: string;
      absPath: string;
      relPath: string;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Validates that `relOrAbsPath` resolves strictly inside `rootDir` (never equal to rootDir itself,
 * never escaping via `..` or symlinks, and never containing null bytes).
 * When `resolveLeafSymlink` is false, parent directories are canonicalized while keeping the leaf
 * filename intact (useful for Git pathspecs of tracked in-repo symlinks).
 */
export function resolvePathInsideRoot(
  rootDir: string,
  relOrAbsPath: string,
  { allowMissing = false, resolveLeafSymlink = true }: ResolvePathOptions = {},
): ResolvePathResult {
  if (!rootDir || typeof rootDir !== 'string' || rootDir.includes('\0')) {
    return { ok: false, error: '无效的工作区路径' };
  }
  if (!relOrAbsPath || typeof relOrAbsPath !== 'string' || relOrAbsPath.includes('\0')) {
    return { ok: false, error: '无效的文件路径' };
  }

  const realRoot = canonicalizePath(rootDir);
  const candidate = isAbsolute(relOrAbsPath)
    ? resolve(relOrAbsPath)
    : resolve(realRoot, relOrAbsPath);

  let realTarget: string;
  if (resolveLeafSymlink) {
    realTarget = canonicalizePath(candidate);
  } else {
    const parentReal = canonicalizePath(dirname(candidate));
    const leaf = basename(candidate);
    realTarget = leaf ? join(parentReal, leaf) : parentReal;
  }

  const rel = relative(realRoot, realTarget);
  if (!isStrictSubpath(rel)) {
    return { ok: false, error: '路径越界：目标文件不在当前工作区内' };
  }

  if (!allowMissing && !existsSync(realTarget)) {
    return { ok: false, error: `文件不存在: ${rel}` };
  }

  return {
    ok: true,
    rootDir: realRoot,
    absPath: realTarget,
    relPath: rel.replace(/\\/g, '/'),
  };
}
