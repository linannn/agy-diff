import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { isGeneratedPath, isUntrackedRenameSource, parseStatusMapZ } from './diff-engine.ts';
import { canonicalizePath, isStrictSubpath, resolvePathInsideRoot } from './path-safety.ts';
import { loadAgentEditsState } from './prefs-store.ts';
import {
  computeFirstOpEndMs,
  computeTurnWindow,
  findEarliestCheckpointForTurn,
  isGitInternalPath,
  loadRewindIndex,
  readBlobVerified,
  resolveGitTopLevel,
  type RewindCheckpointEntry,
} from './rewind-engine.ts';
import {
  getConversationEditedPaths,
  parseConversationTurns,
  type TranscriptEditOp,
  type TranscriptOp,
  type TranscriptWriteOp,
} from './transcript-tracker.ts';
import { isDirectMemberOfRoot, listDirectNestedWorktreePrefixesSync } from './worktree-discovery.ts';

const execFileAsync = promisify(execFile);
const ALLOWED_SCOPES = new Set(['turn', 'git', 'session']);
const MAX_EXTERNAL_DIFF_BYTES = 5 * 1024 * 1024;
const MAX_BATCH_DIFF_FILES = 80;

type ForwardOpInput = Omit<Partial<TranscriptEditOp>, 'tool'> & Omit<Partial<TranscriptWriteOp>, 'tool'> & {
  tool?: string;
  startLine?: number;
};

function isCreateOpKind(op: ForwardOpInput | null | undefined): boolean {
  return op?.tool === 'write_file' || op?.tool === 'apply_edits_create';
}

function isEditOpKind(op: ForwardOpInput | null | undefined): boolean {
  return op?.tool === 'edit_file' || op?.tool === 'apply_edits_hunk';
}

function normalizeForLineEnding(str: unknown, useCrlf: boolean): string {
  const s = String(str ?? '');
  return useCrlf ? s.replace(/\r?\n/g, '\r\n') : s.replace(/\r\n/g, '\n');
}

