import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveZedDiffCwd } from '../../src/server/ide-diff-launcher.ts';
import { buildUrl, detectWorkspaceStacks, recommendIdeForWorkspace } from '../../src/server/ide-manager.ts';
import { canonicalizePath } from '../../src/server/path-safety.ts';
import { loadAgentEditsState, loadPrefs, rememberWorkspaceIde, savePrefs } from '../../src/server/prefs-store.ts';
import { buildTurnView, getSessionSingleFileDiff, getTurnSingleFileDiff } from '../../src/server/transcript-tracker.ts';
import { evaluateIdeMismatch, isIdeSuitableForStacks } from '../../src/shared/ide-fit.ts';
import type { TestContext } from './harness.ts';

export async function run(ctx: TestContext): Promise<void> {
  const { REPO_ROOT, tempRoot, tempDataDir, tempAppData, initGitRepo } = ctx;
  console.log('6. Testing transcript tracker: UTF-8 split chunking (P0-4), parallel tool calls (P1-1), out-of-workspace filtering (P1-4)...');
  const convId = '22222222-3333-4444-5555-666666666666';
  const txRepo = join(tempRoot, 'tx-repo');
  initGitRepo(txRepo);
  const cnFile = join(txRepo, '中文模块.ts');
  writeFileSync(cnFile, 'export const msg = "你好世界";\n', 'utf-8');
  const brainArtifact = join(tempRoot, 'implementation_plan.md');
  writeFileSync(brainArtifact, '# Plan\n', 'utf-8');

  const logsDir = join(tempAppData, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const txPath = join(logsDir, 'transcript_full.jsonl');

  // Parallel tool calls: c1 read_file errors ("does not exist"), c2 edit_file succeeds!
  const turn1Lines = [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>并发工具测试</USER_REQUEST>' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { id: 'c1', name: 'read_file', args: { Path: join(txRepo, 'missing.txt') } },
        { id: 'c2', name: 'edit_file', args: { Path: cnFile, Target: 'export const msg = "旧";', Replacement: 'export const msg = "你好世界";' } },
      ],
    }),
    JSON.stringify({ type: 'GENERIC', tool_call_id: 'c1', is_error: true, content: 'Error: file does not exist (no match)' }),
    JSON.stringify({ type: 'GENERIC', tool_call_id: 'c2', content: `Made 1 replacement in ${cnFile} starting at line 1 (+1/-1 lines).` }),
  ].join('\n') + '\n';

  // Split a 3-byte Chinese UTF-8 character right in the middle across two incremental appends (P0-4)!
  const turn1Buf = Buffer.from(turn1Lines, 'utf-8');
  const cnBytePos = turn1Buf.indexOf(Buffer.from('你好世界', 'utf-8'));
  assert.ok(cnBytePos > 0);
  const splitPoint = cnBytePos + 1; // Cuts right inside the 3-byte UTF-8 sequence of '你'!

  writeFileSync(txPath, turn1Buf.subarray(0, splitPoint));
  // Poll mid-write (incomplete UTF-8 chunk)
  await buildTurnView(convId, txRepo);
  // Finish writing remaining bytes
  appendFileSync(txPath, turn1Buf.subarray(splitPoint));

  // Append Turn 2 that ONLY edits an out-of-workspace brain artifact (P1-4)
  const turn2Lines = [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>仅写计划</USER_REQUEST>' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ id: 'c3', name: 'write_file', args: { Path: brainArtifact, Content: '# Updated Plan\n', Overwrite: true } }],
    }),
    JSON.stringify({ type: 'GENERIC', tool_call_id: 'c3', content: 'Updated file.' }),
  ].join('\n') + '\n';
  appendFileSync(txPath, turn2Lines, 'utf-8');

  const tv = await buildTurnView(convId, txRepo);
  assert.equal(tv.hasTurns, true);
  assert.equal(tv.turnsMeta.length, 1, 'Out-of-workspace brain artifact turn must be excluded from workspace turns');
  const cnCard = tv.files.find((f) => f.path === '中文模块.ts');
  assert.ok(cnCard, 'Parallel read_file error must NOT drop successful edit_file c2!');
  const addedText = cnCard.previewDiff?.hunks?.[0]?.lines.find((l) => l.type === 'add')?.text || '';
  assert.ok(addedText.includes('你好世界') && !addedText.includes('\uFFFD'), `UTF-8 split corrupted Chinese text: ${addedText}`);

  // Out-of-workspace & empty-workspace must be rejected by buildTurnView, getTurnSingleFileDiff & getSessionSingleFileDiff (P0-4)
  const emptyWsTurn = await buildTurnView(convId, '');
  assert.equal(emptyWsTurn.hasTurns, false, 'Empty workspace must never return turn edits');
  assert.equal(await getTurnSingleFileDiff(convId, '', brainArtifact, null, { full: true }), null);
  const outsideSessionDiff = await getSessionSingleFileDiff(convId, txRepo, brainArtifact, { full: true });
  assert.equal(outsideSessionDiff, null, 'getSessionSingleFileDiff must not return out-of-workspace files');
  console.log('   ✓ Transcript UTF-8 split, parallel tool calls, & workspace scoping passed');

  console.log('7. Testing portable multi-editor & cross-platform IDE recommendations / URLs...');
  const mockRunning = [
    { id: 'vscode', installed: true, running: true },
    { id: 'cursor', installed: true, running: true },
    { id: 'rustrover', installed: true, running: true },
    { id: 'pycharm', installed: true, running: true },
    { id: 'idea', installed: true, running: true },
    { id: 'zed', installed: true, running: true },
  ];
  const realWs = join(tempRoot, 'real-ws');
  mkdirSync(realWs, { recursive: true });
  writeFileSync(join(realWs, 'package.json'), '{}', 'utf-8');
  assert.equal(recommendIdeForWorkspace(mockRunning, realWs, [{ path: 'App.tsx', status: 'M' }]), 'vscode');

  const rustWs = join(tempRoot, 'rust-ws');
  mkdirSync(rustWs, { recursive: true });
  writeFileSync(join(rustWs, 'Cargo.toml'), '[package]\n', 'utf-8');
  assert.equal(recommendIdeForWorkspace(mockRunning, rustWs, [{ path: 'src/main.rs', status: 'M' }]), 'rustrover');

  const pyWs = join(tempRoot, 'py-ws');
  mkdirSync(pyWs, { recursive: true });
  writeFileSync(join(pyWs, 'pyproject.toml'), '[project]\n', 'utf-8');
  assert.equal(recommendIdeForWorkspace(mockRunning, pyWs, [{ path: 'app.py', status: 'M' }]), 'pycharm');

  // Cursor-only user gets Cursor cleanly on any language!
  const cursorOnly = [{ id: 'cursor', installed: true, running: true }];
  assert.equal(recommendIdeForWorkspace(cursorOnly, rustWs, [{ path: 'src/main.rs', status: 'M' }]), 'cursor');

  // Running only IntelliJ IDEA must NOT hijack a pure TypeScript/Web project when Zed is installed!
  const ideaRunningZedInstalled = [
    { id: 'idea', name: 'IntelliJ IDEA', shortName: 'IDEA', installed: true, running: true },
    { id: 'zed', name: 'Zed', shortName: 'Zed', installed: true, running: false },
  ];
  assert.equal(
    recommendIdeForWorkspace(ideaRunningZedInstalled, realWs, [{ path: 'App.tsx', status: 'M' }]),
    'zed',
    'Sole running IDEA must not override stack recommendation for a pure TS/Web repo',
  );

  // Stack detection & IDE mismatch evaluation (including mixed-stack & docs-only false-positive guards)
  const webStacks = detectWorkspaceStacks(realWs, [{ path: 'src/App.tsx', status: 'M' }]);
  assert.deepEqual(webStacks, ['web']);
  assert.equal(isIdeSuitableForStacks('idea', webStacks), false);
  assert.equal(isIdeSuitableForStacks('zed', webStacks), true);
  assert.equal(isIdeSuitableForStacks('idea', webStacks, 'src/Main.java'), true, 'Single Java file must bypass web mismatch');
  const mismatch = evaluateIdeMismatch({ ideId: 'idea', stacks: webStacks, ides: ideaRunningZedInstalled });
  assert.ok(mismatch, 'IDEA on pure TS/Web project must report mismatch');
  assert.equal(mismatch.primaryStack, 'web');
  assert.equal(mismatch.suggestedIdeId, 'zed');

  const mixedWs = join(tempRoot, 'mixed-jvm-web-ws');
  mkdirSync(mixedWs, { recursive: true });
  writeFileSync(join(mixedWs, 'pom.xml'), '<project/>', 'utf-8');
  writeFileSync(join(mixedWs, 'package.json'), '{}', 'utf-8');
  const mixedStacks = detectWorkspaceStacks(mixedWs, [{ path: 'src/App.tsx', status: 'M' }]);
  assert.equal(isIdeSuitableForStacks('idea', mixedStacks), true, 'Mixed JVM+Web repo must not false-positive warn for IDEA');

  const docsWs = join(tempRoot, 'docs-only-ws');
  mkdirSync(docsWs, { recursive: true });
  assert.deepEqual(detectWorkspaceStacks(docsWs, [{ path: 'README.md', status: 'M' }]), []);
  assert.equal(evaluateIdeMismatch({ ideId: 'idea', stacks: [], ides: ideaRunningZedInstalled }), null);

  // Zed `--diff` cwd resolution:
  // 1) If the target workspace (or its parent/worktree) is ALREADY open in a Zed window, route to that window!
  // 2) Only if NOT open in any Zed window, preserve Zed's active workspace (Project A) instead of injecting Project B.
  const zedProjA = join(tempRoot, 'zed-proj-a');
  const zedProjB = join(tempRoot, 'zed-proj-b');
  const zedProjBSub = join(zedProjB, 'packages', 'web');
  const zedProjBWt = join(zedProjB, '.worktrees', 'feat-x');
  mkdirSync(zedProjA, { recursive: true });
  mkdirSync(zedProjBSub, { recursive: true });
  mkdirSync(zedProjBWt, { recursive: true });
  assert.equal(resolveZedDiffCwd(zedProjB, [zedProjA, zedProjB]), zedProjB, 'Must route to Project B window when Project B is already open in Zed');
  assert.equal(resolveZedDiffCwd(zedProjBSub, [zedProjA, zedProjB]), zedProjB, 'Subdirectory of open Project B must route to Project B window');
  assert.equal(resolveZedDiffCwd(zedProjBWt, [zedProjA, zedProjB, zedProjBWt]), zedProjBWt, 'Exact worktree match must beat parent repo match');
  assert.equal(resolveZedDiffCwd(zedProjB, [zedProjA]), zedProjA, 'Unopened Project B must keep active Project A intact');
  assert.equal(resolveZedDiffCwd(zedProjB, [join(tempRoot, 'nonexistent-dir')]), zedProjB);
  assert.equal(resolveZedDiffCwd(zedProjB, []), zedProjB);

  // Symlinked workspace matches saved preference (use 'junction' on Windows!)
  const linkWs = join(tempRoot, 'link-ws');
  symlinkSync(realWs, linkWs, process.platform === 'win32' ? 'junction' : 'dir');
  rememberWorkspaceIde(canonicalizePath(realWs), 'zed');
  assert.equal(recommendIdeForWorkspace(mockRunning, linkWs, [{ path: 'a.ts', status: 'M' }]), 'zed', 'Symlinked workspace should hit saved pref');

  // Clearing a customCliPaths entry removes it cleanly from prefs; uiLang persists & sanitizes
  savePrefs({ customCliPaths: { cursor: '/opt/cursor' }, uiLang: 'en' });
  assert.equal(loadPrefs().customCliPaths.cursor, '/opt/cursor');
  assert.equal(loadPrefs().uiLang, 'en');
  savePrefs({ customCliPaths: { cursor: '' }, uiLang: 'invalid-lang' });
  assert.equal(loadPrefs().customCliPaths.cursor, undefined);
  assert.equal(loadPrefs().uiLang, 'en', 'Invalid uiLang must be ignored');
  savePrefs({ uiLang: 'auto' });
  assert.equal(loadPrefs().uiLang, 'auto');

  // Cross-platform buildUrl formatting (POSIX + Windows paths)
  assert.equal(
    buildUrl({ family: 'vscode', urlScheme: 'cursor' }, '/Users/dev/my app/index.ts', 12, 3),
    'cursor://file/Users/dev/my%20app/index.ts:12:3',
  );
  assert.equal(
    buildUrl({ family: 'vscode', urlScheme: 'vscode' }, 'C:\\Users\\dev\\my app\\index.ts', 9, 1),
    'vscode://file/C:/Users/dev/my%20app/index.ts:9:1',
  );
  console.log('   ✓ Multi-editor & cross-platform IDE tests passed');

  console.log('8. Testing hooks/track-agent-edits.mjs (cwd-independent)...');
  const hookOut = execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs')], {
    cwd: tempRoot, // Run from outside repo root to prove cwd-independence!
    input: JSON.stringify({
      hookEventName: 'PostToolUse',
      conversationId: convId,
      workspacePaths: [txRepo],
      toolCall: { name: 'edit_file', args: { Path: cnFile } },
    }),
    env: { ...process.env, PLUGIN_DATA: tempDataDir },
    encoding: 'utf-8',
  });
  assert.equal(hookOut.trim(), '{}');
  const hookState = loadAgentEditsState();
  assert.ok(hookState && hookState.editsByConversation?.[convId]?.includes(canonicalizePath(cnFile)));
  assert.equal(loadPrefs().defaultMode, 'cli');
  console.log('   ✓ Hook atomic write & loader passed');
}
