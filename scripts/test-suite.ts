import { createTestEnv, type TestContext } from './tests/harness.ts';

interface TestSuiteEntry {
  name: string;
  path: string;
}

interface TestSuiteModule {
  run: (ctx: TestContext) => Promise<void>;
}

const SUITES: TestSuiteEntry[] = [
  { name: 'core-ast-diff', path: './tests/core-ast-diff.test.ts' },
  { name: 'transcript-ide-hooks', path: './tests/transcript-ide-hooks.test.ts' },
  { name: 'rewind', path: './tests/rewind.test.ts' },
  { name: 'agy-fast-compat', path: './tests/agy-fast-compat.test.ts' },
  { name: 'worktree-storage-ide', path: './tests/worktree-storage-ide.test.ts' },
  { name: 'web-and-routes', path: './tests/web-and-routes.test.ts' },
];

const filter = (process.argv[2] || '').trim().toLowerCase();
const selected = filter
  ? SUITES.filter((s) => s.name.toLowerCase().includes(filter))
  : SUITES;

if (selected.length === 0) {
  console.error(`Unknown test suite filter "${filter}". Available: ${SUITES.map((s) => s.name).join(', ')}`);
  process.exit(1);
}

const env = createTestEnv();
try {
  for (const suite of selected) {
    const mod = (await import(suite.path)) as TestSuiteModule;
    await mod.run(env);
  }
  if (filter) {
    console.log(`\nFILTERED SUITES PASSED (${selected.length}/${SUITES.length}): ${selected.map((s) => s.name).join(', ')}`);
  } else {
    console.log(`\nALL REGRESSION TESTS PASSED (${selected.length}/${SUITES.length} suites)!`);
  }
} finally {
  env.cleanup();
}