function findBestTargetIndex(text: string, tgtNorm: string, startLine = 0): number {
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

export type TextPatchResult =
  | { ok: true; existed: boolean; text: string }
  | { ok: false };

/**
 * Forward-applies an ordered list of transcript edit operations onto `initialText`
 * to reconstruct the exact post-turn text state for historical turn diff viewing.
 */
export function applyForwardOpsToText(
  initialText: string,
  ops: ForwardOpInput[] = [],
  initialExisted = true,
): TextPatchResult {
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

function reversePatchTextOps(initialText: string, ops: ForwardOpInput[] = []): TextPatchResult {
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

function synthesizeOpsBeforeAfter(ops: TranscriptOp[] = []): {
  beforeExisted: boolean;
  beforeBuf: Buffer;
  afterExisted: boolean;
  afterBuf: Buffer;
} {
  const beforeParts: string[] = [];
  const afterParts: string[] = [];
  let hasBefore = false;
  let hasAfter = false;

  for (const op of ops) {
    if (op.tool === 'write_file' || op.tool === 'apply_edits_create') {
      const content = String(op.content ?? '');
      if (op.overwrite || op.append) {
        beforeParts.push('// (previous file content unavailable without snapshot)');
        hasBefore = true;
      }
      afterParts.push(content);
      hasAfter = true;
    } else if (op.tool === 'edit_file' || op.tool === 'apply_edits_hunk') {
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

type LiveDiskResult =
  | { ok: true; existed: boolean; buf: Buffer }
  | { ok: false; error: string };

function readLiveDiskBuffer(absPath: string): LiveDiskResult {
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
    return { ok: false, error: err instanceof Error ? err.message : '读取文件失败' };
  }
}

type HeadReadResult =
  | { status: 'found'; buf: Buffer; matchedRel: string }
  | { status: 'missing' }
  | { status: 'error'; error: string };

async function readHeadCandidatesBuffer(gitRoot: string, relCandidates: string[] = []): Promise<HeadReadResult> {
  if (!gitRoot) return { status: 'missing' };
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
      return { status: 'found', buf: stdout, matchedRel: gitRel };
    } catch (err: unknown) {
      const e = err as { code?: string | number; killed?: boolean; stderr?: Buffer | string; message?: string };
      const msg = String(e?.message || '');
      if (e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || e?.code === 'ERR_CHILD_PROCESS_STDOUT_MAXBUFFER' || /maxBuffer/i.test(msg)) {
        return { status: 'error', error: `Git HEAD 版本超过 10 MB 对比上限: ${gitRel}` };
      }
      if (e?.killed || e?.code === 'ETIMEDOUT') {
        return { status: 'error', error: `读取 Git HEAD 内容超时: ${gitRel}` };
      }
      const stderr = Buffer.isBuffer(e?.stderr) ? e.stderr.toString('utf-8') : String(e?.stderr || e?.message || '');
      if (/exists on disk, but not in|does not exist in|Not a valid object name|unknown revision|bad revision|ambiguous argument 'HEAD'|invalid object name/i.test(stderr)) {
        continue;
      }
      return { status: 'error', error: `读取 Git HEAD 内容失败: ${stderr.trim().slice(0, 140) || '未知错误'}` };
    }
  }
  return { status: 'missing' };
}

type StagedReadResult =
  | { status: 'found'; buf: Buffer; matchedRel: string }
  | { status: 'absent' }
  | { status: 'unsupported' }
  | { status: 'error'; error: string };

type StagedIndexLookupResult =
  | { status: 'found'; mode: string; oid: string }
  | { status: 'absent' }
  | { status: 'unsupported' }
  | { status: 'error'; error: string };

async function lookupStagedIndexEntry(gitRoot: string, gitRel: string): Promise<StagedIndexLookupResult> {
  if (!gitRoot || !gitRel) return { status: 'unsupported' };
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--no-optional-locks', '--literal-pathspecs', 'ls-files', '--stage', '-z', '--', gitRel],
      { cwd: gitRoot, encoding: 'utf-8', maxBuffer: 256 * 1024, timeout: 3000 },
    );
    const records = stdout.split('\0').filter(Boolean);
    const matched: Array<{ mode: string; oid: string; stage: string }> = [];
    for (const rec of records) {
      const m = /^(\d{6}) ([0-9a-f]{40,64}) (\d+)\t([\s\S]*)$/.exec(rec);
      if (m && m[4] === gitRel) {
        matched.push({ mode: m[1], oid: m[2], stage: m[3] });
      }
    }
    if (matched.length === 0) {
      return { status: 'absent' };
    }
    if (matched.length !== 1 || matched[0].stage !== '0') {
      return { status: 'unsupported' };
    }
    if (matched[0].mode === '120000' || matched[0].mode === '160000') {
      return { status: 'unsupported' };
    }
    return { status: 'found', mode: matched[0].mode, oid: matched[0].oid };
  } catch (err: unknown) {
    const e = err as { stderr?: string; message?: string };
    return { status: 'error', error: `读取 Git 暂存区状态失败: ${String(e?.stderr || e?.message || '未知错误').trim().slice(0, 140)}` };
  }
}

async function readStagedIndexBuffer(gitRoot: string, gitRel: string): Promise<StagedReadResult> {
  const entry = await lookupStagedIndexEntry(gitRoot, gitRel);
  if (entry.status !== 'found') {
    return entry;
  }
  const blobOid = entry.oid;

  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--literal-pathspecs', 'cat-file', 'blob', blobOid],
      {
        cwd: gitRoot,
        encoding: 'buffer',
        maxBuffer: 10 * 1024 * 1024,
        timeout: 5000,
      },
    );
    return { status: 'found', buf: stdout, matchedRel: gitRel };
  } catch (err: unknown) {
    const e = err as { code?: string | number; killed?: boolean; stderr?: Buffer | string; message?: string };
    const msg = String(e?.message || '');
    if (e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || e?.code === 'ERR_CHILD_PROCESS_STDOUT_MAXBUFFER' || /maxBuffer/i.test(msg)) {
      return { status: 'error', error: `Git 暂存区版本超过 10 MB 对比上限: ${gitRel}` };
    }
    if (e?.killed || e?.code === 'ETIMEDOUT') {
      return { status: 'error', error: `读取 Git 暂存区内容超时: ${gitRel}` };
    }
    const stderr = Buffer.isBuffer(e?.stderr) ? e.stderr.toString('utf-8') : String(e?.stderr || e?.message || '');
    return { status: 'error', error: `读取 Git 暂存区内容失败: ${stderr.trim().slice(0, 140) || '未知错误'}` };
  }
}

