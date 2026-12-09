import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { OpenAllDiffResult, OpenDiffResult } from '../shared/types.ts';
import { resolveAllScopedFilesBeforeAfter, resolveScopedFileBeforeAfter } from './diff-snapshot-resolver.ts';
import {
  buildUrl,
  detectIdes,
  formatCmd,
  openExternalUrl,
  resolveSafeCwd,
  spawnIdeCommand,
  tokenizeCommand,
} from './ide-manager.ts';
import { detectOpenWorkspacesByIde } from './ide-workspace-detector.ts';
import { canonicalizePath, isStrictSubpath } from './path-safety.ts';
import { loadPrefs, resolveDataDir } from './prefs-store.ts';

function getDiffCacheDir(): string {
  const dir = join(resolveDataDir(), 'diff-cache');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      try {
        if (lstatSync(p).mtimeMs < cutoff) rmSync(p, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return dir;
}

export function resolveZedDiffCwd(targetWorkspace: string, zedOpenedPaths: string[] = []): string {
  const validOpened: string[] = [];
  for (const candidate of zedOpenedPaths) {
    if (!candidate || typeof candidate !== 'string') continue;
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        validOpened.push(resolve(candidate));
      }
    } catch {
      // ignore inaccessible workspace path
    }
  }
  if (validOpened.length === 0) return targetWorkspace;

  // Priority 1: If targetWorkspace (or a parent/child workspace) is ALREADY open in a Zed window,
  // pass that opened workspace so Zed routes `--diff` into the matching window instead of hijacking another one.
  const targetCanon = targetWorkspace ? canonicalizePath(targetWorkspace) : '';
  if (targetCanon) {
    let bestPath = '';
    let bestScore = 0;
    let bestSpec = 0;
    for (const dir of validOpened) {
      const candCanon = canonicalizePath(dir);
      if (candCanon === targetCanon) {
        return dir;
      }
      const relTargetInCand = relative(candCanon, targetCanon);
      if (isStrictSubpath(relTargetInCand)) {
        if (2 > bestScore || (bestScore === 2 && candCanon.length > bestSpec)) {
          bestScore = 2;
          bestSpec = candCanon.length;
          bestPath = dir;
        }
        continue;
      }
      const relCandInTarget = relative(targetCanon, candCanon);
      if (isStrictSubpath(relCandInTarget)) {
        if (1 > bestScore) {
          bestScore = 1;
          bestPath = dir;
        }
      }
    }
    if (bestPath) return bestPath;
  }

  // Priority 2: Target workspace is not open in any Zed window — keep Zed's most recently active
  // workspace intact so Zed opens the diff tab inside Project A instead of switching to Project B.
  return validOpened[0];
}

export interface OpenDiffInIdeOptions {
  ide?: string;
  workspace: string;
  relPath: string;
  oldPath?: string;
  scope?: string;
  conversationId?: string;
  turnNumber?: number | null;
  fallbackCwd?: string;
}

