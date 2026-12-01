import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifySymbolHitsInFile, extractAstSymbols } from '../src/server/ast-parser.mjs';
import { analyzeWorkspaceDiff, getSingleFileDiff, parseUnifiedDiff } from '../src/server/diff-engine.mjs';
import { highlightHunks } from '../src/server/highlighter.mjs';
import { annotateHunksWithSymbols } from '../src/server/hunk-annotator.mjs';
import {
  buildUrl,
  buildWindowsCmdInvocation,
  cleanIdeProcessError,
  jumpToIde,
  matchOpenedIdeForWorkspace,
  openDiffInIde,
  parseJetBrainsRecentProjectsXml,
  parseVsCodeStorageJson,
  recommendIdeForWorkspace,
  tokenizeCommand,
} from '../src/server/ide-manager.mjs';
import { analyzeSymbolImpact, invalidateImpactCache } from '../src/server/impact-analyzer.mjs';
import { canonicalizePath, resolvePathInsideRoot } from '../src/server/path-safety.mjs';
import { loadAgentEditsState, loadPrefs, rememberWorkspaceIde, savePrefs } from '../src/server/prefs-store.mjs';
import {
  getRewindInfo,
  invalidateRewindCaches,
  loadRewindIndex,
  resolveAllScopedFilesBeforeAfter,
  resolveScopedFileBeforeAfter,
  rewindChanges,
  undoRewind,
} from '../src/server/rewind-engine.mjs';
import { getStorageStats, runStorageCleanup } from '../src/server/storage-manager.mjs';
import {
  OTHER_PROJECT_GROUP_ID,
  discoverSessionTargets,
  invalidateWorktreeDiscoveryCache,
  isDirectMemberOfRoot,
  isLinkedWorktreeRoot,
} from '../src/server/worktree-discovery.mjs';
import {
  buildHunkFromReplacement,
  buildSessionFallbackFiles,
  buildTurnView,
  getConversationEditedPaths,
  getSessionSingleFileDiff,
  getTurnSingleFileDiff,
} from '../src/server/transcript-tracker.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(THIS_DIR);

const tempRoot = mkdtempSync(join(tmpdir(), 'agy-diff-suite-'));
const tempDataDir = join(tempRoot, 'plugin-data');
const tempAppData = join(tempRoot, 'app-data');
mkdirSync(tempDataDir, { recursive: true });
mkdirSync(tempAppData, { recursive: true });
process.env.PLUGIN_DATA = tempDataDir;
process.env.ANTIGRAVITY_APP_DATA_DIR = tempAppData;

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir });
}