async function hasGitPathStatus(gitRoot: string, gitRel: string): Promise<boolean | null> {
  if (!gitRoot || !gitRel) return null;
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall', '--', gitRel],
      { cwd: gitRoot, encoding: 'utf-8', maxBuffer: 256 * 1024, timeout: 3000 },
    );
    return stdout.length > 0;
  } catch {
    return null;
  }
}

type GitBaselineResult =
  | { kind: 'error'; error: string }
  | { kind: 'missing' }
  | { kind: 'diff'; snapshot: ResolvedFileSnapshot }
  | { kind: 'clean'; snapshot: ResolvedFileSnapshot };

async function resolveGitBaseline({
  gitRoot,
  baseRoot,
  safeRel,
  absPath,
  headCandidates,
  disk,
  normScope,
}: {
  gitRoot: string;
  baseRoot: string;
  safeRel: string;
  absPath: string;
  headCandidates: string[];
  disk: { existed: boolean; buf: Buffer };
  normScope: string;
}): Promise<GitBaselineResult> {
  const headRes = await readHeadCandidatesBuffer(gitRoot, headCandidates);
  if (headRes.status === 'error') {
    return { kind: 'error', error: headRes.error };
  }
  const beforeExisted = headRes.status === 'found';
  const beforeBuf = headRes.status === 'found' ? headRes.buf : Buffer.alloc(0);
  const beforeRelPath = headRes.status === 'found' ? headRes.matchedRel : safeRel;
  const worktreeMatchesHead = beforeExisted === disk.existed
    && (!beforeExisted || beforeBuf.equals(disk.buf));

  const makeStagedDeletedSnapshot = (): ResolvedFileSnapshot => ({
    ok: true,
    repoRoot: baseRoot,
    relPath: safeRel,
    beforeRelPath,
    absPath,
    beforeExisted,
    beforeBuf,
    afterExisted: false,
    afterBuf: Buffer.alloc(0),
    canUseLiveRightFile: false,
    scope: normScope,
    turnNumber: null,
    leftTag: 'HEAD',
    rightTag: 'STAGED-DELETED',
    source: 'git-staged',
  });

  const makeUntrackedWorktreeSnapshot = (): ResolvedFileSnapshot => ({
    ok: true,
    repoRoot: baseRoot,
    relPath: safeRel,
    beforeRelPath: safeRel,
    absPath,
    beforeExisted: false,
    beforeBuf: Buffer.alloc(0),
    afterExisted: true,
    afterBuf: disk.buf,
    canUseLiveRightFile: true,
    scope: normScope,
    turnNumber: null,
    leftTag: 'EMPTY',
    rightTag: 'WORKTREE',
    source: 'git-head',
  });

  if (!worktreeMatchesHead) {
    // Staged deletion (`git rm --cached`) with a modified local copy (e.g. newly `.gitignore`d config):
    // keep external single-file & batch diffs aligned with `git diff HEAD` instead of leaking local edits,
    // except when the old path is a staged rename source with a newly created untracked (`??`) file on disk.
    if (gitRoot && beforeExisted && disk.existed && beforeRelPath === safeRel) {
      const indexRes = await lookupStagedIndexEntry(gitRoot, safeRel);
      if (indexRes.status === 'error') {
        return { kind: 'error', error: indexRes.error };
      }
      if (indexRes.status === 'absent') {
        if (await isUntrackedRenameSource(gitRoot, safeRel)) {
          return { kind: 'diff', snapshot: makeUntrackedWorktreeSnapshot() };
        }
        return { kind: 'diff', snapshot: makeStagedDeletedSnapshot() };
      }
    }
    const snapshot: ResolvedFileSnapshot = {
      ok: true,
      repoRoot: baseRoot,
      relPath: safeRel,
      beforeRelPath,
      absPath,
      beforeExisted,
      beforeBuf,
      afterExisted: disk.existed,
      afterBuf: disk.buf,
      canUseLiveRightFile: disk.existed,
      scope: normScope,
      turnNumber: null,
      leftTag: beforeExisted ? 'HEAD' : 'EMPTY',
      rightTag: disk.existed ? 'WORKTREE' : 'DELETED',
      source: 'git-head',
    };
    // In session scope, distinguish `.gitignore`d local files (not reported by Git status -> fall back
    // to session snapshot/reverse-patch) from actual Git untracked new files (`??`).
    if (normScope === 'session' && gitRoot && !beforeExisted && disk.existed) {
      const inGitStatus = await hasGitPathStatus(gitRoot, safeRel);
      if (inGitStatus === false) {
        return { kind: 'clean', snapshot };
      }
    }
    return { kind: 'diff', snapshot };
  }

  // Working-tree matches HEAD (`MM` net-zero, `AD` staged-then-deleted, or clean file): check staged index
  if (gitRoot) {
    const stagedRes = await readStagedIndexBuffer(gitRoot, safeRel);
    if (stagedRes.status === 'error') {
      return { kind: 'error', error: stagedRes.error };
    }
    if (stagedRes.status === 'found' && (!beforeExisted || !beforeBuf.equals(stagedRes.buf))) {
      return {
        kind: 'diff',
        snapshot: {
          ok: true,
          repoRoot: baseRoot,
          relPath: safeRel,
          beforeRelPath,
          absPath,
          beforeExisted,
          beforeBuf,
          afterExisted: true,
          afterBuf: stagedRes.buf,
          canUseLiveRightFile: false,
          scope: normScope,
          turnNumber: null,
          leftTag: beforeExisted ? 'HEAD' : 'EMPTY',
          rightTag: 'STAGED',
          source: 'git-staged',
        },
      };
    }
    if (stagedRes.status === 'absent' && beforeExisted && disk.existed) {
      if (beforeRelPath === safeRel && await isUntrackedRenameSource(gitRoot, safeRel)) {
        return { kind: 'diff', snapshot: makeUntrackedWorktreeSnapshot() };
      }
      return { kind: 'diff', snapshot: makeStagedDeletedSnapshot() };
    }
  }

  if (!disk.existed && !beforeExisted) {
    return { kind: 'missing' };
  }

  const cleanSnapshot: ResolvedFileSnapshot = {
    ok: true,
    repoRoot: baseRoot,
    relPath: safeRel,
    beforeRelPath,
    absPath,
    beforeExisted,
    beforeBuf,
    afterExisted: disk.existed,
    afterBuf: disk.buf,
    canUseLiveRightFile: disk.existed,
    scope: normScope,
    turnNumber: null,
    leftTag: beforeExisted ? 'HEAD' : 'EMPTY',
    rightTag: disk.existed ? 'WORKTREE' : 'DELETED',
    source: 'git-head',
  };
  // In session scope, mode-only Git changes (e.g. 100644 -> 100755) have identical text bytes to HEAD
  // yet are active Git changes: return `diff` with identical left/right buffers instead of falling back
  // to old committed session history.
  if (normScope === 'session' && gitRoot && beforeExisted && disk.existed) {
    const inGitStatus = await hasGitPathStatus(gitRoot, safeRel);
    if (inGitStatus === true) {
      return { kind: 'diff', snapshot: cleanSnapshot };
    }
  }
  return { kind: 'clean', snapshot: cleanSnapshot };
}