export async function openDiffInIde({
  ide = 'vscode',
  workspace,
  relPath,
  oldPath = '',
  scope = 'git',
  conversationId = '',
  turnNumber = null,
  fallbackCwd = '',
}: OpenDiffInIdeOptions): Promise<OpenDiffResult> {
  if (!workspace || typeof workspace !== 'string' || !relPath || typeof relPath !== 'string') {
    return { ok: false, error: '缺少 workspace 或 relPath 参数' };
  }

  const resolved = await resolveScopedFileBeforeAfter({
    workspace,
    relPath,
    oldPath,
    scope,
    conversationId,
    turnNumber,
    fallbackCwd,
  });
  if (!resolved.ok) {
    return { ok: false, error: resolved.error };
  }

  const ides = await detectIdes();
  const target = ides.find((i) => i.id === ide);
  if (!target || !target.installed) {
    return { ok: false, error: `未检测到已安装的 ${ide}` };
  }

  const { repoRoot, relPath: safeRel, absPath: candidateRight } = resolved;
  const cacheDir = getDiffCacheDir();
  const scopeTag = resolved.turnNumber ? `T${resolved.turnNumber}` : (resolved.scope || 'git');
  const hash = createHash('sha1').update(`${repoRoot}:${safeRel}:${scopeTag}:${conversationId || ''}`).digest('hex').slice(0, 8);
  const safeBase = basename(safeRel).replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]/g, '_') || 'file';

  const leftTag = resolved.beforeExisted ? (resolved.leftTag || 'BEFORE') : 'EMPTY';
  const leftFile = join(cacheDir, `${leftTag}-${hash}-${safeBase}`);
  writeFileSync(leftFile, resolved.beforeExisted ? resolved.beforeBuf : Buffer.alloc(0), { mode: 0o600 });

  let rightFile = candidateRight;
  if (!resolved.canUseLiveRightFile || !resolved.afterExisted) {
    const rightTag = resolved.afterExisted ? (resolved.rightTag || 'AFTER') : 'DELETED';
    rightFile = join(cacheDir, `${rightTag}-${hash}-${safeBase}`);
    writeFileSync(rightFile, resolved.afterExisted ? resolved.afterBuf : Buffer.alloc(0), { mode: 0o600 });
  }

  const safeCwd = resolveSafeCwd([repoRoot, resolved.afterExisted ? dirname(candidateRight) : repoRoot]);

  if (target.family === 'custom') {
    const prefs = loadPrefs();
    const tokens = tokenizeCommand(prefs.customIde.diffCmd || '', {
      oldFile: leftFile,
      newFile: rightFile,
      workspace: repoRoot,
    });
    if (!tokens.length) return { ok: false, error: '未配置自定义 Diff 命令模板' };
    const run = await spawnIdeCommand(tokens[0], tokens.slice(1), safeCwd);
    return {
      ok: run.ok,
      ...(run.error ? { error: run.error } : {}),
      ide: target.id,
      ideName: target.name,
      command: formatCmd(tokens[0], tokens.slice(1)),
      leftFile,
      rightFile,
      source: resolved.source,
    };
  }

  if (!target.cliPath) {
    return { ok: false, error: `${target.name} 未找到 CLI 可执行文件，无法打开原生 Diff` };
  }

  let args: string[] = [];
  if (target.family === 'jetbrains') {
    args = ['diff', leftFile, rightFile];
  } else if (target.family === 'vscode' || target.family === 'zed') {
    args = ['--diff', leftFile, rightFile];
  } else {
    return { ok: false, error: `${target.name} 暂不支持原生 Diff 启动` };
  }

  let spawnCwd = safeCwd;
  if (target.family === 'zed' && target.running) {
    // When Zed receives only `--diff` without positional paths, it appends the CLI process cwd
    // to `workspace_paths`. Passing Zed's already-active workspace keeps Project A open instead
    // of injecting Project B's folder into the current Zed window.
    const openedMap = await detectOpenWorkspacesByIde(ides, { forceRefresh: true });
    spawnCwd = resolveZedDiffCwd(safeCwd, openedMap.get(target.id) || []);
  }

  const run = await spawnIdeCommand(target.cliPath, args, spawnCwd);
  return {
    ok: run.ok,
    ...(run.error ? { error: run.error } : {}),
    ide: target.id,
    ideName: target.name,
    command: formatCmd(target.cliPath, args),
    leftFile,
    rightFile,
    source: resolved.source,
  };
}

type GitNoIndexResult =
  | { ok: true; stdout: string }
  | { ok: false; error: string };

export function runGitNoIndexDiff(beforeDir: string, afterDir: string, cwd: string): Promise<GitNoIndexResult> {
  return new Promise((resolveDiff) => {
    execFile(
      'git',
      [
        '-c',
        'core.quotepath=false',
        'diff',
        '--no-index',
        '-M',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '--',
        beforeDir,
        afterDir,
      ],
      { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 10000, encoding: 'utf-8' },
      (err, stdout, stderr) => {
        // `git diff --no-index` returns exit code 0 when identical, 1 when diffs exist, >1 on error
        const code = (err as { code?: number | string } | null)?.code;
        if (!err || code === 1) {
          resolveDiff({ ok: true, stdout: stdout || '' });
        } else {
          resolveDiff({ ok: false, error: (stderr || err.message || '生成汇总 Diff 失败').trim() });
        }
      },
    );
  });
}

