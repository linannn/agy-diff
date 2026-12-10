import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(__dirname);
const SIDECAR_OUT = join(ROOT, 'sidecars', 'diff_panel');
const PLUGIN_DIR = join(homedir(), '.gemini', 'config', 'plugins', 'agy-diff');
const PKG_VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')).version || '1.5.0';

const WASM_GRAMMARS = [
  'tree-sitter-java.wasm',
  'tree-sitter-kotlin.wasm',
  'tree-sitter-typescript.wasm',
  'tree-sitter-tsx.wasm',
  'tree-sitter-javascript.wasm',
  'tree-sitter-go.wasm',
  'tree-sitter-python.wasm',
  'tree-sitter-rust.wasm',
];

async function buildBundle() {
  mkdirSync(join(SIDECAR_OUT, 'wasm'), { recursive: true });

  // 1. Bundle frontend into classic minified IIFE (required for Antigravity sidecar iframe CSP/CORS)
  await esbuild.build({
    entryPoints: [join(ROOT, 'src', 'web', 'app.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    define: {
      __AGY_DIFF_VERSION__: JSON.stringify(PKG_VERSION),
    },
    outfile: join(SIDECAR_OUT, 'app.js'),
  });

  // 2. Bundle backend into single minified ESM file (keep sidecar_sdk & node:sqlite external)
  await esbuild.build({
    entryPoints: [join(ROOT, 'src', 'server', 'main.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    minify: true,
    external: ['sidecar_sdk', 'node:sqlite'],
    outfile: join(SIDECAR_OUT, 'main.mjs'),
    banner: {
      js: `import { createRequire as __createRequire } from 'node:module'; import { fileURLToPath as __fileURLToPath } from 'node:url'; import { dirname as __pathDirname } from 'node:path'; const require = __createRequire(import.meta.url); const __filename = __fileURLToPath(import.meta.url); const __dirname = __pathDirname(__filename);`,
    },
  });

  // 2b. Bundle hook script from TS source into standalone Node ESM artifact
  await esbuild.build({
    entryPoints: [join(ROOT, 'src', 'hooks', 'track-agent-edits.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    minify: true,
    outfile: join(ROOT, 'hooks', 'track-agent-edits.mjs'),
  });

  // 3. Copy static HTML, CSS, sidecar.json, package.json into root sidecars/diff_panel/
  cpSync(join(ROOT, 'src', 'web', 'index.html'), join(SIDECAR_OUT, 'index.html'));
  cpSync(join(ROOT, 'src', 'web', 'styles.css'), join(SIDECAR_OUT, 'styles.css'));
  cpSync(join(ROOT, 'src', 'sidecar', 'sidecar.json'), join(SIDECAR_OUT, 'sidecar.json'));
  writeFileSync(
    join(SIDECAR_OUT, 'package.json'),
    JSON.stringify({ name: 'diff_panel', version: PKG_VERSION, type: 'module' }, null, 2) + '\n',
    'utf-8',
  );

  // 4. Copy Tree-sitter core WASM + language grammars (fail loudly if any is missing)
  const coreWasm = join(ROOT, 'node_modules', 'web-tree-sitter', 'tree-sitter.wasm');
  if (!existsSync(coreWasm)) {
    throw new Error(`Missing core Tree-sitter WASM: ${coreWasm}`);
  }
  const copyWasm = (src, dest) => {
    cpSync(src, dest);
    if (process.platform !== 'win32') chmodSync(dest, 0o644);
  };
  copyWasm(coreWasm, join(SIDECAR_OUT, 'wasm', 'tree-sitter.wasm'));
  let copiedCount = 0;
  for (const name of WASM_GRAMMARS) {
    const src = join(ROOT, 'node_modules', 'tree-sitter-wasms', 'out', name);
    if (!existsSync(src)) {
      throw new Error(`Missing Tree-sitter grammar WASM: ${src}`);
    }
    copyWasm(src, join(SIDECAR_OUT, 'wasm', name));
    copiedCount++;
  }

  // 5. Keep root plugin.json version synced with package.json (preserving author/repository/homepage edits)
  const rootManifestPath = join(ROOT, 'plugin.json');
  if (existsSync(rootManifestPath)) {
    const manifest = JSON.parse(readFileSync(rootManifestPath, 'utf-8'));
    if (manifest.version !== PKG_VERSION) {
      manifest.version = PKG_VERSION;
      writeFileSync(rootManifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
    }
  }

  // Ensure hook executable permission on POSIX
  const hookPath = join(ROOT, 'hooks', 'track-agent-edits.mjs');
  if (existsSync(hookPath) && process.platform !== 'win32') {
    chmodSync(hookPath, 0o755);
  }

  console.log(`[build] built sidecars/diff_panel v${PKG_VERSION} with ${copiedCount} Tree-sitter WASM grammars`);
}

function copyPluginBundle(destDir, { cleanStaleScreenshots = false } = {}) {
  mkdirSync(join(destDir, 'assets'), { recursive: true });
  mkdirSync(join(destDir, 'hooks'), { recursive: true });
  mkdirSync(join(destDir, 'sidecars', 'diff_panel'), { recursive: true });

  cpSync(join(ROOT, 'plugin.json'), join(destDir, 'plugin.json'));
  cpSync(join(ROOT, 'hooks.json'), join(destDir, 'hooks.json'));
  for (const doc of ['README.md', 'README.zh-CN.md', 'LICENSE']) {
    const src = join(ROOT, doc);
    if (existsSync(src)) {
      cpSync(src, join(destDir, doc));
    }
  }
  cpSync(join(ROOT, 'assets', 'logo.svg'), join(destDir, 'assets', 'logo.svg'));
  if (existsSync(join(ROOT, 'assets', 'screenshots'))) {
    const destShots = join(destDir, 'assets', 'screenshots');
    mkdirSync(destShots, { recursive: true });
    if (cleanStaleScreenshots) {
      const srcShots = new Set(readdirSync(join(ROOT, 'assets', 'screenshots')));
      for (const existing of readdirSync(destShots)) {
        if (!srcShots.has(existing)) {
          rmSync(join(destShots, existing), { force: true });
        }
      }
    }
    cpSync(join(ROOT, 'assets', 'screenshots'), destShots, {
      recursive: true,
      force: true,
    });
  }
  cpSync(join(ROOT, 'hooks', 'track-agent-edits.mjs'), join(destDir, 'hooks', 'track-agent-edits.mjs'));

  // Copy built sidecar in-place into sidecars/diff_panel/ (NEVER rmSync the live dir,
  // or an already-running sidecar process keeps an unlinked cwd inode!)
  cpSync(SIDECAR_OUT, join(destDir, 'sidecars', 'diff_panel'), {
    recursive: true,
    force: true,
  });
}

function assertSafeInstallTarget(destDir) {
  let lst = null;
  try {
    lst = lstatSync(destDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (lst.isSymbolicLink()) {
    let target = '';
    try {
      target = readlinkSync(destDir);
    } catch {
      target = '(unknown)';
    }
    throw new Error(
      `[install] Refusing to overwrite symlinked plugin directory: ${destDir} -> ${target}. `
      + 'Remove the symlink first if you want to install a standalone copy.',
    );
  }
}

function installPlugin() {
  assertSafeInstallTarget(PLUGIN_DIR);
  copyPluginBundle(PLUGIN_DIR, { cleanStaleScreenshots: true });
  console.log(`[install] installed plugin v${PKG_VERSION} to ${PLUGIN_DIR}`);
}

function validatePlugin() {
  const stageDir = mkdtempSync(join(tmpdir(), 'agy-diff-validate-'));
  let exitCode = 0;
  try {
    copyPluginBundle(stageDir);
    const res = process.platform === 'win32'
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'agy', 'plugin', 'validate', '--strict', '.'], { cwd: stageDir, stdio: 'inherit' })
      : spawnSync('agy', ['plugin', 'validate', '--strict', '.'], { cwd: stageDir, stdio: 'inherit' });
    if (res.error) throw res.error;
    exitCode = res.status ?? 1;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
  if (exitCode !== 0) process.exit(exitCode);
}

if (process.argv.includes('--validate')) {
  validatePlugin();
} else {
  const shouldInstall = process.argv.includes('--install');
  if (shouldInstall) {
    assertSafeInstallTarget(PLUGIN_DIR);
  }
  await buildBundle();
  if (shouldInstall) {
    installPlugin();
  }
}
