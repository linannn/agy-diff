import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { canonicalizePath } from '../../src/server/path-safety.ts';
import { loadAgentEditsState } from '../../src/server/prefs-store.ts';
import { getRewindInfo, loadRewindIndex, rewindChanges } from '../../src/server/rewind-engine.ts';
import { buildTurnView, getConversationEditedPaths } from '../../src/server/transcript-tracker.ts';
import { discoverSessionTargets } from '../../src/server/worktree-discovery.ts';
import type { TestContext } from './harness.ts';

export async function run(ctx: TestContext): Promise<void> {
  const { REPO_ROOT, tempRoot, tempDataDir, tempAppData, initGitRepo } = ctx;
  console.log('13. Testing agy-fast compatibility (Eager/Lazy apply_edits, cross-repo/non-Git snapshots, bestEffort/verify/no-op/dryRun, parallel receipts & rewind)...');
  {
    const afHostRepo = join(tempRoot, 'af-host-repo');
    const afExtRepo = join(tempRoot, 'af-ext-repo');
    const afPlainDir = join(tempRoot, 'af-plain-dir');
    initGitRepo(afHostRepo);
    initGitRepo(afExtRepo);
    mkdirSync(join(afHostRepo, 'src'), { recursive: true });
    mkdirSync(join(afExtRepo, 'src'), { recursive: true });
    mkdirSync(afPlainDir, { recursive: true });

    const hostRelFile = join(afHostRepo, 'src', 'host.ts');
    const extExisting = join(afExtRepo, 'src', 'service.ts');
    const extNew = join(afExtRepo, 'src', 'created.ts');
    const extNoop = join(afExtRepo, 'src', 'noop.ts');
    const extFailed = join(afExtRepo, 'src', 'failed.ts');
    const extVerify = join(afExtRepo, 'src', 'verify-edit.ts');
    const extReplaceAll = join(afExtRepo, 'src', 'replace-all.ts');
    const plainFile = join(afPlainDir, 'notes.ts');
    const outsideEscape = join(tempRoot, 'should-not-snapshot.ts');

    writeFileSync(hostRelFile, 'export const hostVal = 1;\n', 'utf-8');
    writeFileSync(extExisting, 'export function greet() {\n  return "old";\n}\n', 'utf-8');
    writeFileSync(extNoop, 'export const SAME = 1;\n', 'utf-8');
    writeFileSync(extFailed, 'export const FAIL_ME = 1;\n', 'utf-8');
    writeFileSync(extVerify, 'export const VERIFY = 1;\n', 'utf-8');
    writeFileSync(extReplaceAll, 'export const a = "foo";\nexport const b = "foo";\n', 'utf-8');
    writeFileSync(plainFile, 'export const plain = "v1";\n', 'utf-8');
    writeFileSync(outsideEscape, 'export const secret = true;\n', 'utf-8');

    execFileSync('git', ['add', '.'], { cwd: afHostRepo });
    execFileSync('git', ['commit', '-m', 'init host'], { cwd: afHostRepo, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: afExtRepo });
    execFileSync('git', ['commit', '-m', 'init ext'], { cwd: afExtRepo, stdio: 'ignore' });

    const afConvId = 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb';
    const afLogsDir = join(tempAppData, 'brain', afConvId, '.system_generated', 'logs');
    mkdirSync(afLogsDir, { recursive: true });

    const runHookJson = (event: string, payloadObj: unknown, dataDirOverride = tempDataDir): string => execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs'), '--event', event],
      {
        cwd: tempRoot,
        env: { ...process.env, PLUGIN_DATA: dataDirOverride },
        input: JSON.stringify(payloadObj),
        encoding: 'utf-8',
      },
    );

    const beforeCkpts = loadRewindIndex().entries.length;

    // 13a. Unrelated call_mcp_tool & dryRun apply_edits MUST early-exit with zero snapshots / zero agent-edits
    const unrelatedOut = runHookJson('PreToolUse', {
      conversationId: afConvId,
      workspacePaths: [afHostRepo],
      toolCall: { id: 'mcp-other', name: 'call_mcp_tool', args: { ServerName: 'other_srv', ToolName: 'apply_edits', Arguments: { edits: [{ path: extExisting, create: 'x' }] } } },
    });
    assert.deepEqual(JSON.parse(unrelatedOut.trim()), { decision: 'allow' });
    runHookJson('PreToolUse', {
      conversationId: afConvId,
      workspacePaths: [afHostRepo],
      toolCall: { id: 'ae-dry', name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: afExtRepo, dryRun: true, edits: [{ path: 'src/service.ts', hunks: [{ target: 'old', replacement: 'dry' }] }] } },
    });
    runHookJson('PostToolUse', {
      conversationId: afConvId,
      workspacePaths: [afHostRepo],
      toolCall: { id: 'ae-dry', name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: afExtRepo, dryRun: 'true', edits: [{ path: 'src/service.ts', hunks: [{ target: 'old', replacement: 'dry' }] }] } },
    });
    assert.equal(loadRewindIndex().entries.length, beforeCkpts, 'Unrelated call_mcp_tool and dryRun must not capture snapshots');
    assert.equal(Boolean(loadAgentEditsState()?.editsByConversation?.[afConvId]?.length), false, 'dryRun must not write agent-edits');

    // 13b. Eager apply_edits targeting external repo with cross-repo args.cwd + relative escape & .git guards
    const tAfTurn1 = new Date().toISOString();
    const eagerArgs = {
      cwd: afExtRepo,
      bestEffort: true,
      edits: [
        { path: 'src/service.ts', hunks: [{ target: 'return "old";', replacement: 'return "new";' }] },
        { path: 'src/created.ts', create: 'export const createdByAgyFast = true;\n' },
        { path: 'src/noop.ts', hunks: [{ target: 'SAME = 1', replacement: 'SAME = 1' }] },
        { path: 'src/failed.ts', hunks: [{ target: 'NOT_PRESENT', replacement: 'X' }] },
        { path: '.git/config', hunks: [{ target: 'a', replacement: 'b' }] },
        { path: '../should-not-snapshot.ts', hunks: [{ target: 'true', replacement: 'false' }] },
      ],
    };
    const preEagerOut = runHookJson('PreToolUse', {
      conversationId: afConvId,
      workspacePaths: [afHostRepo],
      stepIdx: 10,
      toolCall: { id: 'ae-eager-1', name: 'mcp_agy-fast_fast_apply_edits', args: eagerArgs },
    });
    assert.deepEqual(JSON.parse(preEagerOut.trim()), { decision: 'allow' });

    // Simulate bestEffort partial disk mutation: service.ts updated, created.ts created, noop.ts & failed.ts untouched
    writeFileSync(extExisting, 'export function greet() {\n  return "new";\n}\n', 'utf-8');
    writeFileSync(extNew, 'export const createdByAgyFast = true;\n', 'utf-8');

    const postEagerOut = runHookJson('PostToolUse', {
      conversationId: afConvId,
      workspacePaths: [afHostRepo],
      stepIdx: 10,
      error: 'Partial edit applied (2/4 file(s) written, 1 unchanged; 1 file(s) failed)',
      toolCall: { id: 'ae-eager-1', name: 'mcp_agy-fast_fast_apply_edits', args: eagerArgs },
    });
    assert.equal(postEagerOut.trim(), '{}');

    const afIndex = loadRewindIndex().entries.filter((e) => e.conversationId === afConvId);
    const snapPaths = new Set(afIndex.map((e) => e.canonAbs));
    assert.equal(snapPaths.has(canonicalizePath(extExisting)), true, 'Cross-repo args.cwd existing file must be snapshotted');
    assert.equal(snapPaths.has(canonicalizePath(extNew)), true, 'Cross-repo args.cwd new file must be snapshotted (existed=false)');
    assert.equal(snapPaths.has(canonicalizePath(outsideEscape)), false, 'Relative ../ escape from args.cwd must NOT be snapshotted');
    assert.equal(afIndex.some((e) => e.canonAbs.includes('.git')), false, '.git internal path must NOT be snapshotted');

    const afHookState1 = loadAgentEditsState();
    const recorded1 = new Set((afHookState1?.editsByConversation?.[afConvId] || []).map((p) => canonicalizePath(p)));
    assert.equal(recorded1.has(canonicalizePath(extExisting)), true, 'bestEffort written file must be recorded in agent-edits');
    assert.equal(recorded1.has(canonicalizePath(extNew)), true, 'bestEffort created file must be recorded in agent-edits');
    assert.equal(recorded1.has(canonicalizePath(extNoop)), false, 'unchanged no-op file must NOT be recorded in agent-edits');
    assert.equal(recorded1.has(canonicalizePath(extFailed)), false, 'bestEffort failed file must NOT be recorded in agent-edits');
    assert.equal(canonicalizePath(afHookState1?.conversationWorkspaces?.[afConvId] || ''), canonicalizePath(afHostRepo), 'Cross-repo apply_edits must NOT overwrite conversation anchor workspace');

    // 13c. Lazy call_mcp_tool targeting a non-Git plain folder with JSON-string Arguments & JSON-string edits + oldText/newText aliases
    const lazyArgs = {
      ServerName: 'agy-fast_fast',
      ToolName: 'apply_edits',
      Arguments: JSON.stringify({
        cwd: afPlainDir,
        edits: JSON.stringify([{ path: 'notes.ts', hunks: [{ oldText: 'v1', newText: 'v2' }] }]),
      }),
    };
    runHookJson('PreToolUse', {
      conversationId: afConvId,
      workspacePaths: [afHostRepo],
      stepIdx: 11,
      toolCall: { id: 'ae-lazy-1', name: 'call_mcp_tool', args: lazyArgs },
    });
    writeFileSync(plainFile, 'export const plain = "v2";\n', 'utf-8');
    runHookJson('PostToolUse', {
      conversationId: afConvId,
      workspacePaths: [afHostRepo],
      stepIdx: 11,
      toolCall: { id: 'ae-lazy-1', name: 'call_mcp_tool', args: lazyArgs },
    });
    assert.equal(
      (loadAgentEditsState()?.editsByConversation?.[afConvId] || []).map((p) => canonicalizePath(p)).includes(canonicalizePath(plainFile)),
      true,
      'Lazy call_mcp_tool edit in non-Git directory must be recorded',
    );
    assert.equal(
      loadRewindIndex().entries.some((e) => e.conversationId === afConvId && e.canonAbs === canonicalizePath(plainFile)),
      true,
      'Non-Git directory edit via apply_edits must be snapshotted',
    );

    // 13d. Standalone PostToolUse fallback (no Pre snapshot) with omitted Applied list in Partial edit applied
    const omittedOkFile = join(afExtRepo, 'src', 'omitted-ok.ts');
    const omittedFailFile = join(afExtRepo, 'src', 'omitted-fail.ts');
    runHookJson('PostToolUse', {
      conversationId: afConvId,
      workspacePaths: [afHostRepo],
      error: 'Partial edit applied (1/2 file(s) written; 1 file(s) failed — do NOT re-send applied files):\n\nFailed:\n- src/omitted-fail.ts hunk #1: target not found\n\nApplied: 1 file(s) written (list omitted to preserve failure diagnostics).',
      toolCall: {
        id: 'ae-omitted-standalone',
        name: 'mcp_agy-fast_fast_apply_edits',
        args: {
          cwd: afExtRepo,
          bestEffort: true,
          edits: [
            { path: 'src/omitted-ok.ts', create: 'export const ok = 1;\n' },
            { path: 'src/omitted-fail.ts', hunks: [{ target: 'x', replacement: 'y' }] },
          ],
        },
      },
    });
    const recorded2 = new Set((loadAgentEditsState()?.editsByConversation?.[afConvId] || []).map((p) => canonicalizePath(p)));
    assert.equal(recorded2.has(canonicalizePath(omittedOkFile)), true, 'Standalone partial error with omitted Applied list must record non-failed file');
    assert.equal(recorded2.has(canonicalizePath(omittedFailFile)), false, 'Standalone partial error must exclude failed file');

    // 13e. Transcript parsing: realistic timestamp envelopes, no callId, parallel ERROR from manage_task,
    // Partial edit applied, Verify FAIL (still written), unchanged no-op, dryRun, Atomic edit aborted, omitted cwd fallback, and replaceAll Turn 2
    writeFileSync(extVerify, 'export const VERIFY = 2;\n', 'utf-8');
    writeFileSync(hostRelFile, 'export const hostVal = 2;\n', 'utf-8');
    writeFileSync(extReplaceAll, 'export const a = "bar";\nexport const b = "bar";\n', 'utf-8');

    const tAfTurn2 = new Date(Date.now() + 80).toISOString();
    writeFileSync(
      join(afLogsDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: tAfTurn1, content: '<USER_REQUEST>Apply agy-fast edits across repos</USER_REQUEST>' }),
        // Parallel mixed call WITHOUT callId: manage_task ERROR + apply_edits Partial edit applied + dryRun
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: tAfTurn1,
          tool_calls: [
            { name: 'manage_task', args: { Action: 'kill', TaskId: 't1' } },
            { name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: afExtRepo, dryRun: true, edits: [{ path: 'src/failed.ts', hunks: [{ target: '1', replacement: '9' }] }] } },
            {
              name: 'mcp_agy-fast_fast_apply_edits',
              args: {
                cwd: afExtRepo,
                bestEffort: true,
                edits: [
                  { path: 'src/service.ts', hunks: [{ target: 'return "old";', replacement: 'return "new";' }] },
                  { path: 'src/created.ts', create: 'export const createdByAgyFast = true;\n' },
                  { path: 'src/noop.ts', hunks: [{ target: 'SAME = 1', replacement: 'SAME = 1' }] },
                  { path: 'src/failed.ts', hunks: [{ target: 'NOT_PRESENT', replacement: 'X' }] },
                ],
              },
            },
          ],
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'ERROR',
          content: 'Created At: 2026-12-01T10:00:00+08:00\nCompleted At: 2026-12-01T10:00:01+08:00\nEncountered error in step execution: cannot kill task "t1"',
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'DONE',
          content: 'Created At: 2026-12-01T10:00:00+08:00\nCompleted At: 2026-12-01T10:00:01+08:00\nDry run validated 1 file(s) (0 files modified):\n- src/failed.ts: updated (1 match), lines +0',
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'ERROR',
          content: [
            'Created At: 2026-12-01T10:00:00+08:00',
            'Completed At: 2026-12-01T10:00:02+08:00',
            'Created At: 2026-12-01T10:00:00+08:00',
            'Completed At: 2026-12-01T10:00:02+08:00',
            'Encountered error in step execution: Partial edit applied (2/4 file(s) written, 1 unchanged; 1 file(s) failed — do NOT re-send applied files):',
            '',
            'Failed (retry all intended edits for these failed files; skip applied files):',
            '- src/failed.ts hunk #1: target text not found',
            '',
            'Applied:',
            '- src/service.ts: updated (1 match), lines +0',
            '- src/created.ts: created, lines +1',
            '- src/noop.ts: unchanged (no-op: replacement identical to target)',
          ].join('\n'),
        }),
        // Verify FAIL (status: DONE, files ARE written) + Atomic edit aborted (0 files modified)
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: tAfTurn1,
          tool_calls: [
            {
              name: 'mcp_agy-fast_fast_apply_edits',
              args: {
                cwd: afExtRepo,
                verify: 'npm test',
                edits: [{ path: 'src/verify-edit.ts', hunks: [{ target: 'VERIFY = 1', replacement: 'VERIFY = 2' }] }],
              },
            },
          ],
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'DONE',
          content: 'Created At: 2026-12-01T10:00:03+08:00\nCompleted At: 2026-12-01T10:00:04+08:00\nApplied edits to 1 file(s): [VERIFY FAIL (exit 1) — fix before proceeding]\n- src/verify-edit.ts: updated (1 match), lines +0\n\nVerify [FAIL (exit 1) in 50ms] `npm test`:\nAssertionError',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: tAfTurn1,
          tool_calls: [
            {
              name: 'mcp_agy-fast_fast_apply_edits',
              args: {
                cwd: afExtRepo,
                edits: [{ path: 'src/failed.ts', hunks: [{ target: 'MISSING', replacement: 'NOPE' }] }],
              },
            },
          ],
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'ERROR',
          content: 'Created At: 2026-12-01T10:00:05+08:00\nCompleted At: 2026-12-01T10:00:06+08:00\nEncountered error in step execution: Atomic edit aborted (0 files modified):\nRetry the full corrected batch.\n- src/failed.ts hunk #1: target text not found',
        }),
        // Lazy call_mcp_tool on non-Git folder + omitted cwd relative edit in host repo
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: tAfTurn1,
          tool_calls: [
            { name: 'call_mcp_tool', args: lazyArgs },
            {
              name: 'mcp_agy-fast_fast_apply_edits',
              args: { edits: [{ path: 'src/host.ts', hunks: [{ target: 'hostVal = 1', replacement: 'hostVal = 2' }] }] },
            },
          ],
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'DONE',
          content: 'Created At: 2026-12-01T10:00:07+08:00\nCompleted At: 2026-12-01T10:00:08+08:00\nApplied edits to 1 file(s):\n- notes.ts: updated (1 match), lines +0',
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'DONE',
          content: 'Created At: 2026-12-01T10:00:08+08:00\nCompleted At: 2026-12-01T10:00:09+08:00\nApplied edits to 1 file(s):\n- src/host.ts: updated (1 match), lines +0',
        }),
        // Turn 2: no PreToolUse snapshot, replaceAll: true MUST refuse reverse-patch safely!
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: tAfTurn2, content: '<USER_REQUEST>Global replaceAll without snapshot</USER_REQUEST>' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: tAfTurn2,
          tool_calls: [
            {
              name: 'mcp_agy-fast_fast_apply_edits',
              args: {
                cwd: afExtRepo,
                edits: [{ path: 'src/replace-all.ts', hunks: [{ target: '"foo"', replacement: '"bar"', replaceAll: true }] }],
              },
            },
          ],
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'DONE',
          content: 'Created At: 2026-12-01T10:01:00+08:00\nCompleted At: 2026-12-01T10:01:01+08:00\nApplied edits to 1 file(s):\n- src/replace-all.ts: updated (2 matches), lines +0',
        }),
      ].join('\n') + '\n',
      'utf-8',
    );

    const afEdited = getConversationEditedPaths(afConvId, { fallbackCwd: afHostRepo });
    assert.equal(afEdited.paths.has(canonicalizePath(extExisting)), true, 'Transcript must include bestEffort written file');
    assert.equal(afEdited.paths.has(canonicalizePath(extNew)), true, 'Transcript must include bestEffort created file');
    assert.equal(afEdited.paths.has(canonicalizePath(extVerify)), true, 'Transcript must include verify-failed written file');
    assert.equal(afEdited.paths.has(canonicalizePath(plainFile)), true, 'Transcript must include lazy call_mcp_tool non-Git file');
    assert.equal(afEdited.paths.has(canonicalizePath(hostRelFile)), true, 'Transcript must resolve omitted-cwd relative path via fallbackCwd');
    assert.equal(afEdited.paths.has(canonicalizePath(extNoop)), false, 'Transcript must exclude unchanged (no-op) file');
    assert.equal(afEdited.paths.has(canonicalizePath(extFailed)), false, 'Transcript must exclude bestEffort/aborted/dryRun failed file');

    // Turn view & AST cards for external repo (and host repo for omitted-cwd relative edit)
    const afTurnView = await buildTurnView(afConvId, afExtRepo, 1);
    assert.equal(afTurnView.hasTurns, true);
    const turnPaths = new Set(afTurnView.files.map((f) => f.path));
    assert.deepEqual([...turnPaths].sort(), ['src/created.ts', 'src/service.ts', 'src/verify-edit.ts']);
    const hostTurnView = await buildTurnView(afConvId, afHostRepo, 1);
    assert.deepEqual(hostTurnView.files.map((f) => f.path), ['src/host.ts'], 'Omitted-cwd relative edit must resolve to host anchor repo only');
    const svcCard = afTurnView.files.find((f) => f.path === 'src/service.ts');
    assert.ok(svcCard && svcCard.added >= 1 && svcCard.removed >= 1 && svcCard.methods?.some((m) => m.name === 'greet'), 'Turn card must compute hunks & AST methods for apply_edits');

    // Multi-project auto-follow discovers afExtRepo from agy-fast edits
    const afDisc = await discoverSessionTargets({
      anchorWorkspace: afHostRepo,
      orderedSessionPaths: afEdited.orderedPaths,
      skipCache: true,
    });
    assert.equal(afDisc.selectedRoot, canonicalizePath(afExtRepo), 'Session auto-follow must discover and select external repo edited via agy-fast');

    // Rewind Turn 1 on non-Git folder using PreToolUse snapshot (no callId in transcript -> timestamp window match!)
    const plainRwInfo = getRewindInfo(afConvId, afPlainDir);
    assert.equal(plainRwInfo.turnSnapshots[1]?.hasExactSnapshot, true, 'Non-Git folder must match PreToolUse snapshot for apply_edits');
    const plainRewind = await rewindChanges({ workspace: afPlainDir, scope: 'turn', conversationId: afConvId, turnNumber: 1 });
    assert.equal(plainRewind.ok, true, `Non-Git apply_edits rewind failed: ${plainRewind.error}`);
    assert.ok(readFileSync(plainFile, 'utf-8').includes('"v1"'), 'Non-Git file must be restored to pre-edit snapshot');

    // Rewind Turn 1 on external repo: restores service.ts & removes created.ts via PreToolUse snapshots
    const extRewind = await rewindChanges({ workspace: afExtRepo, scope: 'turn', conversationId: afConvId, turnNumber: 1, relPath: 'src/service.ts' });
    assert.equal(extRewind.ok, true, `Cross-repo apply_edits rewind failed: ${extRewind.error}`);
    assert.ok(readFileSync(extExisting, 'utf-8').includes('"old"'), 'Cross-repo service.ts must restore to "old"');
    const extNewRewind = await rewindChanges({ workspace: afExtRepo, scope: 'turn', conversationId: afConvId, turnNumber: 1, relPath: 'src/created.ts' });
    assert.equal(extNewRewind.ok, true);
    assert.equal(existsSync(extNew), false, 'Created file via apply_edits must be deleted on turn rewind');

    // Turn 2 replaceAll: true without PreToolUse snapshot MUST safely refuse reverse-patch,
    // AND Turn View must reflect BOTH matched lines instead of only 1!
    const repAllTurnView = await buildTurnView(afConvId, afExtRepo, 2);
    const repAllCard = repAllTurnView.files.find((f) => f.path === 'src/replace-all.ts');
    assert.ok(repAllCard && repAllCard.added === 2 && repAllCard.removed === 2, `replaceAll card must count all 2 occurrences (got +${repAllCard?.added}/-${repAllCard?.removed})`);
    const repAllRewind = await rewindChanges({ workspace: afExtRepo, scope: 'turn', conversationId: afConvId, turnNumber: 2 });
    assert.equal(repAllRewind.ok, false, 'replaceAll without snapshot must refuse reverse-patch');
    assert.ok(/replaceAll/.test(repAllRewind.error || ''), `Expected replaceAll refusal reason, got: ${repAllRewind.error}`);
    assert.equal(readFileSync(extReplaceAll, 'utf-8'), 'export const a = "bar";\nexport const b = "bar";\n', 'replaceAll file must stay untouched when reverse-patch is refused');

    // 13f. Security: leaf symlinks (abs & rel) + parent-symlink escape MUST be rejected in apply_edits snapshots & PostToolUse!
    const secretOutsideDir = join(tempRoot, 'af-secret-outside');
    mkdirSync(secretOutsideDir, { recursive: true });
    const secretOutsideFile = join(secretOutsideDir, 'secret.txt');
    writeFileSync(secretOutsideFile, 'TOP_SECRET_CONTENT\n', 'utf-8');
    const relLeafLink = join(afExtRepo, 'src', 'leaf-link.ts');
    const parentSymDir = join(afExtRepo, 'symdir');
    let symOk = false;
    try {
      symlinkSync(secretOutsideFile, relLeafLink, 'file');
      symlinkSync(secretOutsideDir, parentSymDir, 'dir');
      symOk = true;
    } catch (err) {
      if (process.platform !== 'win32') throw err;
    }
    if (symOk) {
      const preSymCount = loadRewindIndex().entries.length;
      const symEditsArgs = {
        cwd: afExtRepo,
        edits: [
          { path: 'src/leaf-link.ts', hunks: [{ target: 'TOP', replacement: 'X' }] },
          { path: relLeafLink, hunks: [{ target: 'TOP', replacement: 'X' }] },
          { path: join(parentSymDir, 'secret.txt'), hunks: [{ target: 'TOP', replacement: 'X' }] },
        ],
      };
      runHookJson('PreToolUse', {
        conversationId: afConvId,
        workspacePaths: [afHostRepo],
        stepIdx: 20,
        toolCall: { id: 'ae-sym-1', name: 'mcp_agy-fast_fast_apply_edits', args: symEditsArgs },
      });
      assert.equal(loadRewindIndex().entries.length, preSymCount, 'Leaf symlinks and parent-symlink escapes MUST NOT be snapshotted');
      runHookJson('PostToolUse', {
        conversationId: afConvId,
        workspacePaths: [afHostRepo],
        stepIdx: 20,
        toolCall: { id: 'ae-sym-1', name: 'mcp_agy-fast_fast_apply_edits', args: symEditsArgs },
      });
      const recAfterSym = new Set((loadAgentEditsState()?.editsByConversation?.[afConvId] || []).map((p) => canonicalizePath(p)));
      assert.equal(recAfterSym.has(canonicalizePath(secretOutsideFile)), false, 'Symlink target outside workspace must NOT be recorded in agent-edits');
    }

    // 13g. >2MB file skips PreToolUse snapshot safely, while PostToolUse still records the edit!
    const hugeFile = join(afExtRepo, 'src', 'huge.txt');
    writeFileSync(hugeFile, 'a'.repeat(2 * 1024 * 1024 + 128), 'utf-8');
    const preHugeCount = loadRewindIndex().entries.length;
    const hugeArgs = { cwd: afExtRepo, edits: [{ path: 'src/huge.txt', hunks: [{ target: 'aaaa', replacement: 'bbbb' }] }] };
    runHookJson('PreToolUse', {
      conversationId: afConvId,
      workspacePaths: [afHostRepo],
      stepIdx: 21,
      toolCall: { id: 'ae-huge-1', name: 'mcp_agy-fast_fast_apply_edits', args: hugeArgs },
    });
    assert.equal(loadRewindIndex().entries.length, preHugeCount, '>2MB file must skip PreToolUse snapshot');
    runHookJson('PostToolUse', {
      conversationId: afConvId,
      workspacePaths: [afHostRepo],
      stepIdx: 21,
      toolCall: { id: 'ae-huge-1', name: 'mcp_agy-fast_fast_apply_edits', args: hugeArgs },
    });
    assert.equal(
      (loadAgentEditsState()?.editsByConversation?.[afConvId] || []).map((p) => canonicalizePath(p)).includes(canonicalizePath(hugeFile)),
      true,
      '>2MB file must still be recorded by PostToolUse fallback',
    );

    // 13h. Hook default cwd priority matches agy-fast (workspacePaths[0] > payload.cwd) & ~ home expansion works!
    const homeDir = homedir();
    const homeRelTarget = join(afHostRepo, 'src', 'ws-priority.ts');
    writeFileSync(homeRelTarget, 'export const p = 1;\n', 'utf-8');
    runHookJson('PreToolUse', {
      conversationId: afConvId,
      workspacePaths: [afHostRepo],
      cwd: afExtRepo, // differs from workspacePaths[0]!
      stepIdx: 22,
      toolCall: { id: 'ae-ws-prio', name: 'mcp_agy-fast_fast_apply_edits', args: { edits: [{ path: 'src/ws-priority.ts', hunks: [{ target: '1', replacement: '2' }] }] } },
    });
    assert.equal(
      loadRewindIndex().entries.some((e) => e.toolCallId === 'ae-ws-prio' && e.canonAbs === canonicalizePath(homeRelTarget)),
      true,
      'Hook omitted-cwd resolution must prefer workspacePaths[0] over payload.cwd (matching agy-fast)',
    );
    if (afExtRepo.startsWith(homeDir)) {
      const tildeCwd = `~/${afExtRepo.slice(homeDir.length + 1)}`;
      runHookJson('PreToolUse', {
        conversationId: afConvId,
        workspacePaths: [afHostRepo],
        stepIdx: 23,
        toolCall: { id: 'ae-tilde', name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: tildeCwd, edits: [{ path: 'src/service.ts', hunks: [{ target: 'old', replacement: 'tilde' }] }] } },
      });
      assert.equal(
        loadRewindIndex().entries.some((e) => e.toolCallId === 'ae-tilde' && e.canonAbs === canonicalizePath(extExisting)),
        true,
        'Hook must expand ~/ in args.cwd matching agy-fast',
      );
    }

    // 13i. Adversarial transcript edge cases:
    // - Parallel no-callId batches with same basename (src/index.ts vs test/index.ts): exact path MUST win over basename
    // - Parallel aborting dryRun + succeeding real batch without callId: dryRun abort MUST NOT cancel real batch
    // - `Error: 'cwd' is required` rejection: MUST mark failed and stay out of Turn View / Rewind
    // - `Write failed (rollback incomplete)` and truncated `Failed:` in Partial edit applied: MUST NOT allow rewind on uncertain files
    // - Omitted cwd with NO recorded conversationWorkspaces across 2 worktrees having same file: MUST refuse guessed reverse-patch!
    const edgeConvId = 'cccccccc-1111-2222-3333-dddddddddddd';
    const edgeLogsDir = join(tempAppData, 'brain', edgeConvId, '.system_generated', 'logs');
    mkdirSync(edgeLogsDir, { recursive: true });
    const edgeRepoA = join(tempRoot, 'af-edge-a');
    const edgeRepoB = join(tempRoot, 'af-edge-b');
    initGitRepo(edgeRepoA);
    initGitRepo(edgeRepoB);
    mkdirSync(join(edgeRepoA, 'src'), { recursive: true });
    mkdirSync(join(edgeRepoA, 'test'), { recursive: true });
    writeFileSync(join(edgeRepoA, 'src', 'index.ts'), 'export const a = 1;\n', 'utf-8');
    writeFileSync(join(edgeRepoA, 'test', 'index.ts'), 'export const t = 1;\n', 'utf-8');
    writeFileSync(join(edgeRepoA, 'src', 'real-ok.ts'), 'export const ok = 2;\n', 'utf-8');
    writeFileSync(join(edgeRepoA, 'src', 'cwd-err.ts'), 'export const c = 1;\n', 'utf-8');
    writeFileSync(join(edgeRepoA, 'src', 'uncertain.ts'), 'export const u = 2;\n', 'utf-8');
    writeFileSync(join(edgeRepoA, 'src', 'shared-rel.ts'), 'export const s = 2;\n', 'utf-8');
    mkdirSync(join(edgeRepoB, 'src'), { recursive: true });
    writeFileSync(join(edgeRepoB, 'src', 'shared-rel.ts'), 'export const s = 2;\n', 'utf-8');

    const tEdge1 = new Date().toISOString();
    const tEdge2 = new Date(Date.now() + 30).toISOString();
    const tEdge3 = new Date(Date.now() + 60).toISOString();
    writeFileSync(
      join(edgeLogsDir, 'transcript_full.jsonl'),
      [
        // Turn 1: exact-path vs basename + aborting dryRun vs real batch + Error: 'cwd' is required
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: tEdge1, content: '<USER_REQUEST>Edge batch matching</USER_REQUEST>' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: tEdge1,
          tool_calls: [
            { name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: edgeRepoA, edits: [{ path: 'src/index.ts', create: 'x' }] } },
            { name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: edgeRepoA, edits: [{ path: 'test/index.ts', create: 'x' }] } },
          ],
        }),
        JSON.stringify({ type: 'GENERIC', status: 'ERROR', content: 'Encountered error in step execution: Atomic edit aborted (0 files modified):\n- test/index.ts: file already exists' }),
        JSON.stringify({ type: 'GENERIC', status: 'DONE', content: 'Applied edits to 1 file(s):\n- src/index.ts: created, lines +1' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: tEdge1,
          tool_calls: [
            { name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: edgeRepoA, dryRun: true, edits: [{ path: 'src/cwd-err.ts', hunks: [{ target: 'NOPE', replacement: 'X' }] }] } },
            { name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: edgeRepoA, edits: [{ path: 'src/real-ok.ts', hunks: [{ target: 'ok = 1', replacement: 'ok = 2' }] }] } },
          ],
        }),
        JSON.stringify({ type: 'GENERIC', status: 'ERROR', content: 'Encountered error in step execution: Atomic edit aborted (0 files modified):\n- src/cwd-err.ts hunk #1: target not found' }),
        JSON.stringify({ type: 'GENERIC', status: 'DONE', content: 'Applied edits to 1 file(s):\n- src/real-ok.ts: updated (1 match), lines +0' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: tEdge1,
          tool_calls: [
            { name: 'mcp_agy-fast_fast_apply_edits', args: { edits: [{ path: 'src/cwd-err.ts', hunks: [{ target: 'c = 1', replacement: 'c = 2' }] }] } },
          ],
        }),
        JSON.stringify({ type: 'GENERIC', status: 'ERROR', content: "Encountered error in step execution: Error: 'cwd' is required when MCP roots are unavailable." }),
        // Turn 2: Write failed (rollback incomplete) + Partial with truncated Failed & omitted Applied -> uncertain, MUST NOT rewind!
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: tEdge2, content: '<USER_REQUEST>Uncertain rollback</USER_REQUEST>' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: tEdge2,
          tool_calls: [
            { name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: edgeRepoA, edits: [{ path: 'src/uncertain.ts', hunks: [{ target: 'u = 1', replacement: 'u = 2' }] }] } },
          ],
        }),
        JSON.stringify({ type: 'GENERIC', status: 'ERROR', content: 'Encountered error in step execution: Write failed (rollback incomplete; inspect affected files before retrying): EIO' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: tEdge2,
          tool_calls: [
            {
              name: 'mcp_agy-fast_fast_apply_edits',
              args: {
                cwd: edgeRepoA,
                bestEffort: true,
                edits: [
                  { path: 'src/real-ok.ts', hunks: [{ target: 'ok = 1', replacement: 'ok = 2' }] },
                  { path: 'src/cwd-err.ts', hunks: [{ target: 'c = 1', replacement: 'c = 2' }] },
                ],
              },
            },
          ],
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'ERROR',
          content: 'Encountered error in step execution: Partial edit applied (1/2 file(s) written; 1 file(s) failed — do NOT re-send applied files):\n\nFailed:\n... (+1 more error(s) omitted)\n\nApplied: 1 file(s) written (list omitted to preserve failure diagnostics).',
        }),
        // Turn 3: Omitted cwd with NO saved conversationWorkspaces -> guessed cwd MUST refuse reverse-patch on sibling repo B!
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: tEdge3, content: '<USER_REQUEST>Guessed cwd edit</USER_REQUEST>' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: tEdge3,
          tool_calls: [
            { name: 'mcp_agy-fast_fast_apply_edits', args: { edits: [{ path: 'src/shared-rel.ts', hunks: [{ target: 's = 1', replacement: 's = 2' }] }] } },
          ],
        }),
        JSON.stringify({ type: 'GENERIC', status: 'DONE', content: 'Applied edits to 1 file(s):\n- src/shared-rel.ts: updated (1 match), lines +0' }),
      ].join('\n') + '\n',
      'utf-8',
    );

    const edgeTurn1 = await buildTurnView(edgeConvId, edgeRepoA, 1);
    assert.deepEqual(
      edgeTurn1.files.map((f) => f.path).sort(),
      ['src/index.ts', 'src/real-ok.ts'],
      'Exact path must win over shared basename, aborting dryRun must not kill sibling batch, and Error: cwd must be filtered out',
    );
    const edgeTurn2Rewind = await rewindChanges({ workspace: edgeRepoA, scope: 'turn', conversationId: edgeConvId, turnNumber: 2 });
    assert.equal(edgeTurn2Rewind.ok, false, 'Uncertain rollback-incomplete and truncated-partial edits MUST NOT be rewound');
    assert.equal(readFileSync(join(edgeRepoA, 'src', 'uncertain.ts'), 'utf-8'), 'export const u = 2;\n');
    const edgeTurn3Rewind = await rewindChanges({ workspace: edgeRepoB, scope: 'turn', conversationId: edgeConvId, turnNumber: 3 });
    assert.equal(edgeTurn3Rewind.ok, false, 'Omitted-cwd edit with no authoritative workspace and no snapshot MUST refuse reverse-patch on another worktree');
    assert.equal(readFileSync(join(edgeRepoB, 'src', 'shared-rel.ts'), 'utf-8'), 'export const s = 2;\n');
  }
  console.log('   ✓ agy-fast Eager/Lazy, cross-repo/non-Git snapshots, symlink/security guards, bestEffort/verify/no-op/dryRun & rewind passed');
}