function readCheckpointState(ckpt: RewindCheckpointEntry | null | undefined): { existed: boolean; buf: Buffer } | null {
  if (!ckpt) return null;
  if (!ckpt.existed) return { existed: false, buf: Buffer.alloc(0) };
  const buf = readBlobVerified(ckpt.blobHash);
  if (!buf) return null;
  return { existed: true, buf };
}

export interface ResolveScopedFileOptions {
  workspace: string;
  relPath: string;
  oldPath?: string;
  scope?: string;
  conversationId?: string;
  turnNumber?: number | null;
  fallbackCwd?: string;
}

export interface ResolvedFileSnapshot {
  ok: true;
  repoRoot: string;
  relPath: string;
  beforeRelPath?: string;
  absPath: string;
  beforeExisted: boolean;
  beforeBuf: Buffer;
  afterExisted: boolean;
  afterBuf: Buffer;
  canUseLiveRightFile: boolean;
  scope: string;
  turnNumber: number | null;
  leftTag: string;
  rightTag: string;
  source: string;
}

export type ResolveScopedFileResult = ResolvedFileSnapshot | { ok: false; error: string };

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
}: ResolveScopedFileOptions): Promise<ResolveScopedFileResult> {
  if (!workspace || typeof workspace !== 'string' || !relPath || typeof relPath !== 'string') {
    return { ok: false, error: '缺少 workspace 或 relPath 参数' };
  }
  const wsCanon = canonicalizePath(workspace);
  if (!existsSync(wsCanon)) {
    return { ok: false, error: `工作区不存在: ${workspace}` };
  }

  const gitRoot = await resolveGitTopLevel(wsCanon);
  const baseRoot = gitRoot || wsCanon;
  const leafChecked = resolvePathInsideRoot(baseRoot, relPath, { allowMissing: true, resolveLeafSymlink: false });
  if (!leafChecked.ok) {
    return { ok: false, error: leafChecked.error };
  }
  try {
    if (lstatSync(leafChecked.absPath).isSymbolicLink()) {
      return { ok: false, error: '符号链接暂不支持外部 IDE Diff，请直接在侧边栏查看链接指向变更' };
    }
  } catch {
    // File missing on disk (e.g. deleted file): continue resolving HEAD/snapshot
  }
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
  if (normScope === 'turn') {
    if (!conversationId) {
      return { ok: false, error: '当前环境无会话 ID，无法对比本轮改动' };
    }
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
          if (foundIdx < 0) {
            return { ok: false, error: `找不到第 ${turnNumber} 轮修改记录` };
          }
          turnIdx = foundIdx;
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
          const isHistoricalTurn = turnIdx < scopedTurns.length - 1;

          const { entries } = loadRewindIndex();
          const convEntries = entries.filter((e) => e.conversationId === conversationId && e.canonAbs === absPath);
          const beforeCkpt = findEarliestCheckpointForTurn(convEntries, {
            conversationId,
            canonAbs: absPath,
            firstCallId: fileOps[0]?.callId || '',
            callIds: new Set(fileOps.map((o) => o.callId).filter(Boolean)),
            firstOpEndMs: computeFirstOpEndMs(fileOps),
            window: computeTurnWindow(scopedTurns, turnIdx),
          });
          const beforeState = readCheckpointState(beforeCkpt);

          let nextState: { existed: boolean; buf: Buffer } | null = null;
          if (hasLaterTurnOps) {
            const nextOps = scopedTurns[laterTurnIdx].ops.filter((op) => op.absPath === absPath);
            const nextCkpt = findEarliestCheckpointForTurn(convEntries, {
              conversationId,
              canonAbs: absPath,
              firstCallId: nextOps[0]?.callId || '',
              callIds: new Set(nextOps.map((o) => o.callId).filter(Boolean)),
              firstOpEndMs: computeFirstOpEndMs(nextOps),
              window: computeTurnWindow(scopedTurns, laterTurnIdx),
            });
            nextState = readCheckpointState(nextCkpt);
          }

          if (beforeState) {
            if (!isHistoricalTurn) {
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
            // Historical turn -> reconstruct exact post-turn state so later turns/manual edits do not leak in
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
                canUseLiveRightFile: false,
                scope: 'turn',
                turnNumber: chosenTurn.turnNumber,
                leftTag: `T${chosenTurn.turnNumber}-BEFORE`,
                rightTag: `T${chosenTurn.turnNumber}-AFTER`,
                source: 'turn-snapshot',
              };
            }
          }

          // No usable PreToolUse snapshot: try reverse-patching from nextState or live disk file
          const usedNextState = Boolean(hasLaterTurnOps && nextState && nextState.existed && !nextState.buf.includes(0));
          const anchorAfter = usedNextState && nextState
            ? { text: nextState.buf.toString('utf-8'), existed: true, canLive: false }
            : (disk.existed && !disk.buf.includes(0)
                ? { text: disk.buf.toString('utf-8'), existed: true, canLive: !isHistoricalTurn }
                : null);

          if (anchorAfter) {
            let afterText = anchorAfter.text;
            let afterOk = true;
            if (hasLaterTurnOps && !usedNextState) {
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
                  canUseLiveRightFile: !isHistoricalTurn && disk.existed,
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
          if (headRes.status === 'found' && !headRes.buf.includes(0)) {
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
    return { ok: false, error: '当前轮次无此文件的修改记录' };
  }

  // 2. Session-scoped before/after (aligned with sidebar & README):
  //    Uncommitted Git changes compare against HEAD (or staged index); committed or non-Git files
  //    fall back to a provable earliest PreToolUse snapshot or reverse-patch from transcript ops.
  let cachedGitBase: GitBaselineResult | null = null;
  if (normScope === 'session' && conversationId) {
    if (gitRoot) {
      cachedGitBase = await resolveGitBaseline({
        gitRoot,
        baseRoot,
        safeRel,
        absPath,
        headCandidates,
        disk,
        normScope,
      });
      if (cachedGitBase.kind === 'error') {
        return { ok: false, error: cachedGitBase.error };
      }
      if (cachedGitBase.kind === 'diff') {
        return cachedGitBase.snapshot;
      }
    }

    const parsed = parseConversationTurns(conversationId, { fallbackCwd: fallbackCwd || wsCanon });
    const scopedTurns = (parsed.turns || [])
      .map((t) => ({
        ...t,
        ops: t.ops.filter((op) => isDirectMemberOfRoot(baseRoot, op.absPath)),
      }))
      .filter((t) => t.ops.length > 0);

    const allOps: TranscriptOp[] = [];
    let firstTurnIdx = -1;
    let firstTurnFileOps: TranscriptOp[] = [];
    for (let i = 0; i < scopedTurns.length; i++) {
      const fOps = scopedTurns[i].ops.filter((op) => op.absPath === absPath);
      if (fOps.length > 0) {
        if (firstTurnIdx < 0) {
          firstTurnIdx = i;
          firstTurnFileOps = fOps;
        }
        allOps.push(...fOps);
      }
    }

    const { entries } = loadRewindIndex();
    const convEntries = entries.filter((e) => e.conversationId === conversationId && e.canonAbs === absPath);
    let earliest: RewindCheckpointEntry | null = null;
    if (firstTurnIdx >= 0 && firstTurnFileOps.length > 0) {
      earliest = findEarliestCheckpointForTurn(convEntries, {
        conversationId,
        canonAbs: absPath,
        firstCallId: firstTurnFileOps[0]?.callId || '',
        callIds: new Set(allOps.map((o) => o.callId).filter(Boolean)),
        firstOpEndMs: computeFirstOpEndMs(firstTurnFileOps),
        window: computeTurnWindow(scopedTurns, firstTurnIdx),
      });
    } else if (convEntries.length > 0) {
      // No transcript ops available for this file (hook-only edit): pick earliest recorded checkpoint
      earliest = convEntries.reduce((best, cur) => ((Number(cur.ts) || 0) < (Number(best.ts) || 0) ? cur : best), convEntries[0]);
    }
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

    if (allOps.length > 0 && disk.existed && !disk.buf.includes(0)) {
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

  // 3. Git working-tree / staged diff (default & fallback): HEAD vs live working-tree or staged index
  const gitBase = cachedGitBase || await resolveGitBaseline({
    gitRoot,
    baseRoot,
    safeRel,
    absPath,
    headCandidates,
    disk,
    normScope,
  });
  if (gitBase.kind === 'error') {
    return { ok: false, error: gitBase.error };
  }
  if (gitBase.kind === 'missing') {
    return { ok: false, error: `文件既不在工作区也不在 HEAD 中: ${safeRel}` };
  }
  return gitBase.snapshot;
}

export interface ResolveAllScopedFilesOptions {
  workspace: string;
  scope?: string;
  conversationId?: string;
  turnNumber?: number | null;
  fallbackCwd?: string;
  hideNoise?: boolean;
  includePaths?: string[];
}

export type ResolveAllScopedFilesResult =
  | {
      ok: true;
      repoRoot: string;
      scope: string;
      turnNumber: number | null;
      label: string;
      files: ResolvedFileSnapshot[];
      totalCount: number;
      skippedCount: number;
    }
  | {
      ok: false;
      error: string;
    };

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
  includePaths,
}: ResolveAllScopedFilesOptions): Promise<ResolveAllScopedFilesResult> {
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

  const allowedPathSet = Array.isArray(includePaths) && includePaths.length > 0
    ? new Set(
        includePaths
          .map((p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, ''))
          .filter(Boolean),
      )
    : null;

  const targets: Array<{ relPath: string; oldPath: string }> = [];
  const seenRel = new Set<string>();
  const addTarget = (relPath: string, oldPath = ''): void => {
    const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm || seenRel.has(norm) || isGitInternalPath(norm)) return;
    if (allowedPathSet && !allowedPathSet.has(norm)) return;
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
      const chosenTurn = resolvedTurnNumber
        ? scopedTurns.find((t) => t.turnNumber === resolvedTurnNumber)
        : scopedTurns[scopedTurns.length - 1];
      if (!chosenTurn) {
        return { ok: false, error: `找不到第 ${resolvedTurnNumber} 轮修改记录` };
      }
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
    let renameMap = new Map<string, string>();
    if (gitRoot) {
      try {
        const { stdout } = await execFileAsync(
          'git',
          ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uno'],
          { cwd: gitRoot, maxBuffer: 8 * 1024 * 1024, timeout: 5000 },
        );
        renameMap = parseStatusMapZ(stdout).renameMap;
      } catch {
        // Non-fatal: fall back to direct path lookup
      }
    }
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
      if (isStrictSubpath(rel)) addTarget(rel, renameMap.get(rel) || '');
    }
  } else if (normScope === 'git' && gitRoot) {
    label = 'git';
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'],
        { cwd: gitRoot, maxBuffer: 8 * 1024 * 1024, timeout: 5000 },
      );
      const childWorktreePrefixes = listDirectNestedWorktreePrefixesSync(gitRoot);
      const { statusMap, renameMap } = parseStatusMapZ(stdout);
      const gitCandidates: Array<{ rel: string; oldPath: string; isNoise: boolean }> = [];
      for (const [rel, code] of statusMap.entries()) {
        if (rel.endsWith('/')) continue;
        const normRel = rel.replace(/\\/g, '/').replace(/\/+$/, '');
        if (!normRel) continue;
        if (childWorktreePrefixes.some((p) => normRel === p || normRel.startsWith(`${p}/`))) continue;
        if (!isDirectMemberOfRoot(gitRoot, join(gitRoot, normRel))) continue;
        const isDeleted = code.includes('D');
        gitCandidates.push({
          rel: normRel,
          oldPath: renameMap.get(rel) || '',
          isNoise: isGeneratedPath(normRel) || isDeleted,
        });
      }
      const hasCodeCandidate = gitCandidates.some((c) => !c.isNoise);
      for (const item of gitCandidates) {
        if (!allowedPathSet && hideNoise && hasCodeCandidate && item.isNoise) continue;
        addTarget(item.rel, item.oldPath);
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '读取 Git 变更列表失败' };
    }
  }

  if (targets.length === 0) {
    return { ok: false, error: '当前视图下没有可对比的变更文件' };
  }

  const capped = targets.slice(0, MAX_BATCH_DIFF_FILES);
  const files: ResolvedFileSnapshot[] = [];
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