export function normalizeNoIndexPatchHeaders(rawDiff: string, beforeDir: string, afterDir: string): string {
  const beforeSlash = beforeDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const afterSlash = afterDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const beforeNoLead = beforeSlash.replace(/^\/+/, '');
  const afterNoLead = afterSlash.replace(/^\/+/, '');
  const stripPrefixes = (line: string, side: string): string => {
    let out = line;
    for (const p of [beforeNoLead, afterNoLead]) {
      if (p) out = out.replace(`${side}/${p}/`, `${side}/`);
    }
    for (const p of [beforeSlash, afterSlash]) {
      if (p) out = out.replace(`${side}${p}/`, `${side}/`);
    }
    return out;
  };
  const stripPlainPrefix = (line: string, prefix: string): string => {
    let rest = line.slice(prefix.length);
    for (const p of [beforeSlash, afterSlash, beforeNoLead, afterNoLead]) {
      if (p && rest.startsWith(`${p}/`)) {
        rest = rest.slice(p.length + 1);
        break;
      }
    }
    return `${prefix}${rest}`;
  };
  return String(rawDiff || '')
    .split('\n')
    .map((line) => {
      if (line.startsWith('diff --git ')) {
        return stripPrefixes(stripPrefixes(line, 'a'), 'b');
      }
      if (line.startsWith('--- ')) {
        return stripPrefixes(line, 'a');
      }
      if (line.startsWith('+++ ')) {
        return stripPrefixes(line, 'b');
      }
      if (line.startsWith('rename from ')) {
        return stripPlainPrefix(line, 'rename from ');
      }
      if (line.startsWith('rename to ')) {
        return stripPlainPrefix(line, 'rename to ');
      }
      return line;
    })
    .join('\n');
}

export interface OpenAllDiffInIdeOptions {
  ide?: string;
  workspace: string;
  scope?: string;
  conversationId?: string;
  turnNumber?: number | null;
  fallbackCwd?: string;
  hideNoise?: boolean;
  includePaths?: string[];
}

/**
 * Opens ALL changed files in the active scope (`turn`, `session`, or `git`) in the external IDE:
 * - JetBrains IDEs: native Directory Diff window (`idea diff <beforeDir> <afterDir>`) with file tree + side-by-side diff
 * - VS Code / Cursor / Windsurf / Zed / Custom: unified multi-file `.diff` patch opened directly in the editor
 */
