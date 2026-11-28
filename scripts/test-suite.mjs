import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractAstSymbols } from '../src/server/ast-parser.mjs';
import { analyzeWorkspaceDiff, getSingleFileDiff, parseUnifiedDiff } from '../src/server/diff-engine.mjs';
import { highlightHunks } from '../src/server/highlighter.mjs';
import { annotateHunksWithSymbols } from '../src/server/hunk-annotator.mjs';
import { buildUrl, buildWindowsCmdInvocation, jumpToIde, openDiffInIde, recommendIdeForWorkspace, tokenizeCommand } from '../src/server/ide-manager.mjs';
import { canonicalizePath, resolvePathInsideRoot } from '../src/server/path-safety.mjs';
import { loadAgentEditsState, loadPrefs, rememberWorkspaceIde, savePrefs } from '../src/server/prefs-store.mjs';
import {
  buildHunkFromReplacement,
  buildSessionFallbackFiles,
  buildTurnView,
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

  // Clearing a customCliPaths entry removes it cleanly from prefs
  savePrefs({ customCliPaths: { cursor: '/opt/cursor' } });
  assert.equal(loadPrefs().customCliPaths.cursor, '/opt/cursor');
  savePrefs({ customCliPaths: { cursor: '' } });
  assert.equal(loadPrefs().customCliPaths.cursor, undefined);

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

  console.log('\nALL v1.5.0 REGRESSION TESTS PASSED!');
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
