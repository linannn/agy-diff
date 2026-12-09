import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = dirname(dirname(TESTS_DIR));

export interface TestContext {
  REPO_ROOT: string;
  tempRoot: string;
  tempDataDir: string;
  tempAppData: string;
  initGitRepo: (dir: string) => void;
  cleanup: () => void;
}

export function createTestEnv(): TestContext {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-diff-suite-'));
  const tempDataDir = join(tempRoot, 'plugin-data');
  const tempAppData = join(tempRoot, 'app-data');
  mkdirSync(tempDataDir, { recursive: true });
  mkdirSync(tempAppData, { recursive: true });
  process.env.PLUGIN_DATA = tempDataDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = tempAppData;
  process.env.AGY_DIFF_ISOLATED_DATA = '1';
  delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

  return {
    REPO_ROOT,
    tempRoot,
    tempDataDir,
    tempAppData,
    initGitRepo,
    cleanup() {
      rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

export function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir });
}
