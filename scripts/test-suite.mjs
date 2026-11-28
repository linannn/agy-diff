import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifySymbolHitsInFile, extractAstSymbols } from '../src/server/ast-parser.mjs';
import { analyzeWorkspaceDiff, getSingleFileDiff, parseUnifiedDiff } from '../src/server/diff-engine.mjs';
import { highlightHunks } from '../src/server/highlighter.mjs';
import { annotateHunksWithSymbols } from '../src/server/hunk-annotator.mjs';
import { buildUrl, buildWindowsCmdInvocation, jumpToIde, openDiffInIde, recommendIdeForWorkspace, tokenizeCommand } from '../src/server/ide-manager.mjs';
import { analyzeSymbolImpact, invalidateImpactCache } from '../src/server/impact-analyzer.mjs';
import { canonicalizePath, resolvePathInsideRoot } from '../src/server/path-safety.mjs';
import { loadAgentEditsState, loadPrefs, rememberWorkspaceIde, savePrefs } from '../src/server/prefs-store.mjs';
import { getRewindInfo, loadRewindIndex, rewindChanges, undoRewind } from '../src/server/rewind-engine.mjs';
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

  console.log('\nALL v2.0.0 REGRESSION TESTS PASSED!');
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
