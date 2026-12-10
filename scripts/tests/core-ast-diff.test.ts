import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractAstSymbols } from '../../src/server/ast-parser.ts';
import { analyzeWorkspaceDiff, getSingleFileDiff, parseUnifiedDiff } from '../../src/server/diff-engine.ts';
import { highlightHunks } from '../../src/server/highlighter.ts';
import { openDiffInIde } from '../../src/server/ide-diff-launcher.ts';
import { buildWindowsCmdInvocation, jumpToIde, tokenizeCommand } from '../../src/server/ide-manager.ts';
import { canonicalizePath, resolvePathInsideRoot } from '../../src/server/path-safety.ts';
import { savePrefs } from '../../src/server/prefs-store.ts';
import { filterFileCards } from '../../src/shared/web-pure.ts';
import type { TestContext } from './harness.ts';

export async function run(ctx: TestContext): Promise<void> {
  const { tempRoot, initGitRepo } = ctx;
  console.log('1. Testing multi-language AST (TS abstract class, React nested, class fields, Python, Java, Go generics, Kotlin)...');
  const tsxSample = `import React from 'react';
export abstract class BaseStore {
  abstract load(id: string): Promise<void>;
  get status() { return 'ok'; }
}
export interface Store {
  save(item: string): boolean;
}
export function execWithCallback(cb: { onDone(): void }): void {
  cb.onDone();
}
export const UserCard = React.memo(React.forwardRef(({ id }: { id: string }, ref) => {
  return <div ref={ref}>{id}</div>;
}));
export class ApiClient {
  get(id: string): string;
  get(id: number): number;
  get(id: string | number): string | number { return id; }
  onError = (err: Error) => err.message;
  async fetchUser(id: string) { return id; }
}
export declare class AmbientClient {
  ping(): void;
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
  assert.ok(tsxAst.symbols.some((s) => s.kind === 'method' && s.fullName === 'BaseStore.load' && s.params.includes('id: string')), 'abstract_method_signature must be extracted');
  assert.ok(tsxAst.symbols.some((s) => s.fullName === 'BaseStore.status'));
  assert.ok(tsxAst.symbols.some((s) => s.kind === 'class' && s.name === 'Store'), 'interface_declaration must be detected');
  assert.ok(tsxAst.symbols.some((s) => s.kind === 'method' && s.fullName === 'Store.save' && s.params.includes('item: string')), 'interface method_signature must be extracted');
  assert.equal(tsxAst.symbols.some((s) => s.name === 'onDone'), false, 'Inline callback object_type method_signature must not be extracted as a top-level symbol');
  assert.equal(tsxAst.symbols.filter((s) => s.fullName === 'ApiClient.get').length, 3, 'Class overload method_signatures plus implementation must all be extracted');
  assert.ok(tsxAst.symbols.some((s) => s.kind === 'method' && s.fullName === 'AmbientClient.ping'), 'Ambient declare class method_signature must be extracted');
  assert.ok(tsxAst.symbols.some((s) => s.name === 'UserCard'));
  assert.ok(tsxAst.symbols.some((s) => s.fullName === 'ApiClient.onError'));
  assert.ok(tsxAst.symbols.some((s) => s.fullName === 'ApiClient.fetchUser'));
  assert.ok(tsxAst.symbols.some((s) => s.name === 'idStream'));
  assert.ok(tsxAst.symbols.some((s) => s.name === 'onSubmit'));
  assert.ok(tsxAst.symbols.some((s) => s.name === 'handleCancel'));

  const tsNestedAst = await extractAstSymbols(
    [
      'class Page {',
      '  render() {',
      '    function local() { return 1; }',
      '    const helper = () => 2;',
      '    class LocalWidget {',
      '      draw() { return local() + helper(); }',
      '    }',
      '    return new LocalWidget().draw();',
      '  }',
      '  onTap = () => {',
      '    function innerTap() { return true; }',
      '    return innerTap();',
      '  };',
      '}',
      '',
    ].join('\n'),
    '/virtual/page.ts',
  );
  const pageRender = tsNestedAst.symbols.find((s) => s.fullName === 'Page.render');
  assert.ok(pageRender && pageRender.kind === 'method' && pageRender.className === 'Page');
  const tsLocalFn = tsNestedAst.symbols.find((s) => s.name === 'local');
  assert.ok(tsLocalFn && tsLocalFn.kind === 'function' && tsLocalFn.className === '' && tsLocalFn.fullName === 'local', 'JS/TS local function inside class method must NOT inherit enclosing class');
  const tsHelperFn = tsNestedAst.symbols.find((s) => s.name === 'helper');
  assert.ok(tsHelperFn && tsHelperFn.kind === 'function' && tsHelperFn.className === '' && tsHelperFn.fullName === 'helper', 'JS/TS local arrow function inside class method must NOT inherit enclosing class');
  const tsLocalCls = tsNestedAst.symbols.find((s) => s.name === 'LocalWidget');
  assert.ok(tsLocalCls && tsLocalCls.kind === 'class' && tsLocalCls.className === '' && tsLocalCls.fullName === 'LocalWidget');
  const tsLocalDraw = tsNestedAst.symbols.find((s) => s.name === 'draw');
  assert.ok(tsLocalDraw && tsLocalDraw.kind === 'method' && tsLocalDraw.className === 'LocalWidget' && tsLocalDraw.fullName === 'LocalWidget.draw');
  const tsOnTap = tsNestedAst.symbols.find((s) => s.fullName === 'Page.onTap');
  assert.ok(tsOnTap && tsOnTap.kind === 'method' && tsOnTap.className === 'Page');
  const tsInnerTap = tsNestedAst.symbols.find((s) => s.name === 'innerTap');
  assert.ok(tsInnerTap && tsInnerTap.kind === 'function' && tsInnerTap.className === '' && tsInnerTap.fullName === 'innerTap', 'JS/TS local function inside class arrow field must NOT inherit enclosing class');

  const pyAst = await extractAstSymbols(
    [
      'class UserService:',
      '    @staticmethod',
      '    def normalize(name: str) -> str:',
      '        def trim_inner(v: str) -> str:',
      '            return v.strip()',
      '        class LocalHelper:',
      '            def run(self) -> str:',
      '                return trim_inner(name)',
      '        return LocalHelper().run()',
      '',
    ].join('\n'),
    '/virtual/user_service.py',
  );
  assert.ok(pyAst.symbols.some((s) => s.kind === 'class' && s.name === 'UserService'));
  const norm = pyAst.symbols.find((s) => s.fullName === 'UserService.normalize');
  assert.ok(norm && norm.kind === 'method' && norm.startLine === 2 && norm.nameLine === 3);
  const innerFn = pyAst.symbols.find((s) => s.name === 'trim_inner');
  assert.ok(innerFn && innerFn.kind === 'function' && innerFn.className === '' && innerFn.fullName === 'trim_inner', 'Nested Python local function must NOT inherit enclosing class name');
  const localCls = pyAst.symbols.find((s) => s.name === 'LocalHelper');
  assert.ok(localCls && localCls.kind === 'class' && localCls.className === '' && localCls.fullName === 'LocalHelper');
  const localMethod = pyAst.symbols.find((s) => s.name === 'run');
  assert.ok(localMethod && localMethod.kind === 'method' && localMethod.className === 'LocalHelper' && localMethod.fullName === 'LocalHelper.run');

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
  } catch (err: unknown) {
    if (process.platform === 'win32' && (err as NodeJS.ErrnoException)?.code === 'EPERM') symlinksSupported = false;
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
    assert.ok(secDiff.files);
    const leakCard = secDiff.files.find((f) => f.path === 'tracked_leak.py');
    assert.ok(leakCard, 'Tracked symlink appears in diff');
    assert.ok(leakCard.methods);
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
  assert.ok(winSafe.ok);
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
  const manyWs: Record<string, string> = {};
  for (let i = 0; i < 70; i++) manyWs[`/ws/${i}`] = 'vscode';
  const savedPrefs = savePrefs({
    defaultMode: 'evil_mode',
    jetbrainsProjectArg: 'drop_table',
    workspaceIde: { ...manyWs, ['__proto__']: 'idea', '/ws/bad': 'evil_ide' },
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
  assert.ok(mnDiff.files);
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
  assert.equal(parsedConflict.get('good.ts')?.added, 1, 'Merge conflict must not bleed into previous file');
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
  assert.ok(cFile);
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
  assert.ok(unbornDiff.files?.some((f) => f.path === 'init.ts'));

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
  const twoLines = wDiff1.files?.find((f) => f.path === 'two_lines.ts');
  assert.ok(twoLines);
  assert.equal(twoLines.added, 2, 'Trailing newline must NOT create phantom 3rd blank line');

  // Rename single-file diff with oldPath must show 1 del / 1 add (NOT 4 adds!)
  const renSingle = await getSingleFileDiff(workRepo, 'new_name.py', { oldPath: 'old_name.py' });
  assert.ok(renSingle.ok);
  assert.ok(renSingle.hunks);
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
  assert.ok(sigDiff.hunks);
  assert.equal(sigDiff.hunks[0].symbol?.name, 'calc', 'Signature edit must preserve hunk.symbol = calc');
  const sigDividers = sigDiff.hunks[0].lines.filter((l) => l.methodDivider);
  assert.equal(sigDividers.length, 0, 'Signature edit must NOT inject a methodDivider splitting - and + lines');

  const svcOverview = await analyzeWorkspaceDiff(sigRepo);
  const svcCard = svcOverview.files?.find((f) => f.path === 'Service.java');
  assert.ok(svcCard?.methods);
  assert.ok(!svcCard.methods.some((m) => m.name === 'methodB'), 'Pure deletion of methodA must not attribute to untouched methodB');

  // D4 (20261210): Editing ONLY a TypeScript class overload signature must attribute to `Client.get` and match method filter `get`
  const overloadFile = join(sigRepo, 'client.ts');
  writeFileSync(
    overloadFile,
    [
      'export class Client {',
      '  get(id: string): string;',
      '  get(id: number): number;',
      '  get(id: string | number): string | number {',
      '    return id;',
      '  }',
      '}',
      '',
    ].join('\n'),
    'utf-8',
  );
  execFileSync('git', ['add', 'client.ts'], { cwd: sigRepo });
  execFileSync('git', ['commit', '-m', 'add ts overload class'], { cwd: sigRepo, stdio: 'ignore' });
  // Change ONLY the first overload signature line while keeping implementation untouched
  writeFileSync(
    overloadFile,
    [
      'export class Client {',
      '  get(id: string | null): string;',
      '  get(id: number): number;',
      '  get(id: string | number): string | number {',
      '    return id;',
      '  }',
      '}',
      '',
    ].join('\n'),
    'utf-8',
  );
  const overloadOverview = await analyzeWorkspaceDiff(sigRepo);
  const overloadCard = overloadOverview.files?.find((f) => f.path === 'client.ts');
  assert.ok(overloadCard, 'client.ts must appear in workspace diff');
  assert.ok(
    (overloadCard.methods || []).some((m) => m.name === 'get' && m.className === 'Client'),
    `Editing TS class overload signature must extract Client.get, got: ${JSON.stringify(overloadCard.methods)}`,
  );
  const filteredOverload = filterFileCards(overloadOverview.files || [], {
    scope: 'git',
    filterQuery: 'get',
    hideNoise: false,
  });
  assert.ok(filteredOverload.some((f) => f.path === 'client.ts'), 'Filtering by method name "get" must include client.ts');

  // 20261210: Editing ONLY TS top-level function overload, .d.ts declare function, or Rust trait required method
  // must extract callable symbol names so method filtering still finds those files (and never match TS function_type)
  const catalogFile = join(sigRepo, 'catalog.ts');
  const apiDtsFile = join(sigRepo, 'api.d.ts');
  const rustTraitFile = join(sigRepo, 'lib.rs');
  writeFileSync(
    catalogFile,
    [
      'export type Cb = (x: number) => void;',
      'export function lookup(id: string): number;',
      'export function lookup(id: number): number;',
      'export function lookup(id: string | number): number {',
      '  return typeof id === "number" ? id : id.length;',
      '}',
      '',
    ].join('\n'),
    'utf-8',
  );
  writeFileSync(apiDtsFile, 'export declare function connect(url: string): Promise<void>;\n', 'utf-8');
  writeFileSync(
    rustTraitFile,
    [
      'pub trait Loader {',
      '    fn load(&self, path: &str) -> Result<String, ()>;',
      '}',
      '',
    ].join('\n'),
    'utf-8',
  );
  execFileSync('git', ['add', 'catalog.ts', 'api.d.ts', 'lib.rs'], { cwd: sigRepo });
  execFileSync('git', ['commit', '-m', 'add ts and rust function signatures'], { cwd: sigRepo, stdio: 'ignore' });
  writeFileSync(
    catalogFile,
    [
      'export type Cb = (x: string) => void;',
      'export function lookup(id: string | null): number;',
      'export function lookup(id: number): number;',
      'export function lookup(id: string | number | null): number {',
      '  return typeof id === "number" ? id : (id ? id.length : 0);',
      '}',
      '',
    ].join('\n'),
    'utf-8',
  );
  writeFileSync(apiDtsFile, 'export declare function connect(url: string, timeoutMs?: number): Promise<void>;\n', 'utf-8');
  writeFileSync(
    rustTraitFile,
    [
      'pub trait Loader {',
      '    fn load(&self, path: &str, strict: bool) -> Result<String, ()>;',
      '}',
      '',
    ].join('\n'),
    'utf-8',
  );
  const sigOnlyOverview = await analyzeWorkspaceDiff(sigRepo);
  const catalogCard = sigOnlyOverview.files?.find((f) => f.path === 'catalog.ts');
  const apiDtsCard = sigOnlyOverview.files?.find((f) => f.path === 'api.d.ts');
  const rustTraitCard = sigOnlyOverview.files?.find((f) => f.path === 'lib.rs');
  assert.ok(catalogCard?.methods?.some((m) => m.name === 'lookup'), `catalog.ts must extract lookup, got: ${JSON.stringify(catalogCard?.methods)}`);
  assert.ok(!catalogCard?.methods?.some((m) => m.name === 'Cb'), 'TS type alias function_type must not be misclassified as a function symbol');
  assert.ok(apiDtsCard?.methods?.some((m) => m.name === 'connect'), `api.d.ts must extract connect, got: ${JSON.stringify(apiDtsCard?.methods)}`);
  assert.ok(
    rustTraitCard?.methods?.some((m) => m.name === 'load' && m.className === 'Loader'),
    `lib.rs must extract Loader.load, got: ${JSON.stringify(rustTraitCard?.methods)}`,
  );
  for (const [query, expectedPath] of [
    ['lookup', 'catalog.ts'],
    ['connect', 'api.d.ts'],
    ['load', 'lib.rs'],
  ] as const) {
    const matched = filterFileCards(sigOnlyOverview.files || [], {
      scope: 'git',
      filterQuery: query,
      hideNoise: false,
    });
    assert.ok(matched.some((f) => f.path === expectedPath), `Filtering by "${query}" must include ${expectedPath}`);
  }
  console.log('   ✓ Signature-line & deletion-boundary annotation passed');

  console.log('5. Testing Shiki dual-theme highlighting & multi-line comment isolation...');
  const hlIsolated = await highlightHunks(
    [
      {
        header: '@@ -1,2 +1,2 @@',
        oldStart: 1,
        newStart: 1,
        lines: [
          { type: 'del', oldLine: 1, newLine: null, anchorNewLine: 1, text: '/* unclosed old comment' },
          { type: 'add', oldLine: null, newLine: 1, text: 'export const count: number = 42;' },
        ],
      },
    ],
    'src/isolated.ts',
  );
  const addHtml = hlIsolated[0].lines[1].html || '';
  assert.ok(addHtml.includes('--sl:#CF222E') || addHtml.includes('--sd:#FF7B72'));
  console.log('   ✓ Shiki isolation passed');
}
