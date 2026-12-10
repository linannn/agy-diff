import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalizePath } from '../../src/server/path-safety.ts';
import { loadAgentEditsState } from '../../src/server/prefs-store.ts';
import {
  findEarliestCheckpointForTurn,
  getRewindInfo,
  invalidateRewindCaches,
  loadRewindIndex,
  rewindChanges,
  undoRewind,
} from '../../src/server/rewind-engine.ts';
import type { TestContext } from './harness.ts';

export async function run(ctx: TestContext): Promise<void> {
  const { REPO_ROOT, tempRoot, tempDataDir, tempAppData, initGitRepo } = ctx;
  console.log('9. Testing v2.0 Rewind Time-Machine (PreToolUse allow + parallel hooks, multi-turn isolation, reverse-patch, symlinks, non-Git, staged/renamed Git & Undo)...');
  const rwRepo = join(tempRoot, 'rewind-repo');
  initGitRepo(rwRepo);
  const rwExisting = join(rwRepo, 'service.ts');
  const rwNewFile = join(rwRepo, 'helper.ts');
  const rwTarget = join(rwRepo, 'important.ts');
  writeFileSync(rwExisting, 'export function compute(x: number) {\n  return x + 1;\n}\n', 'utf-8');
  writeFileSync(rwTarget, 'export const SECRET = "DO_NOT_OVERWRITE";\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: rwRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: rwRepo, stdio: 'ignore' });

  const rwConvId = '33333333-4444-5555-6666-777777777777';
  const rwLogsDir = join(tempAppData, 'brain', rwConvId, '.system_generated', 'logs');
  mkdirSync(rwLogsDir, { recursive: true });
  const tStart = new Date().toISOString();

  // Verify PreToolUse MUST output {"decision":"allow"} even when invoked with --event PreToolUse and no hookEventName!
  const preOut1 = execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs'), '--event', 'PreToolUse'], {
    cwd: tempRoot,
    input: JSON.stringify({
      conversationId: rwConvId,
      workspacePaths: [rwRepo],
      toolCall: { id: 'r1', name: 'edit_file', args: { Path: rwExisting } },
    }),
    env: { ...process.env, PLUGIN_DATA: tempDataDir },
    encoding: 'utf-8',
  });
  assert.deepEqual(JSON.parse(preOut1.trim()), { decision: 'allow' }, 'PreToolUse MUST output {"decision":"allow"}');
  writeFileSync(rwExisting, 'export function compute(x: number) {\n  return x + 2;\n}\n', 'utf-8');

  // Failed PostToolUse with `error` must be ignored and output `{}`
  const failedPostOut = execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs'), '--event', 'PostToolUse'], {
    cwd: tempRoot,
    input: JSON.stringify({
      conversationId: rwConvId,
      workspacePaths: [rwRepo],
      error: 'permission denied',
      toolCall: { id: 'bad-post', name: 'edit_file', args: { Path: join(rwRepo, 'never-edited.ts') } },
    }),
    env: { ...process.env, PLUGIN_DATA: tempDataDir },
    encoding: 'utf-8',
  });
  assert.equal(failedPostOut.trim(), '{}', 'PostToolUse must output {}');
  assert.equal(
    Boolean(loadAgentEditsState()?.editsByConversation?.[rwConvId]?.includes(join(rwRepo, 'never-edited.ts'))),
    false,
    'Failed PostToolUse must not record edit',
  );

  execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs')], {
    cwd: tempRoot,
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: rwConvId,
      workspacePaths: [rwRepo],
      toolCall: { id: 'r2', name: 'edit_file', args: { Path: rwExisting } },
    }),
    env: { ...process.env, PLUGIN_DATA: tempDataDir },
    encoding: 'utf-8',
  });
  writeFileSync(rwExisting, 'export function compute(x: number) {\n  return x + 3;\n}\n', 'utf-8');
  execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs')], {
    cwd: tempRoot,
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: rwConvId,
      workspacePaths: [rwRepo],
      toolCall: { id: 'r3', name: 'write_file', args: { Path: rwNewFile } },
    }),
    env: { ...process.env, PLUGIN_DATA: tempDataDir },
    encoding: 'utf-8',
  });
  writeFileSync(rwNewFile, 'export const MAGIC = 42;\n', 'utf-8');

  // Test parallel PreToolUse hooks (P0-4): 4 concurrent hook processes must lose ZERO checkpoints!
  const parFiles = [1, 2, 3, 4].map((n) => {
    const p = join(rwRepo, `par-${n}.ts`);
    writeFileSync(p, `export const P = ${n};\n`, 'utf-8');
    return p;
  });
  const beforeParCount = loadRewindIndex().entries.length;
  await Promise.all(
    parFiles.map((p, i) => new Promise<void>((resolvePromise, rejectPromise) => {
      const child = execFile(
        'node',
        [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs')],
        { cwd: tempRoot, env: { ...process.env, PLUGIN_DATA: tempDataDir } },
        (err, stdout) => {
          if (err) return rejectPromise(err);
          try {
            assert.deepEqual(JSON.parse(stdout.trim()), { decision: 'allow' });
            resolvePromise();
          } catch (e) {
            rejectPromise(e);
          }
        },
      );
      child.stdin?.end(JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: '44444444-5555-6666-7777-888888888888',
        workspacePaths: [rwRepo],
        toolCall: { id: `par-${i}`, name: 'edit_file', args: { Path: p } },
      }));
    })),
  );
  assert.equal(loadRewindIndex().entries.length, beforeParCount + 4, 'Parallel PreToolUse hooks must not drop any checkpoint');

  // Test Turn 1 (exact PreToolUse snapshots) + Turn 2 (reverse-patch fallback with NO PreToolUse snapshot!)
  const revFile = join(rwRepo, 'reverse-only.ts');
  writeFileSync(revFile, 'export const val = 200;\n', 'utf-8');
  const tTurn2 = new Date(Date.now() + 50).toISOString();
  writeFileSync(
    join(rwLogsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: tStart, content: '<USER_REQUEST>Update compute and add helper</USER_REQUEST>' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: new Date().toISOString(),
        tool_calls: [
          { id: 'r1', name: 'edit_file', args: { Path: rwExisting, Target: 'return x + 1;', Replacement: 'return x + 2;' } },
          { id: 'r2', name: 'edit_file', args: { Path: rwExisting, Target: 'return x + 2;', Replacement: 'return x + 3;' } },
          { id: 'r3', name: 'write_file', args: { Path: rwNewFile, Content: 'export const MAGIC = 42;\n' } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'r1', content: `Made 1 replacement in ${rwExisting} starting at line 2` }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'r2', content: `Made 1 replacement in ${rwExisting} starting at line 2` }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'r3', content: `Created ${rwNewFile}` }),
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: tTurn2, content: '<USER_REQUEST>Reverse patch turn</USER_REQUEST>' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: tTurn2,
        tool_calls: [
          { id: 'r4', name: 'edit_file', args: { Path: revFile, Target: 'export const val = 100;', Replacement: 'export const val = 200;' } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'r4', content: `Made 1 replacement in ${revFile} starting at line 1` }),
    ].join('\n') + '\n',
    'utf-8',
  );

  const rwInfo = getRewindInfo(rwConvId, rwRepo);
  assert.equal(rwInfo.turnSnapshots[1]?.hasExactSnapshot, true, 'Turn 1 must report exact PreToolUse snapshot');
  assert.equal(rwInfo.turnSnapshots[2]?.hasExactSnapshot, false, 'Turn 2 must NOT bleed Turn 1 snapshots');

  // Rewind Turn 1: MUST restore earliest pre-turn state (`x + 1`) AND delete newly created `helper.ts`!
  const rwRes = await rewindChanges({ workspace: rwRepo, scope: 'turn', conversationId: rwConvId, turnNumber: 1 });
  assert.equal(rwRes.ok, true, `Whole-turn rewind failed: ${rwRes.error}`);
  assert.ok(rwRes.undoId, 'Rewind must return an undoId');
  assert.ok(readFileSync(rwExisting, 'utf-8').includes('return x + 1;'), 'Must restore earliest PreToolUse snapshot (x + 1)');
  assert.equal(existsSync(rwNewFile), false, 'Newly created file must be removed when rewinding turn');

  // 1-click Undo MUST bring back BOTH `x + 3` AND `helper.ts`!
  const undoRes = await undoRewind({ workspace: rwRepo, undoId: rwRes.undoId });
  assert.equal(undoRes.ok, true, `Undo failed: ${undoRes.error}`);
  assert.ok(readFileSync(rwExisting, 'utf-8').includes('return x + 3;'), 'Undo must restore x + 3');
  assert.equal(existsSync(rwNewFile), true, 'Undo must restore deleted helper.ts');
  assert.equal((await undoRewind({ workspace: rwRepo, undoId: rwRes.undoId })).ok, false, 'Consumed undoId must fail');

  // Reverse-patch fallback on Turn 2 (no snapshot)
  const revRewind = await rewindChanges({ workspace: rwRepo, scope: 'turn', conversationId: rwConvId, turnNumber: 2 });
  assert.equal(revRewind.ok, true, `Reverse-patch rewind failed: ${revRewind.error}`);
  assert.ok(readFileSync(revFile, 'utf-8').includes('export const val = 100;'), 'Reverse-patch must restore 100');

  // Undo divergence protection: if user edits file AFTER rewind, Undo MUST refuse instead of overwriting!
  const rwForDiverge = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'service.ts' });
  assert.equal(rwForDiverge.ok, true);
  assert.ok(rwForDiverge.undoId);
  writeFileSync(rwExisting, 'export function compute(x: number) {\n  return x + 999;\n}\n', 'utf-8');
  const blockedUndo = await undoRewind({ workspace: rwRepo, undoId: rwForDiverge.undoId });
  assert.equal(blockedUndo.ok, false, 'Undo must refuse to overwrite intervening edits after Rewind');
  assert.ok(readFileSync(rwExisting, 'utf-8').includes('return x + 999;'), 'Intervening user edit must remain intact');

  // Git subdirectory workspace rewind must resolve actual Git top-level accurately!
  const subDir = join(rwRepo, 'packages', 'sub');
  mkdirSync(subDir, { recursive: true });
  const subFile = join(subDir, 'service.ts');
  writeFileSync(subFile, 'export const SUB = "v1";\n', 'utf-8');
  execFileSync('git', ['add', 'packages/sub/service.ts'], { cwd: rwRepo });
  execFileSync('git', ['commit', '-m', 'add sub'], { cwd: rwRepo, stdio: 'ignore' });
  writeFileSync(subFile, 'export const SUB = "v2";\n', 'utf-8');
  const subRewind = await rewindChanges({ workspace: subDir, scope: 'git', relPath: 'service.ts' });
  assert.equal(subRewind.ok, true, `Subdir rewind failed: ${subRewind.error}`);
  assert.ok(readFileSync(subFile, 'utf-8').includes('SUB = "v1"'), 'Subdir rewind must restore subdir file, NOT root service.ts!');

  // Restore service.ts back to HEAD for remaining assertions
  const gitRewind = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'service.ts' });
  assert.equal(gitRewind.ok, true, `Git HEAD rewind failed: ${gitRewind.error}`);
  assert.ok(readFileSync(rwExisting, 'utf-8').includes('return x + 1;'));

  const stagedNew = join(rwRepo, 'staged-new.ts');
  writeFileSync(stagedNew, 'export const s = 1;\n', 'utf-8');
  execFileSync('git', ['add', 'staged-new.ts'], { cwd: rwRepo });
  const stagedRewind = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'staged-new.ts' });
  assert.equal(stagedRewind.ok, true, `Staged new rewind failed: ${stagedRewind.error}`);
  assert.equal(existsSync(stagedNew), false);
  assert.equal(execFileSync('git', ['status', '--porcelain', '--', 'staged-new.ts'], { cwd: rwRepo, encoding: 'utf-8' }).trim(), '', 'Staged new file must also be unstaged');

  execFileSync('git', ['mv', 'important.ts', 'renamed-important.ts'], { cwd: rwRepo });
  const renameRewind = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'renamed-important.ts' });
  assert.equal(renameRewind.ok, true, `Rename rewind failed: ${renameRewind.error}`);
  assert.equal(existsSync(rwTarget), true, 'Rename rewind must restore original important.ts');
  assert.equal(existsSync(join(rwRepo, 'renamed-important.ts')), false, 'Rename rewind must delete new name');

  // Executable bit (Git mode 100755) must survive Git HEAD rewind after deletion or chmod -x on POSIX
  if (process.platform !== 'win32') {
    const execScript = join(rwRepo, 'run.sh');
    writeFileSync(execScript, '#!/bin/sh\necho ok\n', 'utf-8');
    chmodSync(execScript, 0o755);
    execFileSync('git', ['add', 'run.sh'], { cwd: rwRepo });
    execFileSync('git', ['commit', '-m', 'add executable script'], { cwd: rwRepo, stdio: 'ignore' });
    rmSync(execScript);
    const execDelRewind = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'run.sh' });
    assert.equal(execDelRewind.ok, true, `Deleted executable rewind failed: ${execDelRewind.error}`);
    assert.notEqual(statSync(execScript).mode & 0o111, 0, 'Restored deleted 100755 script must retain executable bit');
    assert.equal(execFileSync('git', ['status', '--porcelain', '--', 'run.sh'], { cwd: rwRepo, encoding: 'utf-8' }).trim(), '', 'Restored 100755 script must be clean in git status');
    chmodSync(execScript, 0o644);
    const chmodRewind = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'run.sh' });
    assert.equal(chmodRewind.ok, true, `Chmod executable rewind failed: ${chmodRewind.error}`);
    assert.notEqual(statSync(execScript).mode & 0o111, 0, 'Rewinding chmod -x on 100755 script must restore executable bit');
  }

  // Security guards: non-Git workspace must NEVER delete files (P0-2), symlinks & .git/.GIT blocked (P0-3)
  const nonGitDir = join(tempRoot, 'non-git-ws');
  mkdirSync(nonGitDir, { recursive: true });
  const nonGitFile = join(nonGitDir, 'precious.ts');
  writeFileSync(nonGitFile, 'keep me!\n', 'utf-8');
  const nonGitRes = await rewindChanges({ workspace: nonGitDir, scope: 'session', relPath: 'precious.ts' });
  assert.equal(nonGitRes.ok, false, 'Non-Git workspace session/git rewind must fail safely');
  assert.equal(existsSync(nonGitFile), true, 'Non-Git file must NEVER be deleted!');

  // Wrap ONLY symlinkSync in try/catch (Windows permissions) so assertions NEVER get swallowed!
  const inRepoLink = join(rwRepo, 'link-to-important.ts');
  let linkCreated = false;
  try {
    symlinkSync(rwTarget, inRepoLink, 'file');
    linkCreated = true;
  } catch (err) {
    if (process.platform !== 'win32') throw err;
  }
  if (linkCreated) {
    const symRewind = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'link-to-important.ts' });
    assert.equal(symRewind.ok, false, 'Must reject in-workspace symlink rewind');
    assert.ok(readFileSync(rwTarget, 'utf-8').includes('DO_NOT_OVERWRITE'), 'Symlink target must remain intact!');

    // Deleted tracked symlink in HEAD (mode 120000) must NEVER be materialized as a regular file containing target text!
    const trackedSym = join(rwRepo, 'tracked-sym.ts');
    symlinkSync('important.ts', trackedSym, 'file');
    execFileSync('git', ['add', 'tracked-sym.ts'], { cwd: rwRepo });
    execFileSync('git', ['commit', '-m', 'add tracked symlink'], { cwd: rwRepo, stdio: 'ignore' });
    rmSync(trackedSym);
    const delSymRewind = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'tracked-sym.ts' });
    assert.equal(delSymRewind.ok, false, 'Must reject git rewind of deleted tracked symlink (mode 120000)');
    assert.equal(existsSync(trackedSym), false, 'Deleted tracked symlink must not be written back as a regular file');
  }
  assert.equal((await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: '.git/config' })).ok, false);
  assert.equal((await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'sub/.GIT/config' })).ok, false);
  assert.equal((await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: '../escape.txt' })).ok, false);
  assert.equal((await rewindChanges({ workspace: rwRepo, scope: 'invalid_scope', relPath: 'service.ts' })).ok, false);

  // D01: Git rewind + immediate Undo must restore BOTH working-tree content (C) and staged index content (B),
  // and Undo must refuse if the index diverged after rewind.
  const stagedIdxFile = join(rwRepo, 'staged-undo.txt');
  writeFileSync(stagedIdxFile, 'A\n', 'utf-8');
  execFileSync('git', ['add', 'staged-undo.txt'], { cwd: rwRepo });
  execFileSync('git', ['commit', '-m', 'add staged-undo'], { cwd: rwRepo, stdio: 'ignore' });
  writeFileSync(stagedIdxFile, 'B\n', 'utf-8');
  execFileSync('git', ['add', 'staged-undo.txt'], { cwd: rwRepo });
  writeFileSync(stagedIdxFile, 'C\n', 'utf-8');
  const rwStaged = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'staged-undo.txt' });
  assert.equal(rwStaged.ok, true, `Staged rewind failed: ${rwStaged.error}`);
  assert.ok(rwStaged.undoId);
  assert.equal(readFileSync(stagedIdxFile, 'utf-8'), 'A\n');
  assert.equal(execFileSync('git', ['show', ':staged-undo.txt'], { cwd: rwRepo, encoding: 'utf-8' }), 'A\n');

  const undoStaged = await undoRewind({ workspace: rwRepo, undoId: rwStaged.undoId });
  assert.equal(undoStaged.ok, true, `Staged Undo failed: ${undoStaged.error}`);
  assert.equal(readFileSync(stagedIdxFile, 'utf-8'), 'C\n', 'Undo must restore working-tree C');
  assert.equal(execFileSync('git', ['show', ':staged-undo.txt'], { cwd: rwRepo, encoding: 'utf-8' }), 'B\n', 'Undo must restore staged index B');

  // Index divergence guard: rewind again, then mutate staged index while keeping working-tree at A -> Undo must refuse
  const rwStaged2 = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'staged-undo.txt' });
  assert.equal(rwStaged2.ok, true);
  assert.ok(rwStaged2.undoId);
  writeFileSync(stagedIdxFile, 'D\n', 'utf-8');
  execFileSync('git', ['add', 'staged-undo.txt'], { cwd: rwRepo });
  writeFileSync(stagedIdxFile, 'A\n', 'utf-8');
  const blockedIdxUndo = await undoRewind({ workspace: rwRepo, undoId: rwStaged2.undoId });
  assert.equal(blockedIdxUndo.ok, false, 'Undo must abort when Git index changed after rewind');
  assert.match(blockedIdxUndo.error || '', /暂存区/);
  assert.equal(execFileSync('git', ['show', ':staged-undo.txt'], { cwd: rwRepo, encoding: 'utf-8' }), 'D\n');

  // D04: Index lock contention during Git rewind must NOT report success or leave half-reverted disk state
  const indexLockPath = join(rwRepo, '.git', 'index.lock');
  writeFileSync(stagedIdxFile, 'C2\n', 'utf-8');
  writeFileSync(indexLockPath, 'locked', 'utf-8');
  try {
    const lockedRw = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'staged-undo.txt' });
    assert.equal(lockedRw.ok, false, 'Rewind must fail when Git index.lock blocks unstaging');
    assert.equal(readFileSync(stagedIdxFile, 'utf-8'), 'C2\n', 'Working-tree file must be restored when unstage fails');
    assert.equal(execFileSync('git', ['show', ':staged-undo.txt'], { cwd: rwRepo, encoding: 'utf-8' }), 'D\n');
  } finally {
    rmSync(indexLockPath, { force: true });
  }

  // D05: Git HEAD blob > 4 MB must be rejected upfront so rewind never produces an un-undoable 5 MB file
  const bigHeadFile = join(rwRepo, 'big-head.bin');
  writeFileSync(bigHeadFile, Buffer.alloc(4 * 1024 * 1024 + 128, 0x61));
  execFileSync('git', ['add', 'big-head.bin'], { cwd: rwRepo });
  execFileSync('git', ['commit', '-m', 'add 4mb+ file'], { cwd: rwRepo, stdio: 'ignore' });
  rmSync(bigHeadFile);
  const bigHeadRw = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'big-head.bin' });
  assert.equal(bigHeadRw.ok, false, 'Git HEAD file exceeding 4 MB safety cap must be rejected');
  assert.match(bigHeadRw.error || '', /4 MB/);
  assert.equal(existsSync(bigHeadFile), false);

  // D02: When first op in a turn has no checkpoint (e.g. >2 MiB skipped by hook) and a later op in the same turn DOES,
  // findEarliestCheckpointForTurn & getRewindInfo MUST NOT treat the later mid-turn snapshot as an exact pre-turn snapshot.
  const d02Conv = '55555555-6666-4777-8888-999999999999';
  const d02File = join(rwRepo, 'd02-multi.txt');
  writeFileSync(d02File, '', 'utf-8');
  const d02Canon = canonicalizePath(d02File);
  const d02Ts = Date.now();
  const d02Matched = findEarliestCheckpointForTurn(
    [
      {
        id: 'ckpt_later',
        ts: d02Ts + 10,
        conversationId: d02Conv,
        toolCallId: 'd02-second',
        absPath: d02Canon,
        canonAbs: d02Canon,
        existed: true,
        blobHash: '0'.repeat(64),
      },
    ],
    {
      conversationId: d02Conv,
      canonAbs: d02Canon,
      firstCallId: 'd02-first',
      callIds: new Set(['d02-first', 'd02-second']),
      window: { hasTimestamps: true, startMs: d02Ts - 1000, endMs: d02Ts + 5000 },
    },
  );
  assert.equal(d02Matched, null, 'Must never pick a later callId checkpoint when firstCallId is missing');

  const d02LogsDir = join(tempAppData, 'brain', d02Conv, '.system_generated', 'logs');
  mkdirSync(d02LogsDir, { recursive: true });
  writeFileSync(d02File, 'ab', 'utf-8');
  execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs')], {
    cwd: tempRoot,
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: d02Conv,
      workspacePaths: [rwRepo],
      toolCall: { id: 'd02-second', name: 'write_file', args: { Path: d02File } },
    }),
    env: { ...process.env, PLUGIN_DATA: tempDataDir },
    encoding: 'utf-8',
  });
  writeFileSync(d02File, '', 'utf-8');
  writeFileSync(
    join(d02LogsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: new Date(d02Ts - 100).toISOString(), content: 'Two writes' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: new Date(d02Ts).toISOString(),
        tool_calls: [
          { id: 'd02-first', name: 'write_file', args: { Path: d02File, Content: 'ab', Overwrite: true } },
          { id: 'd02-second', name: 'write_file', args: { Path: d02File, Content: '', Overwrite: true } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'd02-first', content: `Wrote ${d02File}` }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'd02-second', content: `Wrote ${d02File}` }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateRewindCaches();
  const d02Info = getRewindInfo(d02Conv, rwRepo);
  assert.equal(d02Info.turnSnapshots[1]?.hasExactSnapshot, false, 'Turn with missing first-op snapshot must NOT claim hasExactSnapshot');
  assert.equal(d02Info.turnSnapshots[1]?.snapshotFiles, 0);

  // Unborn HEAD (no commits yet): rewinding a staged new file must fall back to `git rm --cached`, and Undo must restore it
  const unbornRepo = join(tempRoot, 'unborn-rewind-repo');
  initGitRepo(unbornRepo);
  const unbornFile = join(unbornRepo, 'first.ts');
  writeFileSync(unbornFile, 'export const first = 1;\n', 'utf-8');
  execFileSync('git', ['add', 'first.ts'], { cwd: unbornRepo });
  const unbornRw = await rewindChanges({ workspace: unbornRepo, scope: 'git', relPath: 'first.ts' });
  assert.equal(unbornRw.ok, true, `Unborn HEAD staged file rewind failed: ${unbornRw.error}`);
  assert.equal(existsSync(unbornFile), false);
  assert.equal(execFileSync('git', ['status', '--porcelain', '--', 'first.ts'], { cwd: unbornRepo, encoding: 'utf-8' }).trim(), '');
  assert.ok(unbornRw.undoId);
  const unbornUndo = await undoRewind({ workspace: unbornRepo, undoId: unbornRw.undoId });
  assert.equal(unbornUndo.ok, true, `Unborn HEAD undo failed: ${unbornUndo.error}`);
  assert.equal(readFileSync(unbornFile, 'utf-8'), 'export const first = 1;\n');
  assert.equal(execFileSync('git', ['show', ':first.ts'], { cwd: unbornRepo, encoding: 'utf-8' }), 'export const first = 1;\n');

  // v2.2.3 D01: Merge-conflict (`UU`) file must be rejected instead of clearing unmerged index stages
  const conflictRepo = join(tempRoot, 'conflict-rewind-repo');
  initGitRepo(conflictRepo);
  const conflictFile = join(conflictRepo, 'merge.txt');
  writeFileSync(conflictFile, 'base\n', 'utf-8');
  execFileSync('git', ['add', 'merge.txt'], { cwd: conflictRepo });
  execFileSync('git', ['commit', '-m', 'base'], { cwd: conflictRepo, stdio: 'ignore' });
  execFileSync('git', ['checkout', '-b', 'side'], { cwd: conflictRepo, stdio: 'ignore' });
  writeFileSync(conflictFile, 'theirs\n', 'utf-8');
  execFileSync('git', ['commit', '-am', 'theirs'], { cwd: conflictRepo, stdio: 'ignore' });
  execFileSync('git', ['checkout', 'main'], { cwd: conflictRepo, stdio: 'ignore' });
  writeFileSync(conflictFile, 'ours\n', 'utf-8');
  execFileSync('git', ['commit', '-am', 'ours'], { cwd: conflictRepo, stdio: 'ignore' });
  try {
    execFileSync('git', ['merge', 'side'], { cwd: conflictRepo, stdio: 'ignore' });
  } catch {
    // Expected merge conflict
  }
  const preStages = execFileSync('git', ['ls-files', '-u', '--', 'merge.txt'], { cwd: conflictRepo, encoding: 'utf-8' }).trim().split('\n').filter(Boolean);
  assert.equal(preStages.length, 3, 'Expected 3 unmerged conflict stages');
  const conflictRw = await rewindChanges({ workspace: conflictRepo, scope: 'git', relPath: 'merge.txt' });
  assert.equal(conflictRw.ok, false, 'Rewinding an unmerged conflict file must be rejected');
  assert.match(conflictRw.error || '', /合并冲突|冲突/);
  const postStages = execFileSync('git', ['ls-files', '-u', '--', 'merge.txt'], { cwd: conflictRepo, encoding: 'utf-8' }).trim().split('\n').filter(Boolean);
  assert.equal(postStages.length, 3, 'Rejected conflict rewind must preserve all 3 unmerged stages');

  // v2.2.3 D02: Unresolved (cancelled/aborted) native edit_file must NOT run reverse-patch
  const d02UnresConv = 'b1111111-2222-4333-8444-555555555555';
  const d02UnresLogs = join(tempAppData, 'brain', d02UnresConv, '.system_generated', 'logs');
  mkdirSync(d02UnresLogs, { recursive: true });
  const unresFile = join(rwRepo, 'unresolved-native.ts');
  writeFileSync(unresFile, 'export const mode = "REAL_VALUE";\n', 'utf-8');
  writeFileSync(
    join(d02UnresLogs, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Cancelled edit' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            id: 'unres-1',
            name: 'edit_file',
            args: { Path: canonicalizePath(unresFile), Target: 'export const mode = "NEVER_WRITTEN";', Replacement: 'export const mode = "REAL_VALUE";' },
          },
        ],
      }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateRewindCaches();
  const unresRw = await rewindChanges({ workspace: rwRepo, scope: 'turn', conversationId: d02UnresConv, turnNumber: 1, relPath: 'unresolved-native.ts' });
  assert.equal(unresRw.ok, false, 'Unconfirmed native edit_file without snapshot must refuse reverse-patch');
  assert.equal(readFileSync(unresFile, 'utf-8'), 'export const mode = "REAL_VALUE";\n');

  // v2.2.3 D03: When first op has NO callId (skipped >2MB) and second op has callId or later step ts, never accept second checkpoint
  const d03Conv = 'c1111111-2222-4333-8444-555555555555';
  const d03Logs = join(tempAppData, 'brain', d03Conv, '.system_generated', 'logs');
  mkdirSync(d03Logs, { recursive: true });
  const d03File = join(rwRepo, 'd03-nocallid.ts');
  const d03BaseTs = Date.now();
  writeFileSync(d03File, 'intermediate\n', 'utf-8');
  execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs')], {
    cwd: tempRoot,
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: d03Conv,
      workspacePaths: [rwRepo],
      toolCall: { id: 'd03-second-call', name: 'write_file', args: { Path: d03File } },
    }),
    env: { ...process.env, PLUGIN_DATA: tempDataDir },
    encoding: 'utf-8',
  });
  writeFileSync(d03File, 'final\n', 'utf-8');
  writeFileSync(
    join(d03Logs, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: new Date(d03BaseTs - 500).toISOString(), content: 'Two writes without first id' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: new Date(d03BaseTs - 200).toISOString(),
        tool_calls: [
          { name: 'write_file', args: { Path: canonicalizePath(d03File), Content: 'intermediate\n', Overwrite: true } },
          { id: 'd03-second-call', name: 'write_file', args: { Path: canonicalizePath(d03File), Content: 'final\n', Overwrite: true } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', content: `Wrote ${canonicalizePath(d03File)}` }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'd03-second-call', content: `Wrote ${canonicalizePath(d03File)}` }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateRewindCaches();
  const d03Info = getRewindInfo(d03Conv, rwRepo);
  assert.equal(d03Info.turnSnapshots[1]?.hasExactSnapshot, false, 'Must exclude later callId snapshot even when first op has no callId');
  assert.equal(d03Info.turnSnapshots[1]?.snapshotFiles, 0);

  // v2.2.3 D04 (POSIX): Trailing space in filename must not collide with trimmed sibling in Hook or transcript
  if (process.platform !== 'win32') {
    const spaceRepo = join(tempRoot, 'trailing-space-repo');
    initGitRepo(spaceRepo);
    const plainNote = join(spaceRepo, 'note.txt');
    const spacedNote = join(spaceRepo, 'note.txt ');
    writeFileSync(plainNote, 'PLAIN-CONTENT\n', 'utf-8');
    writeFileSync(spacedNote, 'SPACED-BEFORE\n', 'utf-8');
    const spConv = 'd1111111-2222-4333-8444-555555555555';
    const spLogs = join(tempAppData, 'brain', spConv, '.system_generated', 'logs');
    mkdirSync(spLogs, { recursive: true });
    execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs')], {
      cwd: tempRoot,
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: spConv,
        workspacePaths: [spaceRepo],
        toolCall: { id: 'sp-1', name: 'write_file', args: { Path: spacedNote } },
      }),
      env: { ...process.env, PLUGIN_DATA: tempDataDir },
      encoding: 'utf-8',
    });
    writeFileSync(spacedNote, 'SPACED-AFTER\n', 'utf-8');
    writeFileSync(
      join(spLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Edit trailing-space file' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ id: 'sp-1', name: 'write_file', args: { Path: spacedNote, Content: 'SPACED-AFTER\n', Overwrite: true } }],
        }),
        JSON.stringify({ type: 'GENERIC', tool_call_id: 'sp-1', content: `Wrote ${spacedNote}` }),
      ].join('\n') + '\n',
      'utf-8',
    );
    invalidateRewindCaches();
    const spRw = await rewindChanges({ workspace: spaceRepo, scope: 'turn', conversationId: spConv, turnNumber: 1, relPath: 'note.txt ' });
    assert.equal(spRw.ok, true, `Trailing-space file rewind failed: ${spRw.error}`);
    assert.equal(readFileSync(spacedNote, 'utf-8'), 'SPACED-BEFORE\n');
    assert.equal(readFileSync(plainNote, 'utf-8'), 'PLAIN-CONTENT\n', 'Sibling note.txt must remain completely untouched');
  }

  // v2.2.3 D05 & D08 (POSIX): Git HEAD restore preserves restrictive 0600/0700 perms; Turn restore preserves 0755 on deleted script
  if (process.platform !== 'win32') {
    const permRepo = join(tempRoot, 'perm-rewind-repo');
    initGitRepo(permRepo);
    const secretFile = join(permRepo, 'secret.env');
    const privScript = join(permRepo, 'run.sh');
    writeFileSync(secretFile, 'TOKEN=old\n', 'utf-8');
    writeFileSync(privScript, '#!/bin/sh\necho old\n', 'utf-8');
    chmodSync(privScript, 0o755);
    execFileSync('git', ['add', '.'], { cwd: permRepo });
    execFileSync('git', ['commit', '-m', 'init perms'], { cwd: permRepo, stdio: 'ignore' });
    chmodSync(secretFile, 0o600);
    chmodSync(privScript, 0o700);
    writeFileSync(secretFile, 'TOKEN=new\n', 'utf-8');
    writeFileSync(privScript, '#!/bin/sh\necho new\n', 'utf-8');
    const secRw = await rewindChanges({ workspace: permRepo, scope: 'git', relPath: 'secret.env' });
    assert.equal(secRw.ok, true, `0600 file rewind failed: ${secRw.error}`);
    assert.equal(statSync(secretFile).mode & 0o777, 0o600, 'Git HEAD restore must NOT widen 0600 to 0644');
    const scrRw = await rewindChanges({ workspace: permRepo, scope: 'git', relPath: 'run.sh' });
    assert.equal(scrRw.ok, true, `0700 script rewind failed: ${scrRw.error}`);
    assert.equal(statSync(privScript).mode & 0o777, 0o700, 'Git HEAD restore must NOT widen 0700 to 0755');

    // D08: Deleted 0755 script restored via Turn snapshot keeps 0755
    const delScript = join(permRepo, 'deploy.sh');
    writeFileSync(delScript, '#!/bin/sh\necho v1\n', 'utf-8');
    chmodSync(delScript, 0o755);
    const delConv = 'e2222222-3333-4444-8555-666666666666';
    const delLogs = join(tempAppData, 'brain', delConv, '.system_generated', 'logs');
    mkdirSync(delLogs, { recursive: true });
    execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs')], {
      cwd: tempRoot,
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: delConv,
        workspacePaths: [permRepo],
        toolCall: { id: 'del-sh-1', name: 'write_file', args: { Path: delScript } },
      }),
      env: { ...process.env, PLUGIN_DATA: tempDataDir },
      encoding: 'utf-8',
    });
    rmSync(delScript);
    writeFileSync(
      join(delLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Edit then delete script' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ id: 'del-sh-1', name: 'write_file', args: { Path: canonicalizePath(delScript), Content: '#!/bin/sh\necho v2\n', Overwrite: true } }],
        }),
        JSON.stringify({ type: 'GENERIC', tool_call_id: 'del-sh-1', content: `Wrote ${canonicalizePath(delScript)}` }),
      ].join('\n') + '\n',
      'utf-8',
    );
    invalidateRewindCaches();
    const delScrRw = await rewindChanges({ workspace: permRepo, scope: 'turn', conversationId: delConv, turnNumber: 1, relPath: 'deploy.sh' });
    assert.equal(delScrRw.ok, true, `Deleted script turn rewind failed: ${delScrRw.error}`);
    assert.equal(statSync(delScript).mode & 0o777, 0o755, 'Turn snapshot restore of deleted script must preserve 0755');
  }

  // v2.2.3 D09: Case-only rename must fail cleanly with git mv hint instead of misleading symlink error
  const caseRepo = join(tempRoot, 'case-rename-repo');
  initGitRepo(caseRepo);
  writeFileSync(join(caseRepo, 'CaseFile.txt'), 'hello case\n', 'utf-8');
  execFileSync('git', ['add', 'CaseFile.txt'], { cwd: caseRepo });
  execFileSync('git', ['commit', '-m', 'init case'], { cwd: caseRepo, stdio: 'ignore' });
  execFileSync('git', ['mv', 'CaseFile.txt', 'CaseFile.tmp'], { cwd: caseRepo });
  execFileSync('git', ['mv', 'CaseFile.tmp', 'casefile.txt'], { cwd: caseRepo });
  const caseRw = await rewindChanges({ workspace: caseRepo, scope: 'git', relPath: 'casefile.txt' });
  assert.equal(caseRw.ok, false, 'Case-only rename rewind must be rejected cleanly');
  assert.match(caseRw.error || '', /大小写|git mv/);
  assert.equal(readFileSync(join(caseRepo, 'casefile.txt'), 'utf-8'), 'hello case\n', 'Case-only rename file must not be deleted');

  // v2.2.3 D10: Staged-then-deleted new file (`AD`) can be reverted (unstaged) and undone cleanly
  const adRepo = join(tempRoot, 'ad-rewind-repo');
  initGitRepo(adRepo);
  writeFileSync(join(adRepo, 'base.txt'), 'base\n', 'utf-8');
  execFileSync('git', ['add', 'base.txt'], { cwd: adRepo });
  execFileSync('git', ['commit', '-m', 'init ad'], { cwd: adRepo, stdio: 'ignore' });
  const adFile = join(adRepo, 'staged-gone.ts');
  writeFileSync(adFile, 'export const gone = 1;\n', 'utf-8');
  execFileSync('git', ['add', 'staged-gone.ts'], { cwd: adRepo });
  rmSync(adFile);
  const adRw = await rewindChanges({ workspace: adRepo, scope: 'git', relPath: 'staged-gone.ts' });
  assert.equal(adRw.ok, true, `AD file rewind failed: ${adRw.error}`);
  assert.equal(execFileSync('git', ['status', '--porcelain', '--', 'staged-gone.ts'], { cwd: adRepo, encoding: 'utf-8' }).trim(), '');
  assert.ok(adRw.undoId);
  const adUndo = await undoRewind({ workspace: adRepo, undoId: adRw.undoId });
  assert.equal(adUndo.ok, true, `AD file undo failed: ${adUndo.error}`);
  assert.equal(existsSync(adFile), false, 'AD undo must keep working tree file absent while restoring staged blob');
  assert.equal(execFileSync('git', ['show', ':staged-gone.ts'], { cwd: adRepo, encoding: 'utf-8' }), 'export const gone = 1;\n');

  // v2.2.3 revised D01: Aborted native write_file/edit_file with PreToolUse snapshot must NOT delete user draft or overwrite user edit
  const abortedConv = 'd1111111-2222-4333-8444-555555555555';
  const abortedLogs = join(tempAppData, 'brain', abortedConv, '.system_generated', 'logs');
  mkdirSync(abortedLogs, { recursive: true });
  const userDraftFile = join(rwRepo, 'user-draft-after-abort.ts');
  const userEditedFile = join(rwRepo, 'user-edited-after-abort.ts');
  writeFileSync(userEditedFile, 'export const v = "before";\n', 'utf-8');
  const abortedTs = Date.now();
  execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs')], {
    cwd: tempRoot,
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: abortedConv,
      workspacePaths: [rwRepo],
      toolCall: { id: 'aborted-create-1', name: 'write_file', args: { Path: userDraftFile } },
    }),
    env: { ...process.env, PLUGIN_DATA: tempDataDir },
    encoding: 'utf-8',
  });
  execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs')], {
    cwd: tempRoot,
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: abortedConv,
      workspacePaths: [rwRepo],
      toolCall: { id: 'aborted-edit-1', name: 'edit_file', args: { Path: userEditedFile } },
    }),
    env: { ...process.env, PLUGIN_DATA: tempDataDir },
    encoding: 'utf-8',
  });
  // Native tool calls aborted (no GENERIC receipt), then user creates draft & edits existing file manually
  writeFileSync(userDraftFile, 'export const draft = "precious user work";\n', 'utf-8');
  writeFileSync(userEditedFile, 'export const v = "manual user edit";\n', 'utf-8');
  writeFileSync(
    join(abortedLogs, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: new Date(abortedTs - 500).toISOString(), content: 'Aborted native ops' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: new Date(abortedTs + 100).toISOString(),
        tool_calls: [
          { id: 'aborted-create-1', name: 'write_file', args: { Path: canonicalizePath(userDraftFile), Content: 'agent draft\n' } },
          { id: 'aborted-edit-1', name: 'edit_file', args: { Path: canonicalizePath(userEditedFile), Target: 'before', Replacement: 'agent' } },
        ],
      }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateRewindCaches();
  const abortedTurnRw = await rewindChanges({ workspace: rwRepo, scope: 'turn', conversationId: abortedConv, turnNumber: 1 });
  assert.equal(abortedTurnRw.ok, false, 'Rewinding a turn with only unconfirmed native ops must fail safely');
  assert.equal(existsSync(userDraftFile), true, 'User-created draft must NOT be deleted when native write_file never confirmed');
  assert.equal(readFileSync(userDraftFile, 'utf-8'), 'export const draft = "precious user work";\n');
  assert.equal(readFileSync(userEditedFile, 'utf-8'), 'export const v = "manual user edit";\n', 'User manual edit must NOT be overwritten when native edit_file never confirmed');

  // If a later confirmed write_file in the same turn actually created the file, turn rewind should still delete it
  const confirmedAfterAbortConv = 'd2222222-2222-4333-8444-555555555555';
  const confirmedLogs = join(tempAppData, 'brain', confirmedAfterAbortConv, '.system_generated', 'logs');
  mkdirSync(confirmedLogs, { recursive: true });
  const retryCreatedFile = join(rwRepo, 'retry-created.ts');
  const retryTs = Date.now();
  execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs')], {
    cwd: tempRoot,
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: confirmedAfterAbortConv,
      workspacePaths: [rwRepo],
      toolCall: { id: 'retry-create-1', name: 'write_file', args: { Path: retryCreatedFile } },
    }),
    env: { ...process.env, PLUGIN_DATA: tempDataDir },
    encoding: 'utf-8',
  });
  writeFileSync(retryCreatedFile, 'export const created = true;\n', 'utf-8');
  writeFileSync(
    join(confirmedLogs, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: new Date(retryTs - 500).toISOString(), content: 'Retry create' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: new Date(retryTs + 100).toISOString(),
        tool_calls: [
          { id: 'retry-create-1', name: 'write_file', args: { Path: canonicalizePath(retryCreatedFile), Content: 'export const created = true;\n' } },
          { id: 'retry-create-2', name: 'write_file', args: { Path: canonicalizePath(retryCreatedFile), Content: 'export const created = true;\n' } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'retry-create-2', content: `Created ${canonicalizePath(retryCreatedFile)}` }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateRewindCaches();
  const retryRw = await rewindChanges({ workspace: rwRepo, scope: 'turn', conversationId: confirmedAfterAbortConv, turnNumber: 1, relPath: 'retry-created.ts' });
  assert.equal(retryRw.ok, true, `Confirmed create rewind failed: ${retryRw.error}`);
  assert.equal(existsSync(retryCreatedFile), false, 'Confirmed newly created file must still be deleted on turn rewind');

  // Intent-to-add (`git add -N`, porcelain status ` A`) must succeed on git rewind and restore cleanly on Undo
  const itaFile = join(rwRepo, 'intent-new.ts');
  writeFileSync(itaFile, 'export const intentAdded = 1;\n', 'utf-8');
  execFileSync('git', ['add', '-N', 'intent-new.ts'], { cwd: rwRepo });
  const itaStatusBefore = execFileSync('git', ['status', '--porcelain=v1', '--', 'intent-new.ts'], { cwd: rwRepo, encoding: 'utf-8' });
  assert.equal(itaStatusBefore.slice(0, 2), ' A', 'git add -N should produce intent-to-add status " A"');
  const itaRw = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'intent-new.ts' });
  assert.equal(itaRw.ok, true, `Intent-to-add git rewind failed: ${itaRw.error}`);
  assert.equal(existsSync(itaFile), false, 'Intent-to-add file must be deleted after git rewind');
  const itaStatusAfter = execFileSync('git', ['status', '--porcelain=v1', '--', 'intent-new.ts'], { cwd: rwRepo, encoding: 'utf-8' }).trim();
  assert.equal(itaStatusAfter, '', 'Intent-to-add index entry must be cleared after git rewind');
  assert.ok(itaRw.undoId);
  const itaUndo = await undoRewind({ workspace: rwRepo, undoId: itaRw.undoId });
  assert.equal(itaUndo.ok, true, `Intent-to-add undo failed: ${itaUndo.error}`);
  assert.equal(readFileSync(itaFile, 'utf-8'), 'export const intentAdded = 1;\n', 'Undo must restore intent-to-add file contents');
  const itaStatusRestored = execFileSync('git', ['status', '--porcelain=v1', '--', 'intent-new.ts'], { cwd: rwRepo, encoding: 'utf-8' });
  assert.equal(itaStatusRestored.slice(0, 2), ' A', 'Undo must preserve intent-to-add status " A" instead of staged "AM"');
  const itaCachedDiff = execFileSync('git', ['diff', '--cached', '--name-only', '--', 'intent-new.ts'], { cwd: rwRepo, encoding: 'utf-8' }).trim();
  assert.equal(itaCachedDiff, '', 'Undo of intent-to-add file must keep git diff --cached empty');
  execFileSync('git', ['rm', '-f', '--ignore-unmatch', 'intent-new.ts'], { cwd: rwRepo, stdio: 'ignore' });
  rmSync(itaFile, { force: true });

  // D01: Unconfirmed write_file followed by user draft + confirmed edit_file in the same turn must NEVER use the unconfirmed snapshot to delete the user draft
  const mixedConv = 'd3333333-2222-4333-8444-555555555555';
  const mixedLogs = join(tempAppData, 'brain', mixedConv, '.system_generated', 'logs');
  mkdirSync(mixedLogs, { recursive: true });
  const mixedSnapFile = join(rwRepo, 'unconf-then-edit-snap.ts');
  const mixedRevFile = join(rwRepo, 'unconf-then-edit-rev.ts');
  const mixedTs = Date.now();
  for (const [id, file] of [['mixed-unconf-w1', mixedSnapFile], ['mixed-unconf-w2', mixedRevFile]] as const) {
    execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs')], {
      cwd: tempRoot,
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: mixedConv,
        workspacePaths: [rwRepo],
        toolCall: { id, name: 'write_file', args: { Path: file } },
      }),
      env: { ...process.env, PLUGIN_DATA: tempDataDir },
      encoding: 'utf-8',
    });
  }
  // User manually creates both drafts after the unconfirmed writes
  writeFileSync(mixedSnapFile, 'export const draft = "user work";\n', 'utf-8');
  writeFileSync(mixedRevFile, 'export const draft = "user rev work";\n', 'utf-8');
  // Confirmed edit on mixedSnapFile captures its own PreToolUse snapshot; mixedRevFile has no snapshot for its confirmed edit
  execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs')], {
    cwd: tempRoot,
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: mixedConv,
      workspacePaths: [rwRepo],
      toolCall: { id: 'mixed-conf-e1', name: 'edit_file', args: { Path: mixedSnapFile } },
    }),
    env: { ...process.env, PLUGIN_DATA: tempDataDir },
    encoding: 'utf-8',
  });
  writeFileSync(mixedSnapFile, 'export const draft = "agent edit";\n', 'utf-8');
  writeFileSync(mixedRevFile, 'export const draft = "agent rev edit";\n', 'utf-8');
  writeFileSync(
    join(mixedLogs, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: new Date(mixedTs - 500).toISOString(), content: 'Unconfirmed write then confirmed edit' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: new Date(mixedTs + 100).toISOString(),
        tool_calls: [
          { id: 'mixed-unconf-w1', name: 'write_file', args: { Path: canonicalizePath(mixedSnapFile), Content: 'agent draft\n' } },
          { id: 'mixed-conf-e1', name: 'edit_file', args: { Path: canonicalizePath(mixedSnapFile), Target: '"user work"', Replacement: '"agent edit"' } },
          { id: 'mixed-unconf-w2', name: 'write_file', args: { Path: canonicalizePath(mixedRevFile), Content: 'agent rev draft\n' } },
          { id: 'mixed-conf-e2', name: 'edit_file', args: { Path: canonicalizePath(mixedRevFile), Target: '"user rev work"', Replacement: '"agent rev edit"' } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'mixed-conf-e1', content: `Made 1 replacement in ${canonicalizePath(mixedSnapFile)} starting at line 1` }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'mixed-conf-e2', content: `Made 1 replacement in ${canonicalizePath(mixedRevFile)} starting at line 1` }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateRewindCaches();
  const mixedSnapRw = await rewindChanges({ workspace: rwRepo, scope: 'turn', conversationId: mixedConv, turnNumber: 1, relPath: 'unconf-then-edit-snap.ts' });
  assert.equal(mixedSnapRw.ok, true, `Confirmed edit rewind with snapshot failed: ${mixedSnapRw.error}`);
  assert.equal(existsSync(mixedSnapFile), true, 'User draft must NOT be deleted when an earlier write_file was unconfirmed');
  assert.equal(readFileSync(mixedSnapFile, 'utf-8'), 'export const draft = "user work";\n');
  const mixedRevRw = await rewindChanges({ workspace: rwRepo, scope: 'turn', conversationId: mixedConv, turnNumber: 1, relPath: 'unconf-then-edit-rev.ts' });
  assert.equal(mixedRevRw.ok, true, `Confirmed edit rewind without snapshot failed: ${mixedRevRw.error}`);
  assert.equal(existsSync(mixedRevFile), true, 'User draft must NOT be deleted via earlier unconfirmed snapshot fallback');
  assert.equal(readFileSync(mixedRevFile, 'utf-8'), 'export const draft = "user rev work";\n');
  rmSync(mixedSnapFile, { force: true });
  rmSync(mixedRevFile, { force: true });

  // D04 (POSIX): Undo must detect chmod changes made after rewind and refuse to clobber the new executable bit
  if (process.platform !== 'win32') {
    const chmodUndoFile = join(rwRepo, 'chmod-after-rewind.sh');
    writeFileSync(chmodUndoFile, '#!/bin/sh\necho head\n', { encoding: 'utf-8', mode: 0o644 });
    chmodSync(chmodUndoFile, 0o644);
    execFileSync('git', ['add', 'chmod-after-rewind.sh'], { cwd: rwRepo });
    execFileSync('git', ['commit', '-m', 'add chmod undo test'], { cwd: rwRepo, stdio: 'ignore' });
    writeFileSync(chmodUndoFile, '#!/bin/sh\necho dirty\n', 'utf-8');
    const chmodUndoRw = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'chmod-after-rewind.sh' });
    assert.equal(chmodUndoRw.ok, true, `Rewind before chmod test failed: ${chmodUndoRw.error}`);
    assert.ok(chmodUndoRw.undoId);
    chmodSync(chmodUndoFile, 0o755);
    const chmodUndoBlocked = await undoRewind({ workspace: rwRepo, undoId: chmodUndoRw.undoId });
    assert.equal(chmodUndoBlocked.ok, false, 'Undo must refuse to overwrite post-rewind chmod changes');
    assert.ok(chmodUndoBlocked.error?.includes('权限发生变动'), `Expected permission conflict error, got: ${chmodUndoBlocked.error}`);
    assert.equal(statSync(chmodUndoFile).mode & 0o777, 0o755, 'User-set 0755 mode must remain intact after blocked Undo');
    chmodSync(chmodUndoFile, 0o644);
  }

  // D08: Sidecar saveUndoRecord must respect `.rewind-gc.lock` and roll back disk changes instead of writing unlocked
  const lockProbeContent = 'export function compute(x: number) {\n  return x + 999;\n}\n';
  writeFileSync(rwExisting, lockProbeContent, 'utf-8');
  const sidecarLockPath = join(tempDataDir, '.rewind-gc.lock');
  writeFileSync(sidecarLockPath, 'held-by-test', 'utf-8');
  try {
    const lockedSaveRw = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'service.ts' });
    assert.equal(lockedSaveRw.ok, false, 'Rewind must fail safely when storage lock stays held past waitMs');
    assert.ok(lockedSaveRw.error?.includes('正被占用'), `Expected lock contention error, got: ${lockedSaveRw.error}`);
    assert.equal(readFileSync(rwExisting, 'utf-8'), lockProbeContent, 'Disk file must be restored when Undo record persistence cannot acquire lock');
  } finally {
    rmSync(sidecarLockPath, { force: true });
    execFileSync('git', ['checkout', '--', 'service.ts'], { cwd: rwRepo, stdio: 'ignore' });
  }

  // D02: After `git mv api.ts impl.ts` + creating a new untracked `api.ts` wrapper,
  // rewinding `impl.ts` must NOT overwrite `api.ts`, and rewinding `api.ts` must NOT restore HEAD / break the rename.
  const splitOrigFile = join(rwRepo, 'split-api.ts');
  const splitMovedFile = join(rwRepo, 'split-impl.ts');
  writeFileSync(splitOrigFile, 'export const api = "head-impl";\n', 'utf-8');
  execFileSync('git', ['add', 'split-api.ts'], { cwd: rwRepo });
  execFileSync('git', ['commit', '-m', 'add split-api'], { cwd: rwRepo, stdio: 'ignore' });
  execFileSync('git', ['mv', 'split-api.ts', 'split-impl.ts'], { cwd: rwRepo });
  const wrapperContent = 'export * from "./split-impl";\n';
  writeFileSync(splitOrigFile, wrapperContent, 'utf-8');
  try {
    const revMoved = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'split-impl.ts' });
    assert.equal(revMoved.ok, false, 'Rewinding renamed file must refuse when original path is occupied');
    assert.ok(revMoved.error?.includes('已被其他文件占用'), `Expected occupied original path error, got: ${revMoved.error}`);
    assert.equal(readFileSync(splitOrigFile, 'utf-8'), wrapperContent, 'New wrapper at original path must remain intact');
    assert.equal(existsSync(splitMovedFile), true, 'Renamed target file must remain intact');

    const revWrapper = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'split-api.ts' });
    assert.equal(revWrapper.ok, false, 'Rewinding untracked file at renamed HEAD path must refuse instead of restoring HEAD');
    assert.ok(revWrapper.error?.includes('Git HEAD'), `Expected untracked+HEAD conflict error, got: ${revWrapper.error}`);
    assert.equal(readFileSync(splitOrigFile, 'utf-8'), wrapperContent, 'Wrapper content must not be overwritten with HEAD');
    const splitStatus = execFileSync('git', ['status', '--porcelain=v1', '--', 'split-api.ts', 'split-impl.ts'], { cwd: rwRepo, encoding: 'utf-8' });
    assert.ok(splitStatus.includes('R  split-api.ts -> split-impl.ts'), `Staged rename must stay intact, got: ${splitStatus}`);
  } finally {
    execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: rwRepo, stdio: 'ignore' });
    rmSync(splitMovedFile, { force: true });
  }

  // D09: If `.rewind-gc.lock` stays busy when undoRewind marks `consumed: true`, UI must stop offering that Undo
  // and a second click must cleanly report already-consumed (then flush to disk on next locked write).
  const undoLockContent = 'export function compute(x: number) {\n  return x + 777;\n}\n';
  writeFileSync(rwExisting, undoLockContent, 'utf-8');
  const preLockRw = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'service.ts' });
  assert.equal(preLockRw.ok, true, `Setup rewind for D09 failed: ${preLockRw.error}`);
  assert.ok(preLockRw.undoId);
  writeFileSync(sidecarLockPath, 'held-by-test', 'utf-8');
  try {
    const lockedUndo = await undoRewind({ workspace: rwRepo, undoId: preLockRw.undoId });
    assert.equal(lockedUndo.ok, true, `Undo with busy final lock must still succeed: ${lockedUndo.error}`);
    assert.equal(readFileSync(rwExisting, 'utf-8'), undoLockContent);
    const infoAfterLockedUndo = getRewindInfo('', rwRepo);
    assert.notEqual(infoAfterLockedUndo.lastUndo?.undoId, preLockRw.undoId, 'Consumed Undo must not reappear after lock timeout');
    const secondUndo = await undoRewind({ workspace: rwRepo, undoId: preLockRw.undoId });
    assert.equal(secondUndo.ok, false, 'Duplicate Undo after in-process consumption must be rejected');
    assert.ok(secondUndo.error?.includes('已撤销过'), `Expected already-consumed error, got: ${secondUndo.error}`);
  } finally {
    rmSync(sidecarLockPath, { force: true });
  }
  // Next locked write flushes the pending consumed flag to rewind-undo.json on disk
  const flushRw = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'service.ts' });
  assert.equal(flushRw.ok, true, `Follow-up rewind to flush D09 failed: ${flushRw.error}`);
  const persistedUndoRaw = JSON.parse(readFileSync(join(tempDataDir, 'rewind-undo.json'), 'utf-8')) as {
    records?: Array<{ undoId: string; consumed?: boolean }>;
  };
  const flushedRec = (persistedUndoRaw.records || []).find((r) => r.undoId === preLockRw.undoId);
  assert.equal(flushedRec?.consumed, true, 'Pending consumed flag must flush to disk on next locked write');
  execFileSync('git', ['checkout', '--', 'service.ts'], { cwd: rwRepo, stdio: 'ignore' });

  // D01 (20261209): Staged deletion (`D `) paired with an edited untracked local file (`??`) at the same path
  // must collect all porcelain entries for that path and refuse rewind instead of overwriting local edits with HEAD.
  const rmCachedFile = join(rwRepo, 'cached-config.json');
  writeFileSync(rmCachedFile, '{"env":"head"}\n', 'utf-8');
  execFileSync('git', ['add', 'cached-config.json'], { cwd: rwRepo });
  execFileSync('git', ['commit', '-m', 'add cached-config'], { cwd: rwRepo, stdio: 'ignore' });
  execFileSync('git', ['rm', '--cached', 'cached-config.json'], { cwd: rwRepo, stdio: 'ignore' });
  const localConfigContent = '{"env":"local-secret"}\n';
  writeFileSync(rmCachedFile, localConfigContent, 'utf-8');
  try {
    const revDual = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'cached-config.json' });
    assert.equal(revDual.ok, false, 'Rewinding path with both staged delete (D ) and untracked (??) must be refused');
    assert.equal(readFileSync(rmCachedFile, 'utf-8'), localConfigContent, 'Local untracked file must not be overwritten with HEAD');
    const dualStatus = execFileSync('git', ['status', '--porcelain=v1', '-uall', '--', 'cached-config.json'], { cwd: rwRepo, encoding: 'utf-8' });
    assert.ok(dualStatus.includes('D  cached-config.json') && dualStatus.includes('?? cached-config.json'), `Staged delete and untracked status must stay intact, got: ${dualStatus}`);
  } finally {
    execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: rwRepo, stdio: 'ignore' });
  }

  // D02 (20261209): Without a PreToolUse snapshot, reverse-patch Turn rewind must verify lossless UTF-8 round-trip
  // and skip non-UTF-8 files (e.g. Latin-1 0xE9) instead of corrupting untouched bytes into U+FFFD (EF BF BD).
  const latin1File = join(rwRepo, 'i18n.properties');
  const latin1Bytes = Buffer.concat([
    Buffer.from('greeting=caf', 'ascii'),
    Buffer.from([0xe9]),
    Buffer.from('\nport=9090\n', 'ascii'),
  ]);
  writeFileSync(latin1File, latin1Bytes);
  const latin1ConvId = '44444444-5555-6666-7777-888888888888';
  const latin1LogsDir = join(tempAppData, 'brain', latin1ConvId, '.system_generated', 'logs');
  mkdirSync(latin1LogsDir, { recursive: true });
  writeFileSync(
    join(latin1LogsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-09T10:00:00Z', content: 'Update port' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-09T10:00:01Z',
        tool_calls: [
          {
            id: 'call_latin1_edit',
            name: 'edit_file',
            args: { Path: canonicalizePath(latin1File), Target: 'port=8080', Replacement: 'port=9090' },
          },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'call_latin1_edit', content: 'Successfully edited i18n.properties' }),
    ].join('\n') + '\n',
    'utf-8',
  );
  try {
    const latin1Rw = await rewindChanges({
      workspace: rwRepo,
      scope: 'turn',
      conversationId: latin1ConvId,
      turnNumber: 1,
      relPath: 'i18n.properties',
    });
    assert.equal(latin1Rw.ok, false, 'Reverse-patch rewind on non-UTF-8 file without snapshot must skip/fail safely');
    assert.ok(
      (latin1Rw.skippedFiles || []).some((s) => s.reason.includes('UTF-8')) || Boolean(latin1Rw.error?.includes('UTF-8')),
      `Expected non-UTF-8 skip reason, got: ${JSON.stringify(latin1Rw)}`,
    );
    assert.equal(
      readFileSync(latin1File).equals(latin1Bytes),
      true,
      'Untouched Latin-1 byte 0xE9 must remain byte-for-byte intact (not corrupted to EF BF BD)',
    );
  } finally {
    rmSync(latin1File, { force: true });
  }

  // D1 (20261210): Staged delete (`D `) for a `.gitignore`d local file only emits `D ` (no `??`).
  // Rewind MUST refuse to overwrite the existing local copy with HEAD, while still restoring truly deleted files.
  const gitignorePath = join(rwRepo, '.gitignore');
  const ignoredConf = join(rwRepo, 'config.local');
  writeFileSync(ignoredConf, 'tracked=v1\n', 'utf-8');
  execFileSync('git', ['add', 'config.local'], { cwd: rwRepo });
  execFileSync('git', ['commit', '-m', 'add tracked config.local'], { cwd: rwRepo, stdio: 'ignore' });
  writeFileSync(gitignorePath, 'config.local\n', 'utf-8');
  execFileSync('git', ['rm', '--cached', 'config.local'], { cwd: rwRepo, stdio: 'ignore' });
  writeFileSync(ignoredConf, 'local=v2\n', 'utf-8');
  try {
    const ignoredStatus = execFileSync('git', ['status', '--porcelain=v1', '-uall', '--', 'config.local'], { cwd: rwRepo, encoding: 'utf-8' });
    assert.equal(ignoredStatus.trim(), 'D  config.local', 'Ignored local copy after git rm --cached should emit only staged delete `D `');
    const blockedIgnoredRw = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'config.local' });
    assert.equal(blockedIgnoredRw.ok, false, 'Rewinding staged-deleted file with existing ignored local copy must be refused');
    assert.equal(readFileSync(ignoredConf, 'utf-8'), 'local=v2\n', 'Existing ignored local copy must NOT be overwritten with HEAD');
    const afterBlockedStatus = execFileSync('git', ['status', '--porcelain=v1', '-uall', '--', 'config.local'], { cwd: rwRepo, encoding: 'utf-8' });
    assert.equal(afterBlockedStatus.trim(), 'D  config.local', 'Staged delete status must remain intact after refusal');

    // Once the local file is actually gone from disk, restoring staged delete from HEAD still works
    rmSync(ignoredConf);
    const restoredDeletedRw = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'config.local' });
    assert.equal(restoredDeletedRw.ok, true, `Truly deleted staged-delete file must still restore: ${restoredDeletedRw.error}`);
    assert.equal(readFileSync(ignoredConf, 'utf-8'), 'tracked=v1\n');
    const cleanAfterRestore = execFileSync('git', ['status', '--porcelain=v1', '-uall', '--', 'config.local'], { cwd: rwRepo, encoding: 'utf-8' }).trim();
    assert.equal(cleanAfterRestore, '');
  } finally {
    execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: rwRepo, stdio: 'ignore' });
    rmSync(gitignorePath, { force: true });
  }

  // D3 (20261210): Rewinding a clean committed file in session/git scope must refuse as a no-op
  // instead of rewriting identical HEAD bytes and replacing the previous real Undo entry.
  writeFileSync(rwExisting, 'export function compute(x: number) {\n  return x + 123;\n}\n', 'utf-8');
  const realRwForUndo = await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'service.ts' });
  assert.equal(realRwForUndo.ok, true, `Setup rewind for D3 failed: ${realRwForUndo.error}`);
  const prevUndoId = getRewindInfo('', rwRepo).lastUndo?.undoId;
  assert.equal(prevUndoId, realRwForUndo.undoId, 'Last Undo must point to the real rewind');
  const cleanSessionRw = await rewindChanges({ workspace: rwRepo, scope: 'session', relPath: 'important.ts' });
  assert.equal(cleanSessionRw.ok, false, 'Rewinding a clean committed file must fail cleanly instead of succeeding as a no-op');
  assert.ok(cleanSessionRw.error?.includes('没有未提交的 Git 变更'), `Expected clean-file error, got: ${cleanSessionRw.error}`);
  assert.equal(getRewindInfo('', rwRepo).lastUndo?.undoId, prevUndoId, 'Clean-file rewind attempt must NOT clobber the previous real Undo');

  console.log('   ✓ Rewind Time-Machine, parallel hooks, reverse-patch, rename/staged Git, symlink & non-Git guards passed');
}