try {
  console.log('1. Testing multi-language AST (TS abstract class, React nested, class fields, Python, Java, Go generics, Kotlin)...');
  const tsxSample = `import React from 'react';
export abstract class BaseStore {
  abstract load(): void;
  get status() { return 'ok'; }
}
export const UserCard = React.memo(React.forwardRef(({ id }: { id: string }, ref) => {
  return <div ref={ref}>{id}</div>;
}));
export class ApiClient {
  onError = (err: Error) => err.message;
  async fetchUser(id: string) { return id; }
}
export function* idStream() { yield 1; }
export const handlers = {
  onSubmit: (data: any) => data,
  handleCancel() { return false; },
};
`;
  const tsxAst = await extractAstSymbols(tsxSample, '/virtual/UserCard.tsx');
  assert.equal(tsxAst.engine, 'tree-sitter');
  assert.ok(tsxAst.symbols.some((s) => s.kind === 'class' && s.name === 'BaseStore'), 'abstract_class_declaration must be detected');
  assert.ok(tsxAst.symbols.some((s) => s.fullName === 'BaseStore.status'));
  assert.ok(tsxAst.symbols.some((s) => s.name === 'UserCard'));
  assert.ok(tsxAst.symbols.some((s) => s.fullName === 'ApiClient.onError'));
  assert.ok(tsxAst.symbols.some((s) => s.fullName === 'ApiClient.fetchUser'));
  assert.ok(tsxAst.symbols.some((s) => s.name === 'idStream'));
  assert.ok(tsxAst.symbols.some((s) => s.name === 'onSubmit'));
  assert.ok(tsxAst.symbols.some((s) => s.name === 'handleCancel'));

  const pyAst = await extractAstSymbols(
    'class UserService:\n    @staticmethod\n    def normalize(name: str) -> str:\n        return name.strip()\n',
    '/virtual/user_service.py',
  );
  assert.ok(pyAst.symbols.some((s) => s.kind === 'class' && s.name === 'UserService'));
  const norm = pyAst.symbols.find((s) => s.fullName === 'UserService.normalize');
  assert.ok(norm && norm.startLine === 2 && norm.nameLine === 3);

  const goAst = await extractAstSymbols(
    'package p\ntype Store[K comparable, V any] struct{}\nfunc (s *Store[K, V]) Get(k K) V { var v V; return v }\n',
    '/virtual/store.go',
  );
  assert.ok(goAst.symbols.some((s) => s.fullName === 'Store.Get'));

  const ktAst = await extractAstSymbols('class Repo {\n  fun load(id: String): Int = 1\n}\n', '/virtual/Repo.kt');
  assert.ok(ktAst.symbols.some((s) => s.name === 'load'));
  console.log('   ✓ Multi-language AST passed');

  console.log('2. Testing security: tracked symlink leak (P0-2), path safety (P1-6), jump/diff guards (P1-9/P2-3), tokenizer (P2-2), prefs cap...');
  const secRepo = join(tempRoot, 'sec-repo');
  initGitRepo(secRepo);
  const outsidePy = join(tempRoot, 'secret_external.py');
  writeFileSync(outsidePy, 'def super_secret_api_key():\n    return "SECRET"\n', 'utf-8');
  writeFileSync(join(secRepo, 'app.ts'), 'export const a = 1;\n', 'utf-8');
  writeFileSync(join(secRepo, '..env'), 'KEY=1\n', 'utf-8');
  mkdirSync(join(secRepo, 'subdir'), { recursive: true });
  let symlinksSupported = true;
  try {
    symlinkSync(outsidePy, join(secRepo, 'tracked_leak.py'));
  } catch (err) {
    if (process.platform === 'win32' && err?.code === 'EPERM') symlinksSupported = false;
    else throw err;
  }
  execFileSync('git', ['add', 'app.ts', '..env', ...(symlinksSupported ? ['tracked_leak.py'] : [])], { cwd: secRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: secRepo, stdio: 'ignore' });

  if (symlinksSupported) {
    rmSync(join(secRepo, 'tracked_leak.py'));
    const outsidePy2 = join(tempRoot, 'secret_external_2.py');
    writeFileSync(outsidePy2, 'def leaked_function_name():\n    return 2\n', 'utf-8');
    symlinkSync(outsidePy2, join(secRepo, 'tracked_leak.py'));

    const secDiff = await analyzeWorkspaceDiff(secRepo);
    const leakCard = secDiff.files.find((f) => f.path === 'tracked_leak.py');
    assert.ok(leakCard, 'Tracked symlink appears in diff');
    assert.equal(leakCard.methods.length, 0, 'Tracked symlink MUST NOT follow symlink to leak external AST symbols!');
    assert.equal(resolvePathInsideRoot(secRepo, 'tracked_leak.py').ok, false);
    assert.equal((await getSingleFileDiff(secRepo, 'tracked_leak.py')).ok, false);
  }

  // Path safety: root `..env` allowed; `../...` blocked
  assert.equal(resolvePathInsideRoot(secRepo, '..env').ok, true, 'Legitimate root filename ..env must be allowed');
  assert.equal(resolvePathInsideRoot(secRepo, '../secret_external.py').ok, false);
  assert.equal(resolvePathInsideRoot(secRepo, '.').ok, false);
  assert.equal(resolvePathInsideRoot(secRepo, 'app.ts\0.txt').ok, false);

  // getSingleFileDiff, jumpToIde, openDiffInIde guards
  assert.equal((await getSingleFileDiff(secRepo, '../secret_external.py')).ok, false);
  assert.equal((await getSingleFileDiff(secRepo, 'subdir')).ok, false);
  assert.equal((await jumpToIde({ ide: 'vscode', file: join(secRepo, 'app.ts'), workspace: '' })).ok, false, 'jumpToIde must require workspace');
  assert.equal((await openDiffInIde({ ide: 'vscode', workspace: secRepo, relPath: '' })).ok, false);
  assert.equal((await openDiffInIde({ ide: 'vscode', workspace: secRepo, relPath: 'subdir' })).ok, false, 'openDiffInIde must reject directory');

  // Windows cmd.exe /s quoting & metacharacter safety (P0-3)
  const winSafe = buildWindowsCmdInvocation('C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd', ['--goto', 'C:\\My Repo\\a.ts:1:1']);
  assert.equal(winSafe.ok, true);
  assert.equal(winSafe.verbatim, true);
  assert.equal(winSafe.args[1], '/s');
  assert.equal(buildWindowsCmdInvocation('code.cmd', ['foo" & calc']).ok, false, 'Quotes/metachars in Windows cmd args must be rejected');
  assert.equal(buildWindowsCmdInvocation('code.cmd', ['foo!bar']).ok, false, 'Delayed-expansion ! must be rejected');

  // Tokenizer: quotes, spaces, backslash escapes, quoted empty tokens
  assert.deepEqual(
    tokenizeCommand('cursor --goto "{{filename}}:{{line}}:{{column}}"', { filename: '/repo/foo" --evil "bar.ts', line: 42, column: 1 }),
    ['cursor', '--goto', '/repo/foo" --evil "bar.ts:42:1'],
  );
  assert.deepEqual(
    tokenizeCommand('/Applications/My\\ IDE.app/bin/ide --project "{{workspace}}" "{{filename}}"', { workspace: '', filename: '/repo/a.ts' }),
    ['/Applications/My IDE.app/bin/ide', '--project', '', '/repo/a.ts'],
  );

  // Prefs sanitization + 64-entry cap keeping NEWEST entries + prototype key rejection
  const manyWs = {};
  for (let i = 0; i < 70; i++) manyWs[`/ws/${i}`] = 'vscode';
  const savedPrefs = savePrefs({
    defaultMode: 'evil_mode',
    jetbrainsProjectArg: 'drop_table',
    workspaceIde: { ...manyWs, __proto__: 'idea', '/ws/bad': 'evil_ide' },
    customCliPaths: { vscode: '/usr/local/bin/code', unknownTool: '/bin/sh' },
  });
  assert.equal(savedPrefs.defaultMode, 'cli');
  assert.equal(savedPrefs.jetbrainsProjectArg, 'auto');
  assert.equal(savedPrefs.customCliPaths.unknownTool, undefined);
  assert.equal(savedPrefs.workspaceIde['/ws/bad'], undefined);
  assert.equal(Object.keys(savedPrefs.workspaceIde).length, 64);
  assert.equal(savedPrefs.workspaceIde['/ws/69'], 'vscode', 'Newest workspace preference must be retained under 64 cap');
  assert.equal(savedPrefs.workspaceIde['/ws/0'], undefined, 'Oldest workspace preference should be evicted');
  console.log('   ✓ Security & sanitization checks passed');

  console.log('3. Testing diff.mnemonicPrefix (P0-3), merge conflict diff --cc (P1-7), ++/-- lines, unborn HEAD, renames (-M), ETag...');
  // 3a. diff.mnemonicPrefix = true must NOT break file path parsing!
  const mnemonicRepo = join(tempRoot, 'mnemonic-repo');
  initGitRepo(mnemonicRepo);
  execFileSync('git', ['config', 'diff.mnemonicPrefix', 'true'], { cwd: mnemonicRepo });
  writeFileSync(join(mnemonicRepo, 'index.ts'), 'export function hi() { return 1; }\n', 'utf-8');
  execFileSync('git', ['add', 'index.ts'], { cwd: mnemonicRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: mnemonicRepo, stdio: 'ignore' });
  writeFileSync(join(mnemonicRepo, 'index.ts'), 'export function hi() { return 2; }\n', 'utf-8');
  const mnDiff = await analyzeWorkspaceDiff(mnemonicRepo);
  const mnFile = mnDiff.files.find((f) => f.path === 'index.ts');
  assert.ok(mnFile && mnFile.isDeleted === false, `mnemonicPrefix broke diff parsing: ${JSON.stringify(mnDiff.files)}`);

  // Binary diff with unquoted spaces in filename (P1-2)
  const binSpaceDiff = [
    'diff --git a/assets/my logo.png b/assets/my logo.png',
    'new file mode 100644',
    'Binary files /dev/null and b/assets/my logo.png differ',
  ].join('\n');
  const parsedBin = parseUnifiedDiff(binSpaceDiff);
  assert.ok(parsedBin.has('assets/my logo.png'), `Spaces in binary diff path corrupted: ${[...parsedBin.keys()].join(',')}`);

  // 3b. Merge conflict `diff --cc` must not bleed into previous file's hunk
  const conflictSample = [
    'diff --git a/good.ts b/good.ts',
    '--- a/good.ts',
    '+++ b/good.ts',
    '@@ -1,2 +1,2 @@',
    '-const a = 1;',
    '+const a = 2;',
    ' export { a };',
    'diff --cc conflict.ts',
    'index 111,222..333',
    '--- a/conflict.ts',
    '+++ b/conflict.ts',
    '@@@ -1,3 -1,3 +1,5 @@@',
    '++<<<<<<< HEAD',
    '+ const x = 1;',
    '++=======',
  ].join('\n');
  const parsedConflict = parseUnifiedDiff(conflictSample);
  assert.equal(parsedConflict.get('good.ts').added, 1, 'Merge conflict must not bleed into previous file');
  assert.ok(parsedConflict.has('conflict.ts'));

  // 3c. ++/-- lines inside hunk
  const trickyDiff = [
    'diff --git a/counter.ts b/counter.ts',
    '--- a/counter.ts',
    '+++ b/counter.ts',
    '@@ -1,4 +1,4 @@',
    ' let i = 0;',
    '---i;',
    '+++i;',
    '--- comment line',
    ' return i;',
  ].join('\n');
  const cFile = parseUnifiedDiff(trickyDiff).get('counter.ts');
  assert.equal(cFile.added, 1);
  assert.equal(cFile.removed, 2);
  assert.equal(cFile.hunks[0].lines[cFile.hunks[0].lines.length - 1].newLine, 3);

  // 3d. Unborn HEAD
  const unbornRepo = join(tempRoot, 'unborn-repo');
  initGitRepo(unbornRepo);
  writeFileSync(join(unbornRepo, 'init.ts'), 'export function boot() {\n  return true;\n}\n', 'utf-8');
  execFileSync('git', ['add', 'init.ts'], { cwd: unbornRepo });
  const unbornDiff = await analyzeWorkspaceDiff(unbornRepo);
  assert.equal(unbornDiff.ok, true);
  assert.equal(unbornDiff.branch, 'main');
  assert.ok(unbornDiff.files.some((f) => f.path === 'init.ts'));

  // 3e. Renames (-M in getSingleFileDiff), trailing newline count (P2-4), agentTouchedSet ETag (P1-5)
  const workRepo = join(tempRoot, 'work-repo');
  initGitRepo(workRepo);
  writeFileSync(join(workRepo, 'old_name.py'), 'def run():\n    a = 1\n    b = 2\n    return a + b\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: workRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: workRepo, stdio: 'ignore' });
  execFileSync('git', ['mv', 'old_name.py', 'new_name.py'], { cwd: workRepo });
  writeFileSync(join(workRepo, 'new_name.py'), 'def run():\n    a = 1\n    b = 3\n    return a + b\n', 'utf-8');
  writeFileSync(join(workRepo, 'two_lines.ts'), 'const x = 1;\nconst y = 2;\n', 'utf-8');

  const wDiff1 = await analyzeWorkspaceDiff(workRepo);
  const twoLines = wDiff1.files.find((f) => f.path === 'two_lines.ts');
  assert.equal(twoLines.added, 2, 'Trailing newline must NOT create phantom 3rd blank line');

  // Rename single-file diff with oldPath must show 1 del / 1 add (NOT 4 adds!)
  const renSingle = await getSingleFileDiff(workRepo, 'new_name.py', { oldPath: 'old_name.py' });
  assert.equal(renSingle.ok, true);
  const renAdds = renSingle.hunks.flatMap((h) => h.lines).filter((l) => l.type === 'add');
  assert.equal(renAdds.length, 1, `Expected rename diff with 1 added line, got ${renAdds.length}`);

  // Changing agentTouchedSet must invalidate ETag (P1-5)
  const wDiffAgent = await analyzeWorkspaceDiff(workRepo, {
    ifNoneMatch: wDiff1.etag,
    agentTouchedSet: new Set([canonicalizePath(join(workRepo, 'new_name.py'))]),
  });
  assert.equal(wDiffAgent.unchanged, false, 'agentTouchedSet change must invalidate diff ETag');
  console.log('   ✓ Git diff edge cases passed');

  console.log('4. Testing signature-line edit annotation (P1-2), deletion-boundary attribution, & adjacent method dividers...');
  const sigRepo = join(tempRoot, 'sig-repo');
  initGitRepo(sigRepo);
  writeFileSync(join(sigRepo, 'calc.ts'), 'export function calc(a: number) {\n  return a + 1;\n}\n', 'utf-8');
  writeFileSync(
    join(sigRepo, 'Service.java'),
    'public class Service {\n    public void methodA() {\n        int x = 1;\n    }\n    public void methodB() {\n        System.out.println("keep");\n    }\n}\n',
    'utf-8',
  );
  execFileSync('git', ['add', '.'], { cwd: sigRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: sigRepo, stdio: 'ignore' });

  // Signature edit on line 1
  writeFileSync(join(sigRepo, 'calc.ts'), 'export function calc(a: number, b: number) {\n  return a + b;\n}\n', 'utf-8');
  // Pure deletion of methodA above untouched methodB
  writeFileSync(
    join(sigRepo, 'Service.java'),
    'public class Service {\n    public void methodB() {\n        System.out.println("keep");\n    }\n}\n',
    'utf-8',
  );

  const sigDiff = await getSingleFileDiff(sigRepo, 'calc.ts');
  assert.equal(sigDiff.hunks[0].symbol?.name, 'calc', 'Signature edit must preserve hunk.symbol = calc');
  const sigDividers = sigDiff.hunks[0].lines.filter((l) => l.methodDivider);
  assert.equal(sigDividers.length, 0, 'Signature edit must NOT inject a methodDivider splitting - and + lines');

  const svcOverview = await analyzeWorkspaceDiff(sigRepo);
  const svcCard = svcOverview.files.find((f) => f.path === 'Service.java');
  assert.ok(!svcCard.methods.some((m) => m.name === 'methodB'), 'Pure deletion of methodA must not attribute to untouched methodB');
  console.log('   ✓ Signature-line & deletion-boundary annotation passed');

  console.log('5. Testing Shiki dual-theme highlighting & multi-line comment isolation...');
  const hlIsolated = await highlightHunks(
    [
      {
        header: '@@ -1,2 +1,2 @@',
        newStart: 1,
        lines: [
          { type: 'del', oldLine: 1, newLine: null, anchorNewLine: 1, text: '/* unclosed old comment' },
          { type: 'add', oldLine: null, newLine: 1, text: 'export const count: number = 42;' },
        ],
      },
    ],
    'src/isolated.ts',
  );
  const addHtml = hlIsolated[0].lines[1].html;
  assert.ok(addHtml.includes('--sl:#CF222E') || addHtml.includes('--sd:#FF7B72'));
  console.log('   ✓ Shiki isolation passed');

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
  const addedText = cnCard.previewDiff.hunks[0].lines.find((l) => l.type === 'add')?.text || '';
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
  assert.ok(hookState && hookState.editsByConversation?.[convId]?.includes(cnFile));
  assert.equal(loadPrefs().defaultMode, 'cli');
  console.log('   ✓ Hook atomic write & loader passed');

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
    parFiles.map((p, i) => new Promise((resolvePromise, rejectPromise) => {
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
      child.stdin.end(JSON.stringify({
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
  }
  assert.equal((await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: '.git/config' })).ok, false);
  assert.equal((await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: 'sub/.GIT/config' })).ok, false);
  assert.equal((await rewindChanges({ workspace: rwRepo, scope: 'git', relPath: '../escape.txt' })).ok, false);
  assert.equal((await rewindChanges({ workspace: rwRepo, scope: 'invalid_scope', relPath: 'service.ts' })).ok, false);
  console.log('   ✓ Rewind Time-Machine, parallel hooks, reverse-patch, rename/staged Git, symlink & non-Git guards passed');

  console.log('10. Testing v2.0 Tree-sitter AST Call-Impact Analyzer (TS, TSX, Java, Kotlin, Python, Go, Rust, $fetch, interpolations & CRLF)...');
  const impRepo = join(tempRoot, 'impact-repo');
  initGitRepo(impRepo);
  mkdirSync(join(impRepo, 'src'), { recursive: true });
  mkdirSync(join(impRepo, 'tests'), { recursive: true });

  // TS/TSX: interpolations, comments/strings, callback/arg non-calls, export default, $fetch, same-line recursion, CRLF!
  writeFileSync(
    join(impRepo, 'src', 'pricing.ts'),
    'export function calcVipDiscount(price: number) {\r\n  return price * 0.85;\r\n}\r\nexport function $fetch(url: string) { return url; }\r\nexport const fact = (n: number): number => n <= 1 ? 1 : n * fact(n - 1);\r\n',
    'utf-8',
  );
  writeFileSync(
    join(impRepo, 'src', 'checkout.tsx'),
    [
      `import { calcVipDiscount, $fetch } from './pricing';`,
      `// calcVipDiscount should ignore comments!`,
      `const label = "calcVipDiscount string must be ignored";`,
      `export function checkoutOrder(total: number, calcVipDiscountParam?: number) {`,
      `  const msg = \`Price: \${calcVipDiscount(total)}\`;`,
      `  console.log(calcVipDiscount);`,
      `  const res = $fetch('/api/orders');`,
      `  return msg + res + (calcVipDiscountParam || 0);`,
      `}`,
      `export default calcVipDiscount;`,
      `function Shadow(calcVipDiscount: number) { return calcVipDiscount; }`,
    ].join('\r\n') + '\r\n',
    'utf-8',
  );
  writeFileSync(
    join(impRepo, 'tests', 'pricing.test.ts'),
    `import { calcVipDiscount } from '../src/pricing';\nexport function testDiscount() {\n  return calcVipDiscount(100) === 85;\n}\n`,
    'utf-8',
  );
  // Java + Kotlin + Python + Go AST reference classification checks
  writeFileSync(
    join(impRepo, 'src', 'OrderService.java'),
    `package com.OrderService.app;\npublic class OrderService {\n  public OrderService() {}\n  public void run() {\n    OrderService s = new OrderService();\n    System.out.println(OrderService.class);\n  }\n}\n`,
    'utf-8',
  );
  writeFileSync(
    join(impRepo, 'src', 'Billing.kt'),
    `package com.calcVip.app\nclass Billing {\n  fun calcVip(x: Int): Int = x * 2\n  fun demo(): String = "v=\${calcVip(5)}"\n}\n`,
    'utf-8',
  );
  writeFileSync(
    join(impRepo, 'src', 'calc.py'),
    `def calc_vip(x):\n    return x * 2\ndef caller(calc_vip_arg):\n    other(calc_vip)\n    return f"val={calc_vip(calc_vip_arg)}"\n`,
    'utf-8',
  );
  writeFileSync(
    join(impRepo, 'src', 'store.go'),
    `package store\ntype Store struct{}\nfunc NewStore() *Store { return &Store{} }\n`,
    'utf-8',
  );
  execFileSync('git', ['add', '.'], { cwd: impRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: impRepo, stdio: 'ignore' });

  const impRes = await analyzeSymbolImpact({
    workspace: impRepo,
    relPath: 'src/pricing.ts',
    symbolName: 'calcVipDiscount',
    kind: 'function',
    defLine: 1,
  });
  assert.equal(impRes.ok, true, `Impact analysis failed: ${impRes.error}`);
  assert.equal(impRes.stats.sourceFiles, 1);
  assert.equal(impRes.stats.testFiles, 1);
  assert.equal(impRes.stats.importHits, 3, 'import in checkout.tsx + export default + import in test = 3 imports');
  const interpCall = impRes.callers.find((c) => c.relPath === 'src/checkout.tsx' && c.line === 5);
  assert.equal(interpCall?.kind, 'call', 'Template literal ${calcVipDiscount(total)} MUST be detected as call');
  assert.equal(interpCall?.callerName, 'checkoutOrder');
  const argRef = impRes.callers.find((c) => c.relPath === 'src/checkout.tsx' && c.line === 6);
  assert.equal(argRef?.kind, 'ref', 'console.log(calcVipDiscount) argument must be ref, NOT call');

  // `$fetch` `$`-prefixed symbol must be found!
  const dollarRes = await analyzeSymbolImpact({
    workspace: impRepo,
    relPath: 'src/pricing.ts',
    symbolName: '$fetch',
    kind: 'function',
    defLine: 4,
  });
  assert.equal(dollarRes.ok, true);
  assert.ok(dollarRes.callers.some((c) => c.relPath === 'src/checkout.tsx' && c.kind === 'call'), '$fetch call must be detected');

  // Same-line recursive call (`fact`) must be detected without classifying own def!
  const recRes = await analyzeSymbolImpact({
    workspace: impRepo,
    relPath: 'src/pricing.ts',
    symbolName: 'fact',
    kind: 'function',
    defLine: 5,
  });
  assert.ok(recRes.callers.some((c) => c.line === 5 && c.kind === 'call'), 'Same-line recursion must be detected');

  // Java constructor / package / class-ref classification
  const javaHits = await classifySymbolHitsInFile(
    readFileSync(join(impRepo, 'src', 'OrderService.java'), 'utf-8'),
    join(impRepo, 'src', 'OrderService.java'),
    'OrderService',
    [
      { line: 1, text: 'package com.OrderService.app;' },
      { line: 2, text: 'public class OrderService {' },
      { line: 3, text: '  public OrderService() {}' },
      { line: 5, text: '    OrderService s = new OrderService();' },
      { line: 6, text: '    System.out.println(OrderService.class);' },
    ],
  );
  assert.equal(javaHits.find((h) => h.line === 1)?.kind, 'import', 'Java package_declaration should be import');
  assert.equal(javaHits.find((h) => h.line === 2), undefined, 'Java class def must be skipped');
  assert.equal(javaHits.find((h) => h.line === 3), undefined, 'Java constructor def must be skipped');
  assert.equal(javaHits.find((h) => h.line === 5)?.kind, 'call', 'new OrderService() must be call');
  const javaClassLitKind = javaHits.find((h) => h.line === 6)?.kind;
  assert.ok(javaClassLitKind === 'type' || javaClassLitKind === 'ref', `System.out.println(OrderService.class) must be type/ref, NOT call (got ${javaClassLitKind})`);

  // Kotlin interpolation & package/def filtering
  const ktHits = await classifySymbolHitsInFile(
    readFileSync(join(impRepo, 'src', 'Billing.kt'), 'utf-8'),
    join(impRepo, 'src', 'Billing.kt'),
    'calcVip',
    [
      { line: 1, text: 'package com.calcVip.app' },
      { line: 3, text: '  fun calcVip(x: Int): Int = x * 2' },
      { line: 4, text: '  fun demo(): String = "v=${calcVip(5)}"' },
    ],
  );
  assert.equal(ktHits.find((h) => h.line === 1)?.kind, 'import');
  assert.equal(ktHits.find((h) => h.line === 3), undefined, 'Kotlin fun def must be skipped');
  assert.equal(ktHits.find((h) => h.line === 4)?.kind, 'call', 'Kotlin string interpolation ${calcVip(5)} must be call');

  // Python f-string interpolation & argument non-call
  const pyHits = await classifySymbolHitsInFile(
    readFileSync(join(impRepo, 'src', 'calc.py'), 'utf-8'),
    join(impRepo, 'src', 'calc.py'),
    'calc_vip',
    [
      { line: 1, text: 'def calc_vip(x):' },
      { line: 4, text: '    other(calc_vip)' },
      { line: 5, text: '    return f"val={calc_vip(calc_vip_arg)}"' },
    ],
  );
  assert.equal(pyHits.find((h) => h.line === 1), undefined);
  assert.equal(pyHits.find((h) => h.line === 4)?.kind, 'ref');
  assert.equal(pyHits.find((h) => h.line === 5)?.kind, 'call');

  // Go type_spec def skipped + Codex-flagged AST edge cases (export const, Python class, JSX <UI.Widget/>, same-line callers)
  const goHits = await classifySymbolHitsInFile(
    readFileSync(join(impRepo, 'src', 'store.go'), 'utf-8'),
    join(impRepo, 'src', 'store.go'),
    'Store',
    [{ line: 2, text: 'type Store struct{}' }],
  );
  assert.equal(goHits.length, 0, 'Go type Store struct{} definition must be skipped');

  const exportConstHits = await classifySymbolHitsInFile(
    'export const result = compute(1);\nfunction left() {} function right() { compute(2); }\n',
    join(impRepo, 'src', 'edge.ts'),
    'compute',
    [
      { line: 1, text: 'export const result = compute(1);' },
      { line: 2, text: 'function left() {} function right() { compute(2); }' },
    ],
  );
  assert.equal(exportConstHits.find((h) => h.line === 1)?.kind, 'call', 'export const result = compute(1) must be call, NOT import');
  assert.equal(exportConstHits.find((h) => h.line === 2)?.callerName, 'right', 'Same-line two functions must attribute caller to right, NOT left');

  const pyClassHits = await classifySymbolHitsInFile(
    'class Widget:\n    pass\n',
    join(impRepo, 'src', 'widget.py'),
    'Widget',
    [{ line: 1, text: 'class Widget:' }],
  );
  assert.equal(pyClassHits.length, 0, 'Python class Widget: definition must be skipped');

  const jsxMemberHits = await classifySymbolHitsInFile(
    'export const App = () => <UI.Widget />;\n',
    join(impRepo, 'src', 'app.tsx'),
    'UI',
    [{ line: 1, text: 'export const App = () => <UI.Widget />;' }],
  );
  assert.equal(jsxMemberHits[0]?.kind, 'ref', '<UI.Widget /> namespace UI must be ref, NOT call');

  invalidateImpactCache(impRepo);
  console.log('   ✓ Multi-language AST Call-Impact Analyzer (TS/TSX/Java/Kotlin/Python/Go/$fetch/CRLF) passed');

  console.log('11. Testing v2.1 Single-Select Worktree Switcher, Session Auto-Follow, Multi-Project Discovery & Standalone IDE Routing...');
  const wtRepo = join(tempRoot, 'wt-repo');
  initGitRepo(wtRepo);
  mkdirSync(join(wtRepo, 'src'), { recursive: true });
  writeFileSync(
    join(wtRepo, 'src', 'core.ts'),
    'export function verifyToken(tok: string): boolean {\n  return tok.length > 3;\n}\n',
    'utf-8',
  );
  writeFileSync(join(wtRepo, 'src', 'oldName.ts'), 'export const LEGACY_FLAG = true;\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: wtRepo });
  execFileSync('git', ['commit', '-m', 'initial main'], { cwd: wtRepo, stdio: 'ignore' });

  // Create a separate second Git repository to verify multi-project session auto-follow!
  const secondRepo = join(tempRoot, 'second-repo');
  initGitRepo(secondRepo);
  mkdirSync(join(secondRepo, 'src'), { recursive: true });
  writeFileSync(
    join(secondRepo, 'src', 'api.ts'),
    'export function callGateway(): number {\n  return 1;\n}\n',
    'utf-8',
  );
  execFileSync('git', ['add', '.'], { cwd: secondRepo });
  execFileSync('git', ['commit', '-m', 'init second'], { cwd: secondRepo, stdio: 'ignore' });

  // Create two nested worktrees inside `.worktree/` (intentionally NOT in .gitignore to verify strict parent/child isolation!)
  const wtFeatDir = join(wtRepo, '.worktree', 'feat-auth');
  const wtSlashDir = join(wtRepo, '.worktree', 'fix', 'login');
  execFileSync('git', ['worktree', 'add', '-b', 'feat-auth', wtFeatDir], { cwd: wtRepo, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'add', '-b', 'fix/login', wtSlashDir], { cwd: wtRepo, stdio: 'ignore' });
  invalidateWorktreeDiscoveryCache();

  assert.equal(isLinkedWorktreeRoot(wtFeatDir), true, 'Linked worktree (.git file) must be detected for standalone IDE window routing');
  assert.equal(isLinkedWorktreeRoot(wtRepo), false, 'Main repo (.git directory) must NOT be marked as linked worktree');
  assert.equal(isDirectMemberOfRoot(wtRepo, join(wtFeatDir, 'src', 'core.ts')), false, 'Parent root must strictly exclude nested .worktree/* files');
  assert.equal(isDirectMemberOfRoot(wtFeatDir, join(wtFeatDir, 'src', 'core.ts')), true, 'Selected worktree root must own its own files');

  // Root `wtRepo` stays 100% clean; all edits happen inside `.worktree/feat-auth` and `.worktree/fix/login`
  writeFileSync(
    join(wtFeatDir, 'src', 'core.ts'),
    'export function verifyToken(tok: string): boolean {\n  return tok.trim().length >= 8;\n}\n',
    'utf-8',
  );
  writeFileSync(
    join(wtFeatDir, 'src', 'handler.ts'),
    'import { verifyToken } from "./core";\nexport function handleAuth(req: string) {\n  return verifyToken(req);\n}\n',
    'utf-8',
  );
  execFileSync('git', ['mv', 'src/oldName.ts', 'src/renamedName.ts'], { cwd: wtFeatDir });
  writeFileSync(
    join(wtSlashDir, 'src', 'core.ts'),
    'export function verifyToken(tok: string): boolean {\n  return Boolean(tok);\n}\n',
    'utf-8',
  );

  // 11a. Viewing parent root `wtRepo` must be 100% clean (never leaking `.worktree` container as untracked!)
  const rootOnlyDiff = await analyzeWorkspaceDiff(wtRepo);
  assert.equal(rootOnlyDiff.ok, true);
  assert.equal(rootOnlyDiff.totalFiles, 0, 'Clean parent root must report 0 files and ignore nested .worktree/* containers');

  // 11b. Target discovery with 0 session edits: discovers root + 2 worktrees, and auto-selects a dirty worktree when root is clean!
  const initialTargets = await discoverSessionTargets({
    anchorWorkspace: wtRepo,
    orderedSessionPaths: [],
  });
  assert.equal(initialTargets.targets.length, 3, 'Must discover main root + feat-auth + fix/login');
  assert.equal(initialTargets.hasMultipleProjects, false);
  assert.ok(initialTargets.targets.some((t) => t.kind === 'worktree' && t.worktreeName === 'feat-auth' && t.dirtyCount === 3));
  assert.ok(initialTargets.targets.some((t) => t.kind === 'worktree' && t.worktreeName === 'fix/login' && t.dirtyCount === 1));
  assert.notEqual(initialTargets.selectedRoot, canonicalizePath(wtRepo), 'When main root is clean and worktrees are dirty, must auto-select active worktree');

  // 11c. Single-root diff inside selected `.worktree/feat-auth`: clean single-root relative paths (`src/core.ts`), ETag, lazy diff & AST impact!
  const featDiff = await analyzeWorkspaceDiff(wtFeatDir);
  assert.equal(featDiff.ok, true);
  assert.equal(featDiff.branch, 'feat-auth');
  assert.equal(featDiff.totalFiles, 3);
  const featCore = featDiff.files.find((f) => f.path === 'src/core.ts');
  const featNew = featDiff.files.find((f) => f.path === 'src/handler.ts');
  const featRen = featDiff.files.find((f) => f.path === 'src/renamedName.ts');
  assert.ok(featCore && featCore.methods.some((m) => m.name === 'verifyToken'), 'AST symbol extraction must work on clean relative paths inside worktree');
  assert.ok(featNew && featNew.status === '??', 'Untracked file inside worktree must be included');
  assert.ok(featRen && featRen.oldPath === 'src/oldName.ts', 'Renamed file inside worktree must have clean oldPath');

  const wtUnchanged = await analyzeWorkspaceDiff(wtFeatDir, { ifNoneMatch: featDiff.etag });
  assert.equal(wtUnchanged.unchanged, true, 'Idle poll ETag must short-circuit on linked worktree index');

  const singleWtDiff = await getSingleFileDiff(wtFeatDir, 'src/core.ts', { full: true });
  assert.equal(singleWtDiff.ok, true);
  assert.ok(singleWtDiff.hunks.length > 0 && !singleWtDiff.hunks[0].header.includes('(新文件)'), 'Tracked modified file in worktree must diff against worktree HEAD');
  assert.ok(singleWtDiff.hunks[0].lines.some((l) => l.type === 'del' && l.text.includes('tok.length > 3')));
  assert.ok(singleWtDiff.hunks[0].lines.some((l) => l.type === 'add' && l.text.includes('tok.trim().length >= 8')));

  const wtImpact = await analyzeSymbolImpact({
    workspace: wtFeatDir,
    relPath: 'src/core.ts',
    symbolName: 'verifyToken',
    kind: 'function',
    defLine: 1,
  });
  assert.equal(wtImpact.ok, true);
  assert.equal(wtImpact.callers.length, 1);
  assert.equal(wtImpact.callers[0].relPath, 'src/handler.ts');
  assert.equal(wtImpact.callers[0].callerName, 'handleAuth');

  // 11d. Session Auto-Follow across `.worktree/feat-auth` AND a second external repository (`secondRepo`)!
  const wtConvId = '77777777-7777-4777-8777-777777777777';
  const wtLogsDir = join(tempAppData, 'brain', wtConvId, '.system_generated', 'logs');
  mkdirSync(wtLogsDir, { recursive: true });
  const canonFeatCore = canonicalizePath(join(wtFeatDir, 'src', 'core.ts'));
  const canonSecondApi = canonicalizePath(join(secondRepo, 'src', 'api.ts'));
  writeFileSync(join(secondRepo, 'src', 'api.ts'), 'export function callGateway(): number {\n  return 2;\n}\n', 'utf-8');
  writeFileSync(
    join(wtLogsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Update auth in worktree', created_at: '2026-11-30T10:00:00Z' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T10:00:02Z',
        tool_calls: [{ id: 'tc_wt_1', name: 'edit_file', args: { Path: canonFeatCore, Target: 'return tok.length > 3;', Replacement: 'return tok.trim().length >= 8;' } }],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'tc_wt_1', content: `Made 1 replacement in ${canonFeatCore} starting at line 2` }),
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Also update gateway in second repo', created_at: '2026-11-30T10:01:00Z' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T10:01:02Z',
        tool_calls: [{ id: 'tc_wt_2', name: 'edit_file', args: { Path: canonSecondApi, Target: 'return 1;', Replacement: 'return 2;' } }],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'tc_wt_2', content: `Made 1 replacement in ${canonSecondApi} starting at line 2` }),
    ].join('\n') + '\n',
    'utf-8',
  );

  invalidateWorktreeDiscoveryCache();
  const convEdited = getConversationEditedPaths(wtConvId);
  const multiTargets = await discoverSessionTargets({
    anchorWorkspace: wtRepo,
    orderedSessionPaths: convEdited.orderedPaths,
  });
  assert.equal(multiTargets.targets.length, 4, 'Must discover main root + 2 worktrees + external secondRepo edited in session');
  assert.equal(multiTargets.hasMultipleProjects, true, 'Editing a second repo in session must flag hasMultipleProjects = true');
  assert.equal(multiTargets.selectedRoot, canonicalizePath(secondRepo), 'Session Auto-Follow must select the repo/worktree most recently edited in conversation');

  // Explicit single-select override locks onto `.worktree/feat-auth` while keeping all 4 targets available
  const lockedTargets = await discoverSessionTargets({
    anchorWorkspace: wtRepo,
    explicitTarget: wtFeatDir,
    orderedSessionPaths: convEdited.orderedPaths,
  });
  assert.equal(lockedTargets.selectedRoot, canonicalizePath(wtFeatDir), 'Explicit single-select target must override auto-follow');
  assert.equal(lockedTargets.targets.length, 4);

  // Turn view strict scoping per selected target
  const rootTurnView = await buildTurnView(wtConvId, wtRepo);
  assert.equal(rootTurnView.hasTurns, false, 'Parent root Turn view must NOT leak nested .worktree/* edits');
  const featTurnView = await buildTurnView(wtConvId, wtFeatDir);
  assert.equal(featTurnView.hasTurns, true);
  assert.equal(featTurnView.files[0].path, 'src/core.ts');
  const secondTurnView = await buildTurnView(wtConvId, secondRepo);
  assert.equal(secondTurnView.hasTurns, true);
  assert.equal(secondTurnView.files[0].path, 'src/api.ts');

  // 11e. Rewind (Git mode) + Undo directly inside selected `.worktree/feat-auth`: modified, renamed, and untracked files!
  const rwMod = await rewindChanges({
    workspace: wtFeatDir,
    scope: 'git',
    relPath: 'src/core.ts',
  });
  assert.equal(rwMod.ok, true, `Worktree modified file rewind failed: ${rwMod.error}`);
  assert.ok(readFileSync(join(wtFeatDir, 'src', 'core.ts'), 'utf-8').includes('tok.length > 3'));
  const undoMod = await undoRewind({ workspace: wtFeatDir, undoId: rwMod.undoId });
  assert.equal(undoMod.ok, true);
  assert.ok(readFileSync(join(wtFeatDir, 'src', 'core.ts'), 'utf-8').includes('tok.trim().length >= 8'));

  const rwRen = await rewindChanges({
    workspace: wtFeatDir,
    scope: 'git',
    relPath: 'src/renamedName.ts',
  });
  assert.equal(rwRen.ok, true, `Worktree renamed file rewind failed: ${rwRen.error}`);
  assert.equal(existsSync(join(wtFeatDir, 'src', 'oldName.ts')), true);
  assert.equal(existsSync(join(wtFeatDir, 'src', 'renamedName.ts')), false);

  const rwUntracked = await rewindChanges({
    workspace: wtFeatDir,
    scope: 'git',
    relPath: 'src/handler.ts',
  });
  assert.equal(rwUntracked.ok, true);
  assert.equal(existsSync(join(wtFeatDir, 'src', 'handler.ts')), false);
  const undoUntracked = await undoRewind({ workspace: wtFeatDir, undoId: rwUntracked.undoId });
  assert.equal(undoUntracked.ok, true);
  assert.equal(existsSync(join(wtFeatDir, 'src', 'handler.ts')), true);

  // 11f. Removing `.worktree/feat-auth` via `git worktree remove` must NEVER leak removed `.worktree/*` paths back into parent `wtRepo`!
  execFileSync('git', ['worktree', 'remove', '--force', wtFeatDir], { cwd: wtRepo, stdio: 'ignore' });
  assert.equal(isDirectMemberOfRoot(wtRepo, canonFeatCore), false, 'Removed .worktree/* path must NEVER leak into parent repo');
  const postRemoveRootTurn = await buildTurnView(wtConvId, wtRepo);
  assert.equal(postRemoveRootTurn.hasTurns, false, 'Parent repo Turn view must stay clean after git worktree remove');
  const postRemoveTargets = await discoverSessionTargets({
    anchorWorkspace: wtRepo,
    orderedSessionPaths: convEdited.orderedPaths,
    skipCache: true,
  });
  assert.equal(postRemoveTargets.targets.some((t) => t.worktreeName === 'feat-auth'), false, 'Removed worktree must disappear on skipCache refresh');

  // Non-existent explicit path via 📁 switcher must propagate so diff engine reports clear error
  const typoTargets = await discoverSessionTargets({
    anchorWorkspace: join(tempRoot, 'non-existent-typo-dir'),
    explicitTarget: join(tempRoot, 'non-existent-typo-dir'),
    orderedSessionPaths: [],
    skipCache: true,
  });
  assert.ok(typoTargets.selectedRoot.endsWith('non-existent-typo-dir'));
  console.log('   ✓ Single-select worktree switcher, session auto-follow, multi-project discovery, post-remove isolation & rewind/undo passed');

  console.log('12. Testing v2.1 Pure Rolling Storage Cap (FIFO Byte Eviction, Long-Term Survival Under Cap, Hook GC & 1-Click Cleanup)...');
  const prevPluginData = process.env.PLUGIN_DATA;
  const gcDir = join(tempRoot, 'gc-storage-test');
  mkdirSync(join(gcDir, 'rewind-blobs'), { recursive: true });
  mkdirSync(join(gcDir, 'diff-cache'), { recursive: true });
  process.env.PLUGIN_DATA = gcDir;

  try {
    savePrefs({ maxStorageMb: 16 });
    assert.equal(loadPrefs().maxStorageMb, 16);
    assert.equal('retentionDays' in loadPrefs(), false, 'Pure rolling cap must not persist deprecated retentionDays');

    const now = Date.now();
    const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
    const fiveMinAgoDate = new Date(now - 5 * 60 * 1000);
    const eightHoursAgoDate = new Date(now - 8 * 60 * 60 * 1000);

    const writeFakeBlob = (hexChar, sizeBytes, mtimeDate = fiveMinAgoDate) => {
      const hash = hexChar.repeat(64);
      const p = join(gcDir, 'rewind-blobs', hash);
      writeFileSync(p, Buffer.alloc(sizeBytes, hexChar.charCodeAt(0)));
      utimesSync(p, mtimeDate, mtimeDate);
      return hash;
    };

    // 12a. A 30-day-old snapshot MUST SURVIVE when total usage (1 MB) is under the 16 MB rolling cap!
    const oldUnderCapHash = writeFakeBlob('a', 1 * 1024 * 1024);
    writeFileSync(
      join(gcDir, 'rewind-index.jsonl'),
      JSON.stringify({ id: 'ckpt_30d', ts: thirtyDaysAgo, absPath: '/tmp/30d.ts', existed: true, blobHash: oldUnderCapHash, size: 1048576 }) + '\n',
      'utf-8',
    );
    const underCapRes = await runStorageCleanup({ mode: 'auto' });
    assert.equal(underCapRes.ok, true);
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', oldUnderCapHash)), true, '30-day-old snapshot must SURVIVE when total usage <= rolling cap');

    // 12b. Exceeding 16 MB rolling cap (1 + 6 + 6 + 6 = 19 MB + 2 MB consumed Undo) -> FIFO evicts oldest until <= 16 MB!
    const consumedUndoHash = writeFakeBlob('b', 2 * 1024 * 1024);
    const validOldestHash = writeFakeBlob('c', 6 * 1024 * 1024); // Evicted FIFO (12 + 6 = 18 MB > 16 MB)
    const validMidHash = writeFakeBlob('d', 6 * 1024 * 1024);    // Survives (12 MB <= 16 MB)
    const validNewestHash = writeFakeBlob('e', 6 * 1024 * 1024); // Survives (6 MB <= 16 MB)

    writeFileSync(
      join(gcDir, 'rewind-index.jsonl'),
      [
        JSON.stringify({ id: 'ckpt_30d', ts: thirtyDaysAgo, absPath: '/tmp/30d.ts', existed: true, blobHash: oldUnderCapHash, size: 1048576 }),
        JSON.stringify({ id: 'ckpt_1', ts: now - 300_000, absPath: '/tmp/1.ts', existed: true, blobHash: validOldestHash, size: 6291456 }),
        JSON.stringify({ id: 'ckpt_2', ts: now - 200_000, absPath: '/tmp/2.ts', existed: true, blobHash: validMidHash, size: 6291456 }),
        JSON.stringify({ id: 'ckpt_3', ts: now - 100_000, absPath: '/tmp/3.ts', existed: true, blobHash: validNewestHash, size: 6291456 }),
      ].join('\n') + '\n',
      'utf-8',
    );
    writeFileSync(
      join(gcDir, 'rewind-undo.json'),
      JSON.stringify({
        version: 1,
        records: [{ undoId: 'u_done', ts: now - 600_000, workspace: '/tmp', consumed: true, files: [{ blobHash: consumedUndoHash }] }],
      }),
      'utf-8',
    );
    const oldDiffTmp = join(gcDir, 'diff-cache', 'HEAD-old.ts');
    const freshDiffTmp = join(gcDir, 'diff-cache', 'HEAD-fresh.ts');
    writeFileSync(oldDiffTmp, 'old diff', 'utf-8');
    utimesSync(oldDiffTmp, eightHoursAgoDate, eightHoursAgoDate);
    writeFileSync(freshDiffTmp, 'fresh diff', 'utf-8');

    const beforeStats = getStorageStats();
    assert.ok(beforeStats.totalBytes > 20 * 1024 * 1024, 'Initial storage should exceed 20 MB');
    assert.equal(beforeStats.checkpointCount, 4);

    const autoRes = await runStorageCleanup({ mode: 'auto' });
    assert.equal(autoRes.ok, true);
    assert.ok(autoRes.afterBytes <= 16 * 1024 * 1024, `Auto cleanup must bring usage under 16 MB rolling cap (got ${autoRes.afterBytes})`);
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', oldUnderCapHash)), false, 'Oldest 1 MB blob must be evicted FIFO when over cap');
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', consumedUndoHash)), false, 'Consumed Undo blob must be removed');
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', validOldestHash)), false, 'Oldest 6 MB blob exceeding 16 MB cap must be evicted FIFO');
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', validMidHash)), true, 'Second-newest 6 MB blob must survive');
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', validNewestHash)), true, 'Newest 6 MB blob must survive');
    assert.equal(existsSync(oldDiffTmp), false, 'Diff-cache file >6h must be removed');
    assert.equal(existsSync(freshDiffTmp), true, 'Fresh diff-cache file must survive auto cleanup');
    assert.equal(loadPrefs().maxStorageMb, 16, 'User prefs must remain intact');

    // 12c. Run manual 1-click cleanup -> must clear all snapshots & diff-cache while keeping prefs.json!
    const manualRes = await runStorageCleanup({ mode: 'manual' });
    assert.equal(manualRes.ok, true);
    assert.equal(manualRes.stats.blobCount, 0);
    assert.equal(manualRes.stats.checkpointCount, 0);
    assert.equal(manualRes.stats.diffCacheCount, 0);
    assert.ok(manualRes.afterBytes < 4096, `Manual cleanup must wipe caches cleanly (got ${manualRes.afterBytes})`);
    assert.equal(loadPrefs().maxStorageMb, 16, 'Manual cleanup must preserve prefs.json');

    // 12d. Verify Hook rolling GC (>1h .last-gc) evicts oldest blobs when total size > 16 MB!
    const hookOldestHash = writeFakeBlob('f', 10 * 1024 * 1024);
    const hookRecentHash = writeFakeBlob('9', 10 * 1024 * 1024);
    writeFileSync(
      join(gcDir, 'rewind-index.jsonl'),
      [
        JSON.stringify({ id: 'ckpt_hook_old', ts: now - 500_000, absPath: '/tmp/old.ts', existed: true, blobHash: hookOldestHash, size: 10485760 }),
        JSON.stringify({ id: 'ckpt_hook_recent', ts: now - 100_000, absPath: '/tmp/recent.ts', existed: true, blobHash: hookRecentHash, size: 10485760 }),
      ].join('\n') + '\n',
      'utf-8',
    );
    const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
    writeFileSync(join(gcDir, '.last-gc'), String(now - 2 * 60 * 60 * 1000), 'utf-8');
    utimesSync(join(gcDir, '.last-gc'), twoHoursAgo, twoHoursAgo);

    execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs'), '--event', 'PreToolUse'],
      {
        env: { ...process.env, PLUGIN_DATA: gcDir },
        input: JSON.stringify({
          conversationId: 'conv_gc_hook',
          workspacePaths: [wtRepo],
          toolCall: { id: 'tc_gc_1', name: 'edit_file', args: { Path: join(wtRepo, 'src', 'core.ts') } },
        }),
      },
    );
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', hookOldestHash)), false, 'Hook rolling GC must evict oldest 10 MB blob when exceeding 16 MB cap');
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', hookRecentHash)), true, 'Hook rolling GC must preserve newer 10 MB blob within 16 MB cap');
  } finally {
    process.env.PLUGIN_DATA = prevPluginData;
  }
  console.log('   ✓ Pure rolling storage cap (FIFO eviction & under-cap survival), Hook GC & 1-click manual cleanup passed');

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

    const runHookJson = (event, payloadObj, dataDirOverride = tempDataDir) => execFileSync(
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
    assert.equal(canonicalizePath(afHookState1?.conversationWorkspaces?.[afConvId]), canonicalizePath(afHostRepo), 'Cross-repo apply_edits must NOT overwrite conversation anchor workspace');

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
    assert.ok(svcCard && svcCard.added >= 1 && svcCard.removed >= 1 && svcCard.methods.some((m) => m.name === 'greet'), 'Turn card must compute hunks & AST methods for apply_edits');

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

  console.log('14. Testing automatic cleanup of deleted Antigravity sessions (storage-manager + SessionStart hook)...');
  {
    const prevPluginData14 = process.env.PLUGIN_DATA;
    const prevAppData14 = process.env.ANTIGRAVITY_APP_DATA_DIR;
    const cleanDataDir = join(tempRoot, 'del-session-data');
    const cleanAppDir = join(tempRoot, 'del-session-app');
    mkdirSync(join(cleanDataDir, 'rewind-blobs'), { recursive: true });
    mkdirSync(join(cleanAppDir, 'conversations'), { recursive: true });
    mkdirSync(join(cleanAppDir, 'brain'), { recursive: true });
    process.env.PLUGIN_DATA = cleanDataDir;
    process.env.ANTIGRAVITY_APP_DATA_DIR = cleanAppDir;

    try {
      const aliveId = '11111111-aaaa-bbbb-cccc-111111111111';
      const deletedId = '22222222-aaaa-bbbb-cccc-222222222222';
      const deletedId2 = '33333333-aaaa-bbbb-cccc-333333333333';
      const brandNewId = '44444444-aaaa-bbbb-cccc-444444444444';
      const brandNewWsOnlyId = '55555555-aaaa-bbbb-cccc-555555555555';
      const activeOldId = '66666666-aaaa-bbbb-cccc-666666666666';
      const nonUuidId = 'legacy-non-uuid-session';

      // Alive session exists in conversations/*.db + brain/<id>/.system_generated
      writeFileSync(join(cleanAppDir, 'conversations', `${aliveId}.db`), 'sqlite-stub', 'utf-8');
      mkdirSync(join(cleanAppDir, 'brain', aliveId, '.system_generated', 'logs'), { recursive: true });
      // Deleted session has NO .db and only a leftover `.user_uploaded` shell dir (real Antigravity deletion artifact!)
      mkdirSync(join(cleanAppDir, 'brain', deletedId, '.user_uploaded'), { recursive: true });

      const now = Date.now();
      const tenMinAgo = now - 10 * 60 * 1000;
      const tenMinAgoDate = new Date(tenMinAgo);
      const fiveSecAgo = now - 5 * 1000;
      const freshDate = new Date(fiveSecAgo);

      const writeBlob = (hexChar, content, mtimeDate = tenMinAgoDate) => {
        const hash = hexChar.repeat(64);
        const p = join(cleanDataDir, 'rewind-blobs', hash);
        writeFileSync(p, content, 'utf-8');
        utimesSync(p, mtimeDate, mtimeDate);
        return hash;
      };
      const sharedHash = writeBlob('1', 'shared-content', tenMinAgoDate);
      const deletedOnlyHash = writeBlob('2', 'deleted-only-content', tenMinAgoDate);
      const deletedFreshTouchedHash = writeBlob('5', 'concurrent-live-writer-touched', freshDate);
      const deletedOnlyHash2 = writeBlob('3', 'deleted-only-content-2', tenMinAgoDate);
      const brandNewHash = writeBlob('4', 'brand-new-content', freshDate);

      writeFileSync(
        join(cleanDataDir, 'agent-edits.json'),
        JSON.stringify({
          lastWorkspace: '/tmp/ws',
          workspaces: ['/tmp/ws'],
          conversationWorkspaces: {
            [aliveId]: '/tmp/ws',
            [deletedId]: '/tmp/ws',
            [brandNewId]: '/tmp/ws',
            [brandNewWsOnlyId]: '/tmp/ws',
            [activeOldId]: '/tmp/ws',
            [nonUuidId]: '/tmp/ws',
          },
          conversationUpdatedAt: {
            [aliveId]: tenMinAgo,
            [deletedId]: tenMinAgo,
            [brandNewId]: fiveSecAgo,
            [brandNewWsOnlyId]: fiveSecAgo, // brand-new session with NO recentEdits yet!
            [activeOldId]: tenMinAgo,
            [nonUuidId]: tenMinAgo,
          },
          editsByConversation: {
            [aliveId]: ['/tmp/ws/alive.ts'],
            [deletedId]: ['/tmp/ws/gone.ts'],
            [brandNewId]: ['/tmp/ws/shared-path.ts'], // displaced from recentEdits by aliveId below!
            [activeOldId]: ['/tmp/ws/active-old.ts'],
            [nonUuidId]: ['/tmp/ws/non-uuid.ts'],
          },
          recentEdits: [
            { path: '/tmp/ws/shared-path.ts', tool: 'edit_file', conversationId: aliveId, ts: now },
            { path: '/tmp/ws/gone.ts', tool: 'mcp_agy-fast_fast_apply_edits', conversationId: deletedId, ts: tenMinAgo },
          ],
          updatedAt: now,
        }),
        'utf-8',
      );
      writeFileSync(
        join(cleanDataDir, 'rewind-index.jsonl'),
        [
          JSON.stringify({ id: 'ckpt_alive', ts: tenMinAgo, conversationId: aliveId, absPath: '/tmp/ws/alive.ts', existed: true, blobHash: sharedHash, size: 14 }),
          JSON.stringify({ id: 'ckpt_del_shared', ts: tenMinAgo, conversationId: deletedId, absPath: '/tmp/ws/gone-shared.ts', existed: true, blobHash: sharedHash, size: 14 }),
          JSON.stringify({ id: 'ckpt_del_only', ts: tenMinAgo, conversationId: deletedId, absPath: '/tmp/ws/gone.ts', existed: true, blobHash: deletedOnlyHash, size: 20 }),
          JSON.stringify({ id: 'ckpt_del_fresh_blob', ts: tenMinAgo, conversationId: deletedId, absPath: '/tmp/ws/gone-fresh.ts', existed: true, blobHash: deletedFreshTouchedHash, size: 30 }),
          JSON.stringify({ id: 'ckpt_brand_new', ts: fiveSecAgo, conversationId: brandNewId, absPath: '/tmp/ws/new.ts', existed: true, blobHash: brandNewHash, size: 17 }),
          JSON.stringify({ id: 'ckpt_active_old', ts: tenMinAgo, conversationId: activeOldId, absPath: '/tmp/ws/active-old.ts', existed: true, blobHash: sharedHash, size: 14 }),
          JSON.stringify({ id: 'ckpt_non_uuid', ts: tenMinAgo, conversationId: nonUuidId, absPath: '/tmp/ws/non-uuid.ts', existed: true, blobHash: sharedHash, size: 14 }),
        ].join('\n') + '\n',
        'utf-8',
      );
      writeFileSync(
        join(cleanDataDir, 'rewind-undo.json'),
        JSON.stringify({
          version: 1,
          records: [
            { undoId: 'u_alive', ts: tenMinAgo, conversationId: aliveId, workspace: '/tmp/ws', consumed: false, files: [{ blobHash: sharedHash }] },
            { undoId: 'u_deleted', ts: tenMinAgo, conversationId: deletedId, workspace: '/tmp/ws', consumed: false, files: [{ blobHash: deletedOnlyHash }] },
          ],
        }),
        'utf-8',
      );

      // 14a. Periodic auto cleanup (pruneDeletedSessions: false) must NOT scan/prune sessions;
      const periodicRes = await runStorageCleanup({ mode: 'auto' });
      assert.equal(periodicRes.ok, true);
      assert.equal(periodicRes.prunedSessions, 0, 'Periodic auto cleanup must skip deleted-session scanning');
      assert.equal(Boolean(loadAgentEditsState()?.editsByConversation?.[deletedId]), true, 'Periodic auto cleanup must leave session scan to startup/SessionStart');

      // 14b. Fail-closed check on POSIX: unreadable conversations/ dir MUST NOT delete any session!
      if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
        const convDirPath = join(cleanAppDir, 'conversations');
        chmodSync(convDirPath, 0o000);
        try {
          const failClosedRes = await runStorageCleanup({ mode: 'auto', pruneDeletedSessions: true });
          assert.equal(failClosedRes.prunedSessions, 0, 'Unreadable session store must fail closed and prune 0 sessions');
          assert.equal(Boolean(loadAgentEditsState()?.editsByConversation?.[deletedId]), true);
        } finally {
          chmodSync(convDirPath, 0o755);
        }
      }

      // 14c. Startup auto cleanup (pruneDeletedSessions: true) prunes deleted session while preserving:
      // alive, brand-new (even with displaced recentEdits or workspace-only), activeConversationId, non-UUID, shared blob, AND freshly-touched concurrent blob!
      const cleanRes = await runStorageCleanup({ mode: 'auto', pruneDeletedSessions: true, activeConversationId: activeOldId });
      assert.equal(cleanRes.ok, true);
      assert.equal(cleanRes.prunedSessions, 1, 'Startup cleanup must prune exactly 1 deleted session');

      const stateAfter = loadAgentEditsState();
      assert.equal(Boolean(stateAfter?.editsByConversation?.[deletedId]), false, 'Deleted session must be removed from editsByConversation');
      assert.equal(Boolean(stateAfter?.conversationWorkspaces?.[deletedId]), false, 'Deleted session must be removed from conversationWorkspaces');
      assert.equal(Boolean(stateAfter?.conversationUpdatedAt?.[deletedId]), false, 'Deleted session must be removed from conversationUpdatedAt');
      assert.equal((stateAfter?.recentEdits || []).some((e) => e.conversationId === deletedId), false, 'Deleted session must be removed from recentEdits');
      assert.equal(Boolean(stateAfter?.editsByConversation?.[aliveId]), true, 'Alive session must be preserved');
      assert.equal(Boolean(stateAfter?.editsByConversation?.[brandNewId]), true, 'Brand-new session with displaced recentEdits must be preserved via conversationUpdatedAt');
      assert.equal(Boolean(stateAfter?.conversationWorkspaces?.[brandNewWsOnlyId]), true, 'Brand-new workspace-only session inside grace period must be preserved');
      assert.equal(Boolean(stateAfter?.editsByConversation?.[activeOldId]), true, 'activeConversationId must be preserved even past grace period');
      assert.equal(Boolean(stateAfter?.editsByConversation?.[nonUuidId]), true, 'Non-UUID session records must never be pruned');

      const idxAfter = loadRewindIndex().entries;
      assert.equal(idxAfter.some((e) => e.conversationId === deletedId), false, 'Deleted session checkpoints must be removed');
      assert.equal(idxAfter.some((e) => e.conversationId === aliveId), true, 'Alive session checkpoints must remain');
      assert.equal(idxAfter.some((e) => e.conversationId === brandNewId), true, 'Brand-new session checkpoints must remain');
      assert.equal(idxAfter.some((e) => e.conversationId === activeOldId), true, 'activeConversationId checkpoints must remain');
      assert.equal(idxAfter.some((e) => e.conversationId === nonUuidId), true, 'Non-UUID checkpoints must remain');
      assert.equal(existsSync(join(cleanDataDir, 'rewind-blobs', deletedOnlyHash)), false, 'Old deleted-session exclusive blob must be swept');
      assert.equal(existsSync(join(cleanDataDir, 'rewind-blobs', deletedFreshTouchedHash)), true, 'Freshly touched blob (<2m grace) must NEVER be deleted even if referenced by a deleted session');
      assert.equal(existsSync(join(cleanDataDir, 'rewind-blobs', sharedHash)), true, 'Blob still referenced by alive session must survive');
      assert.equal(existsSync(join(cleanDataDir, 'rewind-blobs', brandNewHash)), true, 'Brand-new session blob must survive');

      const undoAfter = JSON.parse(readFileSync(join(cleanDataDir, 'rewind-undo.json'), 'utf-8')).records;
      assert.equal(undoAfter.some((r) => r.conversationId === deletedId), false, 'Deleted session undo record must be removed');
      assert.equal(undoAfter.some((r) => r.conversationId === aliveId), true, 'Alive session undo record must remain');

      // 14d. PreToolUse hourly GC must NOT prune deleted sessions, while SessionStart hook MUST prune them!
      appendFileSync(
        join(cleanDataDir, 'rewind-index.jsonl'),
        JSON.stringify({ id: 'ckpt_del2', ts: tenMinAgo, conversationId: deletedId2, absPath: '/tmp/ws/gone2.ts', existed: true, blobHash: deletedOnlyHash2, size: 22 }) + '\n',
        'utf-8',
      );
      const curState = loadAgentEditsState();
      curState.editsByConversation[deletedId2] = ['/tmp/ws/gone2.ts'];
      curState.conversationWorkspaces[deletedId2] = '/tmp/ws';
      curState.conversationUpdatedAt = { ...(curState.conversationUpdatedAt || {}), [deletedId2]: tenMinAgo };
      curState.recentEdits.push({ path: '/tmp/ws/gone2.ts', tool: 'edit_file', conversationId: deletedId2, ts: tenMinAgo });
      writeFileSync(join(cleanDataDir, 'agent-edits.json'), JSON.stringify(curState, null, 2), 'utf-8');
      const twoHoursAgo14 = new Date(now - 2 * 60 * 60 * 1000);
      writeFileSync(join(cleanDataDir, '.last-gc'), String(now - 2 * 60 * 60 * 1000), 'utf-8');
      utimesSync(join(cleanDataDir, '.last-gc'), twoHoursAgo14, twoHoursAgo14);

      const preNoPruneTarget = join(tempRoot, 'pre-gc-no-prune.ts');
      writeFileSync(preNoPruneTarget, 'export const z = 1;\n', 'utf-8');
      execFileSync(
        process.execPath,
        [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs'), '--event', 'PreToolUse'],
        {
          cwd: tempRoot,
          env: { ...process.env, PLUGIN_DATA: cleanDataDir, ANTIGRAVITY_APP_DATA_DIR: cleanAppDir },
          input: JSON.stringify({ conversationId: aliveId, workspacePaths: [tempRoot], toolCall: { id: 'tc-pre-noprune', name: 'edit_file', args: { Path: preNoPruneTarget } } }),
          encoding: 'utf-8',
        },
      );
      assert.equal(loadRewindIndex().entries.some((e) => e.conversationId === deletedId2), true, 'PreToolUse hourly GC must NOT scan/prune deleted sessions');

      const ssOut = execFileSync(
        process.execPath,
        [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs'), '--event', 'SessionStart'],
        {
          cwd: tempRoot,
          env: { ...process.env, PLUGIN_DATA: cleanDataDir, ANTIGRAVITY_APP_DATA_DIR: cleanAppDir },
          input: JSON.stringify({ conversationId: aliveId, workspacePaths: ['/tmp/ws'] }),
          encoding: 'utf-8',
        },
      );
      assert.equal(ssOut.trim(), '{}');
      const stateAfterHook = loadAgentEditsState();
      assert.equal(Boolean(stateAfterHook?.editsByConversation?.[deletedId2]), false, 'SessionStart hook must prune deleted session from agent-edits.json');
      assert.equal(existsSync(join(cleanDataDir, 'rewind-blobs', deletedOnlyHash2)), false, 'SessionStart hook must sweep old deleted session exclusive blob');
      assert.equal(loadRewindIndex().entries.some((e) => e.conversationId === deletedId2), false, 'SessionStart hook must prune deleted session checkpoints');
      assert.equal(loadRewindIndex().entries.some((e) => e.conversationId === aliveId), true, 'SessionStart hook must keep alive session checkpoints');
    } finally {
      process.env.PLUGIN_DATA = prevPluginData14;
      process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData14;
    }
  }
  console.log('   ✓ Automatic cleanup of deleted sessions (storage-manager + SessionStart hook) passed');

  console.log('15. Testing Top-Level Multi-Project Folder Grouping (extraWorkspaces + Worktrees + Other Bucket)...');
  {
    const pgBase = join(tempRoot, 'project-groups');
    const projA = join(pgBase, 'proj-alpha');
    const projB = join(pgBase, 'proj-beta');
    const projBWt = join(projB, '.worktrees', 'feat-beta');
    const extRepo = join(pgBase, 'ext-utils');
    const nonGitScratch = join(pgBase, 'scratch-notes', 'note.md');

    initGitRepo(projA);
    writeFileSync(join(projA, 'a.ts'), 'export const a = 1;\n', 'utf-8');
    execFileSync('git', ['add', '.'], { cwd: projA, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init alpha'], { cwd: projA, stdio: 'ignore' });

    initGitRepo(projB);
    writeFileSync(join(projB, 'b.ts'), 'export const b = 1;\n', 'utf-8');
    execFileSync('git', ['add', '.'], { cwd: projB, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init beta'], { cwd: projB, stdio: 'ignore' });
    mkdirSync(join(projB, '.worktrees'), { recursive: true });
    execFileSync('git', ['worktree', 'add', '-b', 'feat-beta', projBWt], { cwd: projB, stdio: 'ignore' });
    writeFileSync(join(projBWt, 'b.ts'), 'export const b = 2;\n', 'utf-8');

    initGitRepo(extRepo);
    writeFileSync(join(extRepo, 'ext.ts'), 'export const e = 1;\n', 'utf-8');
    execFileSync('git', ['add', '.'], { cwd: extRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init ext'], { cwd: extRepo, stdio: 'ignore' });
    writeFileSync(join(extRepo, 'ext.ts'), 'export const e = 2;\n', 'utf-8');

    mkdirSync(dirname(nonGitScratch), { recursive: true });
    writeFileSync(nonGitScratch, '# scratch\n', 'utf-8');

    const canonA = canonicalizePath(projA);
    const canonB = canonicalizePath(projB);
    const canonBWt = canonicalizePath(projBWt);
    const canonExt = canonicalizePath(extRepo);

    // 15a. Single configured repo with no external edits -> 1 group (UI hides project bar)
    const singleGroupRes = await discoverSessionTargets({
      anchorWorkspace: projA,
      orderedSessionPaths: [],
      skipCache: true,
    });
    assert.equal(singleGroupRes.projectGroups.length, 1, 'Single project with no external edits must have 1 group');
    assert.equal(singleGroupRes.projectGroups[0].id, canonA);
    assert.equal(singleGroupRes.projectGroups[0].isOther, false);
    assert.equal(singleGroupRes.activeProjectGroupId, canonA);

    // 15b. Multi-root Project (projA + projB) with no external edits -> 2 groups, no __other__, projB worktrees grouped under projB
    const twoFoldersRes = await discoverSessionTargets({
      anchorWorkspace: projA,
      extraWorkspaces: [projB],
      orderedSessionPaths: [join(projBWt, 'b.ts')],
      skipCache: true,
    });
    assert.equal(twoFoldersRes.projectGroups.length, 2, 'Two Project folders with no external edits must produce 2 groups without Other');
    assert.deepEqual(
      twoFoldersRes.projectGroups.map((g) => g.id),
      [canonA, canonB],
      'Project groups must preserve Antigravity folder registration order',
    );
    const grpB = twoFoldersRes.projectGroups[1];
    assert.equal(grpB.name, 'proj-beta');
    assert.equal(grpB.targets.includes(canonB), true, 'projB root must belong to projB group');
    assert.equal(grpB.targets.includes(canonBWt), true, 'projB linked worktree must be discovered and grouped under projB');
    assert.equal(grpB.defaultTarget, canonBWt, 'projB defaultTarget must prefer latest session-edited worktree');
    assert.equal(grpB.sessionCount, 1);
    assert.equal(twoFoldersRes.selectedRoot, canonBWt);
    assert.equal(twoFoldersRes.activeProjectGroupId, canonB);

    // 15c. Add external unowned Git repo + non-Git scratch file -> 3rd __other__ group holds ONLY extRepo (not non-Git scratch)
    const withOtherRes = await discoverSessionTargets({
      anchorWorkspace: projA,
      extraWorkspaces: [projB],
      orderedSessionPaths: [join(projBWt, 'b.ts'), nonGitScratch, join(extRepo, 'ext.ts')],
      skipCache: true,
    });
    assert.equal(withOtherRes.projectGroups.length, 3, 'External Git repo must create 3rd Other group');
    assert.deepEqual(
      withOtherRes.projectGroups.map((g) => g.id),
      [canonA, canonB, OTHER_PROJECT_GROUP_ID],
    );
    const grpOther = withOtherRes.projectGroups[2];
    assert.equal(grpOther.isOther, true);
    assert.deepEqual(grpOther.targets, [canonExt], 'Other group must include external Git repo and exclude non-Git scratch');
    assert.equal(grpOther.defaultTarget, canonExt);
    assert.equal(grpOther.sessionCount, 1);
    assert.equal(withOtherRes.selectedRoot, canonExt);
    assert.equal(withOtherRes.activeProjectGroupId, OTHER_PROJECT_GROUP_ID);

    // 15d. Explicitly selecting projA switches activeProjectGroupId back to projA while keeping all 3 groups
    const switchBackRes = await discoverSessionTargets({
      anchorWorkspace: projA,
      extraWorkspaces: [projB],
      explicitTarget: projA,
      orderedSessionPaths: [join(projBWt, 'b.ts'), join(extRepo, 'ext.ts')],
      skipCache: true,
    });
    assert.equal(switchBackRes.projectGroups.length, 3);
    assert.equal(switchBackRes.selectedRoot, canonA);
    assert.equal(switchBackRes.activeProjectGroupId, canonA);
  }
  console.log('   ✓ Top-level multi-project folder grouping (extraWorkspaces + worktrees + Other bucket) passed');

  console.log('16. Testing Smart Opened-IDE Detection, Clean IDE Errors, Historical Turn Diff & Batch Diff...');
  {
    // 16a. JetBrains recentProjects.xml & VS Code storage.json parsers
    const fakeHome = join(tempRoot, 'fake-home');
    const jbProjA = join(fakeHome, 'code', 'alpha & beta');
    const jbProjClosed = join(fakeHome, 'code', 'closed-proj');
    const jbXml = `<application><component name="RecentProjectsManager"><option name="additionalInfo"><map>
      <entry key="$USER_HOME$/code/alpha &amp; beta"><value><RecentProjectMetaInfo opened="true" /></value></entry>
      <entry key="$USER_HOME$/code/closed-proj"><value><RecentProjectMetaInfo frameTitle="closed" /></value></entry>
    </map></option></component></application>`;
    const jbParsed = parseJetBrainsRecentProjectsXml(jbXml, fakeHome);
    assert.deepEqual(jbParsed, [canonicalizePath(jbProjA)], 'Must extract only opened="true" JetBrains projects with decoded entities');
    assert.equal(jbParsed.includes(canonicalizePath(jbProjClosed)), false);

    const vscFolderA = join(tempRoot, 'vsc-open-a');
    const vscFolderB = join(tempRoot, 'vsc-open-b');
    const toFileUri = (p) => `file://${p.replace(/\\/g, '/').startsWith('/') ? '' : '/'}${p.replace(/\\/g, '/')}`;
    const vscStorage = JSON.stringify({
      windowsState: {
        lastActiveWindow: { folder: toFileUri(vscFolderA) },
        openedWindows: [{ folder: toFileUri(vscFolderB) }],
      },
    });
    const vscParsed = parseVsCodeStorageJson(vscStorage);
    assert.deepEqual(vscParsed, [canonicalizePath(vscFolderA), canonicalizePath(vscFolderB)]);

    // 16b. recommendIdeForWorkspace priority: running IDE holding folder open > saved preference
    const mockWs = join(tempRoot, 'smart-ide-ws');
    const mockSub = join(mockWs, 'packages', 'web');
    mkdirSync(mockSub, { recursive: true });
    rememberWorkspaceIde(canonicalizePath(mockWs), 'idea');
    const mockIdes = [
      { id: 'idea', installed: true, running: true },
      { id: 'zed', installed: true, running: true },
      { id: 'vscode', installed: true, running: false },
    ];
    const openedInZed = new Map([['zed', [canonicalizePath(mockWs)]]]);
    assert.equal(
      recommendIdeForWorkspace(mockIdes, mockWs, [], { openedWorkspacesByIde: openedInZed }),
      'zed',
      'Running IDE that has current folder open must override saved workspace IDE',
    );
    assert.equal(
      recommendIdeForWorkspace(mockIdes, mockSub, [], { openedWorkspacesByIde: openedInZed }),
      'zed',
      'Child folder inside an opened monorepo root must also match that running IDE',
    );
    const openedInBoth = new Map([
      ['zed', [canonicalizePath(mockWs)]],
      ['idea', [canonicalizePath(mockWs)]],
    ]);
    assert.equal(
      recommendIdeForWorkspace(mockIdes, mockWs, [], { openedWorkspacesByIde: openedInBoth }),
      'idea',
      'When two running IDEs both have the folder open, saved preference must break the tie',
    );
    assert.equal(
      recommendIdeForWorkspace(mockIdes, mockWs, [], { openedWorkspacesByIde: new Map() }),
      'idea',
      'When no running IDE has the folder open, must fall back to saved workspace IDE',
    );
    assert.equal(
      matchOpenedIdeForWorkspace(mockIdes, mockWs, new Map([['vscode', [canonicalizePath(mockWs)]]])),
      null,
      'Non-running IDE must never be matched as currently open',
    );

    // 16c. cleanIdeProcessError filters harmless JVM/agent noise and keeps stdout error + exit code
    const noisyStderr = [
      'WARNING: package jdk.internal.org.objectweb.asm not in java.base',
      'WARNING: package jdk.internal.org.objectweb.asm.tree not in java.base',
      '================',
      'ja-netfilter 2022.2.0',
      'A javaagent framework :)',
    ].join('\n');
    assert.equal(cleanIdeProcessError('', noisyStderr, 1, null), '进程退出码 1');
    assert.equal(
      cleanIdeProcessError('Cannot connect to running IDE instance', noisyStderr, 1, null),
      'Cannot connect to running IDE instance (exit 1)',
    );

    // 16d. Historical Turn-scoped & Session-scoped external Diff reconstruction (#10 + #6)
    const tdRepo = join(tempRoot, 'turn-diff-repo');
    initGitRepo(tdRepo);
    const tdFile = join(tdRepo, 'src', 'calc.ts');
    const tdFile2 = join(tdRepo, 'src', 'extra.ts');
    mkdirSync(join(tdRepo, 'src'), { recursive: true });
    writeFileSync(tdFile, 'export const v = 0;\n', 'utf-8');
    writeFileSync(tdFile2, 'export const e = 0;\n', 'utf-8');
    writeFileSync(join(tdRepo, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf-8');
    execFileSync('git', ['add', '.'], { cwd: tdRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init v0'], { cwd: tdRepo, stdio: 'ignore' });

    // Simulate pre-session change (v0 -> v1), Turn 1 (v1 -> v2), Turn 2 (v2 -> v3 + extra.ts)
    const v1 = 'export const v = 1;\n';
    const v2 = 'export const v = 2;\n';
    const v3 = 'export const v = 3;\n';
    writeFileSync(tdFile, v3, 'utf-8');
    writeFileSync(tdFile2, 'export const e = 2;\n', 'utf-8');
    writeFileSync(join(tdRepo, 'package-lock.json'), '{"lockfileVersion":4}\n', 'utf-8');

    const tdConvId = '55555555-5555-4555-8555-555555555555';
    const tdLogsDir = join(tempAppData, 'brain', tdConvId, '.system_generated', 'logs');
    mkdirSync(tdLogsDir, { recursive: true });
    const canonTdFile = canonicalizePath(tdFile);
    const canonTdFile2 = canonicalizePath(tdFile2);
    writeFileSync(
      join(tdLogsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Turn 1 update calc', created_at: '2026-12-01T10:00:00Z' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T10:00:02Z',
          tool_calls: [{ id: 'tc_td_1', name: 'edit_file', args: { Path: canonTdFile, Target: 'export const v = 1;', Replacement: 'export const v = 2;' } }],
        }),
        JSON.stringify({ type: 'GENERIC', tool_call_id: 'tc_td_1', content: `Made 1 replacement in ${canonTdFile} starting at line 1` }),
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Turn 2 update calc and extra', created_at: '2026-12-01T10:01:00Z' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T10:01:02Z',
          tool_calls: [
            { id: 'tc_td_2', name: 'edit_file', args: { Path: canonTdFile, Target: 'export const v = 2;', Replacement: 'export const v = 3;' } },
            { id: 'tc_td_3', name: 'edit_file', args: { Path: canonTdFile2, Target: 'export const e = 0;', Replacement: 'export const e = 2;' } },
          ],
        }),
        JSON.stringify({ type: 'GENERIC', tool_call_id: 'tc_td_2', content: `Made 1 replacement in ${canonTdFile} starting at line 1` }),
        JSON.stringify({ type: 'GENERIC', tool_call_id: 'tc_td_3', content: `Made 1 replacement in ${canonTdFile2} starting at line 1` }),
      ].join('\n') + '\n',
      'utf-8',
    );

    // First test WITHOUT PreToolUse snapshots (reverse-patch historical turn reconstruction)
    invalidateRewindCaches();
    const t1NoSnap = await resolveScopedFileBeforeAfter({
      workspace: tdRepo,
      relPath: 'src/calc.ts',
      scope: 'turn',
      conversationId: tdConvId,
      turnNumber: 1,
    });
    assert.equal(t1NoSnap.ok, true);
    assert.equal(t1NoSnap.beforeBuf.toString('utf-8'), v1, 'Turn 1 without snapshot must reconstruct v1 as before');
    assert.equal(t1NoSnap.afterBuf.toString('utf-8'), v2, 'Turn 1 without snapshot must reconstruct v2 (NOT v3!) as after');
    assert.equal(t1NoSnap.canUseLiveRightFile, false, 'Historical Turn 1 must use snapshot right file, never live Turn 2 file');

    // Now write exact PreToolUse snapshots for Turn 1 (v1) and Turn 2 (v2)
    const blobsDir16 = join(tempDataDir, 'rewind-blobs');
    mkdirSync(blobsDir16, { recursive: true });
    const { createHash } = await import('node:crypto');
    const hashV1 = createHash('sha256').update(v1).digest('hex');
    const hashV2 = createHash('sha256').update(v2).digest('hex');
    writeFileSync(join(blobsDir16, hashV1), v1, 'utf-8');
    writeFileSync(join(blobsDir16, hashV2), v2, 'utf-8');
    appendFileSync(
      join(tempDataDir, 'rewind-index.jsonl'),
      [
        JSON.stringify({ id: 'ckpt_td_1', ts: Date.parse('2026-12-01T10:00:01Z'), conversationId: tdConvId, toolCallId: 'tc_td_1', absPath: canonTdFile, existed: true, blobHash: hashV1, size: v1.length }),
        JSON.stringify({ id: 'ckpt_td_2', ts: Date.parse('2026-12-01T10:01:01Z'), conversationId: tdConvId, toolCallId: 'tc_td_2', absPath: canonTdFile, existed: true, blobHash: hashV2, size: v2.length }),
      ].join('\n') + '\n',
      'utf-8',
    );
    invalidateRewindCaches();

    const t1WithSnap = await resolveScopedFileBeforeAfter({
      workspace: tdRepo,
      relPath: 'src/calc.ts',
      scope: 'turn',
      conversationId: tdConvId,
      turnNumber: 1,
    });
    assert.equal(t1WithSnap.ok, true);
    assert.equal(t1WithSnap.beforeBuf.toString('utf-8'), v1);
    assert.equal(t1WithSnap.afterBuf.toString('utf-8'), v2);
    assert.equal(t1WithSnap.canUseLiveRightFile, false);

    const t2WithSnap = await resolveScopedFileBeforeAfter({
      workspace: tdRepo,
      relPath: 'src/calc.ts',
      scope: 'turn',
      conversationId: tdConvId,
      turnNumber: 2,
    });
    assert.equal(t2WithSnap.ok, true);
    assert.equal(t2WithSnap.beforeBuf.toString('utf-8'), v2);
    assert.equal(t2WithSnap.afterBuf.toString('utf-8'), v3);
    assert.equal(t2WithSnap.canUseLiveRightFile, true, 'Latest turn may open live disk file on right side for direct editing');

    const sessSnap = await resolveScopedFileBeforeAfter({
      workspace: tdRepo,
      relPath: 'src/calc.ts',
      scope: 'session',
      conversationId: tdConvId,
    });
    assert.equal(sessSnap.ok, true);
    assert.equal(sessSnap.beforeBuf.toString('utf-8'), v1, 'Session diff must start from earliest session snapshot (v1)');
    assert.equal(sessSnap.afterBuf.toString('utf-8'), v3);

    const gitSnap = await resolveScopedFileBeforeAfter({
      workspace: tdRepo,
      relPath: 'src/calc.ts',
      scope: 'git',
      conversationId: tdConvId,
    });
    assert.equal(gitSnap.ok, true);
    assert.equal(gitSnap.beforeBuf.toString('utf-8'), 'export const v = 0;\n', 'Git diff must compare against HEAD (v0)');
    assert.equal(gitSnap.afterBuf.toString('utf-8'), v3);

    // 16e. Batch all-files diff resolution per scope + recursive diff-cache cleanup
    const batchT1 = await resolveAllScopedFilesBeforeAfter({
      workspace: tdRepo,
      scope: 'turn',
      conversationId: tdConvId,
      turnNumber: 1,
    });
    assert.equal(batchT1.ok, true);
    assert.deepEqual(batchT1.files.map((f) => f.relPath), ['src/calc.ts'], 'Turn 1 batch diff must include only Turn 1 files');

    const batchGitCodeOnly = await resolveAllScopedFilesBeforeAfter({
      workspace: tdRepo,
      scope: 'git',
      hideNoise: true,
    });
    assert.equal(batchGitCodeOnly.ok, true);
    assert.equal(batchGitCodeOnly.files.some((f) => f.relPath === 'package-lock.json'), false, 'hideNoise must exclude lockfiles in git batch diff');
    assert.equal(batchGitCodeOnly.files.some((f) => f.relPath === 'src/calc.ts'), true);

    const batchDir = join(tempDataDir, 'diff-cache', 'batch-turn-1-abcd1234', 'before');
    mkdirSync(batchDir, { recursive: true });
    writeFileSync(join(batchDir, 'calc.ts'), v1, 'utf-8');
    const statsWithBatch = getStorageStats();
    assert.ok(statsWithBatch.diffCacheBytes >= v1.length, 'getStorageStats must count files inside diff-cache/batch-* subdirectories');
    await runStorageCleanup({ mode: 'manual' });
    assert.equal(existsSync(join(tempDataDir, 'diff-cache', 'batch-turn-1-abcd1234')), false, 'Manual cleanup must recursively remove diff-cache/batch-* directories');
  }
  console.log('   ✓ Smart opened-IDE detection, clean IDE errors, historical turn diff & batch diff passed');

  console.log('\nALL v2.1.0 REGRESSION TESTS PASSED!');
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
