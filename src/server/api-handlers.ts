import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import type { RewindResult, SingleFileDiffResult } from '../shared/types.ts';
import { getSingleFileDiff } from './diff-engine.ts';
import { rewindChanges } from './rewind-engine.ts';
import { getSessionSingleFileDiff, getTurnSingleFileDiff } from './transcript-tracker.ts';
import { isDirectMemberOfRoot } from './worktree-discovery.ts';

export interface RouteErrorResult {
  status: 400 | 403 | 404 | 500;
  body: { ok: false; error: string };
}

export type RouteDispatchResult<T> =
  | { status: 200; body: T }
  | RouteErrorResult;

export async function handleFileDiffRequest(
  data: Record<string, unknown>,
  defaultConvId = '',
): Promise<RouteDispatchResult<SingleFileDiffResult>> {
  const workspace = String(data.workspace || '').trim();
  const anchor = String(data.anchor || '').trim();
  // Preserve leading/trailing spaces in filenames (only reject empty/whitespace-only inputs)
  const relPath = typeof data.path === 'string' ? data.path : '';
  const oldPath = typeof data.oldPath === 'string' ? data.oldPath : '';
  const scope = String(data.scope || 'git').trim();
  const convId = String(data.conversationId || defaultConvId || '').trim();
  const turnParam = data.turn ? Number(data.turn) : null;
  const full = data.full === '1' || data.full === 'true';

  if (!workspace || !relPath || !relPath.trim()) {
    return { status: 400, body: { ok: false, error: '缺少 workspace 或 path 参数' } };
  }

  if (scope === 'turn') {
    if (!convId) {
      return { status: 200, body: { ok: false, error: '当前环境无会话 ID，无法加载本轮文件差异' } };
    }
    const turnDiff = await getTurnSingleFileDiff(convId, workspace, relPath, turnParam, {
      full,
      fallbackCwd: anchor || workspace,
    });
    if (turnDiff) return { status: 200, body: turnDiff };
    return { status: 200, body: { ok: false, error: '当前轮次无此文件的文本差异记录' } };
  }

  const gitResult = await getSingleFileDiff(workspace, relPath, { full, oldPath });

  // Block traversal / invalid path BEFORE any session fallback!
  if (!gitResult.ok && /路径越界|无效/.test(gitResult.error || '')) {
    return { status: 400, body: { ok: false, error: gitResult.error || '路径越界' } };
  }

  if (scope === 'session' && convId && (!gitResult.ok || (!gitResult.hunks?.length && !gitResult.hasGitDiff))) {
    const sessionDiff = await getSessionSingleFileDiff(convId, workspace, relPath, {
      full,
      fallbackCwd: anchor || workspace,
    });
    if (sessionDiff) return { status: 200, body: sessionDiff };
  }

  return { status: 200, body: gitResult };
}

export async function handleRewindRequest(
  data: Record<string, unknown>,
  defaultConvId = '',
): Promise<RouteDispatchResult<RewindResult>> {
  const workspace = String(data.workspace || '').trim();
  if (!workspace) {
    return { status: 400, body: { ok: false, error: '缺少 workspace 参数' } };
  }
  const anchor = String(data.anchor || '').trim();
  const convId = String(data.conversationId || defaultConvId || '').trim();
  const res = await rewindChanges({
    workspace,
    scope: String(data.scope || 'turn').trim(),
    conversationId: convId,
    turnNumber: data.turnNumber ? Number(data.turnNumber) : null,
    relPath: typeof data.relPath === 'string' ? data.relPath : '',
    fallbackCwd: anchor || workspace,
  });
  return { status: 200, body: res };
}

/**
 * Compact SHA-1 stat digest for non-Git workspaces so ETag polling and frontend
 * fileDiffCache invalidate when displayed files are edited or deleted on disk,
 * without growing the query string with raw paths.
 */
export function computeNonGitFilesSig(paths: Iterable<string>, scopeRoot = ''): string {
  const filtered: string[] = [];
  for (const p of paths) {
    if (!p) continue;
    if (scopeRoot && !isDirectMemberOfRoot(scopeRoot, p)) continue;
    filtered.push(p);
  }
  if (filtered.length === 0) return '';
  const hash = createHash('sha1');
  for (const p of filtered.sort().slice(0, 200)) {
    hash.update(p);
    hash.update('\0');
    try {
      const lst = lstatSync(p);
      hash.update(`1:${lst.size}:${Math.trunc(lst.mtimeMs)}\n`);
    } catch {
      hash.update('0\n');
    }
  }
  return hash.digest('hex').slice(0, 16);
}