export async function openAllDiffInIde({
  ide = 'vscode',
  workspace,
  scope = 'git',
  conversationId = '',
  turnNumber = null,
  fallbackCwd = '',
  hideNoise = false,
  includePaths,
}: OpenAllDiffInIdeOptions): Promise<OpenAllDiffResult> {
  if (!workspace || typeof workspace !== 'string') {
    return { ok: false, error: '缺少 workspace 参数' };
  }

  const batch = await resolveAllScopedFilesBeforeAfter({
    workspace,
    scope,
    conversationId,
    turnNumber,
    fallbackCwd,
    hideNoise,
    includePaths,
  });
  if (!batch.ok) {
    return { ok: false, error: batch.error };
  }

  const ides = await detectIdes();
  const target = ides.find((i) => i.id === ide);
  if (!target || !target.installed) {
    return { ok: false, error: `未检测到已安装的 ${ide}` };
  }

  const cacheDir = getDiffCacheDir();
  const hash = createHash('sha1').update(`${batch.repoRoot}:${batch.label}:${Date.now()}`).digest('hex').slice(0, 8);
  const batchRoot = join(cacheDir, `batch-${batch.label}-${hash}`);
  const beforeDir = join(batchRoot, 'before');
  const afterDir = join(batchRoot, 'after');
  mkdirSync(beforeDir, { recursive: true, mode: 0o700 });
  mkdirSync(afterDir, { recursive: true, mode: 0o700 });

  for (const item of batch.files) {
    const safeRel = item.relPath.replace(/\\/g, '/');
    const safeBeforeRel = (item.beforeRelPath || item.relPath).replace(/\\/g, '/');
    if (item.beforeExisted && isStrictSubpath(safeBeforeRel)) {
      const dest = join(beforeDir, safeBeforeRel);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, item.beforeBuf, { mode: 0o600 });
    }
    if (item.afterExisted && isStrictSubpath(safeRel)) {
      const dest = join(afterDir, safeRel);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, item.afterBuf, { mode: 0o600 });
    }
  }

  const safeCwd = resolveSafeCwd([batch.repoRoot, cacheDir]);

  // JetBrains natively supports directory-to-directory Diff with a full changed-file tree!
  if (target.family === 'jetbrains' && target.cliPath) {
    const args = ['diff', beforeDir, afterDir];
    const run = await spawnIdeCommand(target.cliPath, args, safeCwd);
    const meta = {
      ide: target.id,
      ideName: target.name,
      mode: 'dir-diff',
      command: formatCmd(target.cliPath, args),
      fileCount: batch.files.length,
      skippedCount: batch.skippedCount,
      scope: batch.scope,
      label: batch.label,
    };
    return run.ok ? { ok: true, ...meta } : { ok: false, ...(run.error ? { error: run.error } : {}), ...meta };
  }

  // Modern Zed natively supports `zed --diff <beforeDir> <afterDir>` multi-file diff view and honors
  // `spawnCwd` for window routing (matching target window if open, or preserving active Project A).
  if (target.family === 'zed' && target.cliPath) {
    let zedCwd = safeCwd;
    if (target.running) {
      const openedMap = await detectOpenWorkspacesByIde(ides, { forceRefresh: true });
      zedCwd = resolveZedDiffCwd(safeCwd, openedMap.get(target.id) || []);
    }
    const dirDiffArgs = ['--diff', beforeDir, afterDir];
    const dirRun = await spawnIdeCommand(target.cliPath, dirDiffArgs, zedCwd);
    if (dirRun.ok) {
      return {
        ok: true,
        ide: target.id,
        ideName: target.name,
        mode: 'dir-diff',
        command: formatCmd(target.cliPath, dirDiffArgs),
        fileCount: batch.files.length,
        skippedCount: batch.skippedCount,
        scope: batch.scope,
        label: batch.label,
      };
    }
  }

  // VS Code / Cursor / Windsurf / Zed / Custom: generate a clean unified `.diff` patch across all changed files
  const diffRes = await runGitNoIndexDiff(beforeDir, afterDir, safeCwd);
  if (!diffRes.ok) {
    return { ok: false, error: diffRes.error };
  }
  const normalizedPatch = normalizeNoIndexPatchHeaders(diffRes.stdout, beforeDir, afterDir);
  if (!normalizedPatch.trim()) {
    return { ok: false, error: '当前范围没有文本差异' };
  }

  const patchPath = join(batchRoot, `agy-diff-${batch.label}.diff`);
  const finalPatch = normalizedPatch.endsWith('\n') ? normalizedPatch : `${normalizedPatch}\n`;
  writeFileSync(patchPath, finalPatch, { encoding: 'utf-8', mode: 0o600 });

  if (target.family === 'custom') {
    const prefs = loadPrefs();
    const tokens = tokenizeCommand(prefs.customIde.jumpCmd || '', {
      filename: patchPath,
      line: 1,
      column: 1,
      workspace: batch.repoRoot,
    });
    if (!tokens.length) return { ok: false, error: '自定义跳转命令为空' };
    const run = await spawnIdeCommand(tokens[0], tokens.slice(1), safeCwd);
    const meta = {
      ide: target.id,
      ideName: target.name,
      mode: 'patch-file',
      command: formatCmd(tokens[0], tokens.slice(1)),
      fileCount: batch.files.length,
      skippedCount: batch.skippedCount,
      scope: batch.scope,
      label: batch.label,
      patchPath,
    };
    return run.ok ? { ok: true, ...meta } : { ok: false, ...(run.error ? { error: run.error } : {}), ...meta };
  }

  if (!target.cliPath) {
    const url = buildUrl(target, patchPath, 1, 1);
    if (!url) return { ok: false, error: `${target.name} 暂不支持打开批量 Diff` };
    const urlRes = await openExternalUrl(url, safeCwd);
    const meta = {
      ide: target.id,
      ideName: target.name,
      mode: 'patch-file',
      command: urlRes.command || url,
      fileCount: batch.files.length,
      skippedCount: batch.skippedCount,
      scope: batch.scope,
      label: batch.label,
      patchPath,
    };
    return urlRes.ok ? { ok: true, ...meta } : { ok: false, ...(urlRes.error ? { error: urlRes.error } : {}), ...meta };
  }

  let openArgs = [patchPath];
  if (target.family === 'vscode') {
    openArgs = ['--goto', `${patchPath}:1:1`];
  } else if (target.family === 'zed' || target.family === 'sublime') {
    openArgs = [`${patchPath}:1:1`];
  }
  const run = await spawnIdeCommand(target.cliPath, openArgs, safeCwd);
  const meta = {
    ide: target.id,
    ideName: target.name,
    mode: 'patch-file',
    command: formatCmd(target.cliPath, openArgs),
    fileCount: batch.files.length,
    skippedCount: batch.skippedCount,
    scope: batch.scope,
    label: batch.label,
    patchPath,
  };
  return run.ok ? { ok: true, ...meta } : { ok: false, ...(run.error ? { error: run.error } : {}), ...meta };
}
