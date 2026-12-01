import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { resolveAllScopedFilesBeforeAfter, resolveScopedFileBeforeAfter } from './diff-snapshot-resolver.mjs';
import {
  buildUrl,
  detectIdes,
  formatCmd,
  openExternalUrl,
  resolveSafeCwd,
  spawnIdeCommand,
  tokenizeCommand,
} from './ide-manager.mjs';
import { isStrictSubpath } from './path-safety.mjs';
import { loadPrefs, resolveDataDir } from './prefs-store.mjs';

function getDiffCacheDir() {
  const dir = join(resolveDataDir(), 'diff-cache');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      try {
        if (statSync(p).mtimeMs < cutoff) rmSync(p, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return dir;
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
}) {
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

  let args = [];
  if (target.family === 'jetbrains') {
    args = ['diff', leftFile, rightFile];
  } else if (target.family === 'vscode' || target.family === 'zed') {
    args = ['--diff', leftFile, rightFile];
  } else {
    return { ok: false, error: `${target.name} 暂不支持原生 Diff 启动` };
  }

  const run = await spawnIdeCommand(target.cliPath, args, safeCwd);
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

function runGitNoIndexDiff(beforeDir, afterDir, cwd) {
  return new Promise((resolveDiff) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', 'diff', '--no-index', '--no-color', '--no-ext-diff', '--', beforeDir, afterDir],
      { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 10000, encoding: 'utf-8' },
      (err, stdout, stderr) => {
        // `git diff --no-index` returns exit code 0 when identical, 1 when diffs exist, >1 on error
        if (!err || err.code === 1) {
          resolveDiff({ ok: true, stdout: stdout || '' });
        } else {
          resolveDiff({ ok: false, error: (stderr || err.message || '生成汇总 Diff 失败').trim() });
        }
      },
    );
  });
}

export function normalizeNoIndexPatchHeaders(rawDiff, beforeDir, afterDir) {
  const beforeSlash = beforeDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const afterSlash = afterDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const beforeNoLead = beforeSlash.replace(/^\/+/, '');
  const afterNoLead = afterSlash.replace(/^\/+/, '');
  const stripPrefixes = (line, side) => {
    let out = line;
    for (const p of [beforeNoLead, afterNoLead]) {
      if (p) out = out.replace(`${side}/${p}/`, `${side}/`);
    }
    for (const p of [beforeSlash, afterSlash]) {
      if (p) out = out.replace(`${side}${p}/`, `${side}/`);
    }
    return out;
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
      return line;
    })
    .join('\n');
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
}) {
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
    if (!isStrictSubpath(safeRel)) continue;
    if (item.beforeExisted) {
      const dest = join(beforeDir, safeRel);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, item.beforeBuf, { mode: 0o600 });
    }
    if (item.afterExisted) {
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
    return {
      ok: run.ok,
      ...(run.error ? { error: run.error } : {}),
      ide: target.id,
      ideName: target.name,
      mode: 'dir-diff',
      command: formatCmd(target.cliPath, args),
      fileCount: batch.files.length,
      skippedCount: batch.skippedCount,
      scope: batch.scope,
      label: batch.label,
    };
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
    return {
      ok: run.ok,
      ...(run.error ? { error: run.error } : {}),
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
  }

  if (!target.cliPath) {
    const url = buildUrl(target, patchPath, 1, 1);
    if (!url) return { ok: false, error: `${target.name} 暂不支持打开批量 Diff` };
    const urlRes = await openExternalUrl(url, safeCwd);
    return {
      ok: urlRes.ok,
      ...(urlRes.error ? { error: urlRes.error } : {}),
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
  }

  let openArgs = [patchPath];
  if (target.family === 'vscode') {
    openArgs = ['--goto', `${patchPath}:1:1`];
  } else if (target.family === 'zed' || target.family === 'sublime') {
    openArgs = [`${patchPath}:1:1`];
  }
  const run = await spawnIdeCommand(target.cliPath, openArgs, safeCwd);
  return {
    ok: run.ok,
    ...(run.error ? { error: run.error } : {}),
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
}
