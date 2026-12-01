import { createTestEnv } from './tests/harness.mjs';

const SUITES = [
  { name: 'core-ast-diff', path: './tests/core-ast-diff.test.mjs' },
  { name: 'transcript-ide-hooks', path: './tests/transcript-ide-hooks.test.mjs' },
  { name: 'rewind-impact', path: './tests/rewind-impact.test.mjs' },
  { name: 'agy-fast-compat', path: './tests/agy-fast-compat.test.mjs' },
  { name: 'worktree-storage-ide', path: './tests/worktree-storage-ide.test.mjs' },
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
    const mod = await import(suite.path);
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
