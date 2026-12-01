import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifySymbolHitsInFile } from '../../src/server/ast-parser.mjs';
import { analyzeSymbolImpact, invalidateImpactCache } from '../../src/server/impact-analyzer.mjs';
import { loadAgentEditsState } from '../../src/server/prefs-store.mjs';
import { getRewindInfo, loadRewindIndex, rewindChanges, undoRewind } from '../../src/server/rewind-engine.mjs';

export async function run(ctx) {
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
}
