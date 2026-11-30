import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const ALLOWED_MODES = new Set(['cli', 'url']);
const ALLOWED_JB_ARGS = new Set(['auto', 'always', 'never']);
const ALLOWED_UI_LANGS = new Set(['auto', 'zh', 'en']);
export const ALLOWED_MAX_STORAGE_MB = new Set([16, 32, 64, 128, 256]);
export const ALLOWED_CLI_IDS = new Set([
  'vscode',
  'cursor',
  'windsurf',
  'zed',
  'idea',
  'webstorm',
  'pycharm',
  'goland',
  'clion',
  'rustrover',
  'rider',
  'sublime',
]);
const ALLOWED_IDE_IDS = new Set([...ALLOWED_CLI_IDS, 'custom']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_WORKSPACE_PREFS = 64;

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

export function resolveFallbackDataDir() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(base, 'agy-diff');
  }
  const cacheHome = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(cacheHome, 'agy-diff');
}

export function resolveDataDir() {
  if (process.env.PLUGIN_DATA) return process.env.PLUGIN_DATA;
  if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  }
  return resolveFallbackDataDir();
}

export function getAllDataDirs() {
  if (process.env.PLUGIN_DATA && !process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return [process.env.PLUGIN_DATA];
  }
  if (process.env.AGY_DIFF_ISOLATED_DATA === '1') {
    return [resolveDataDir()];
  }
  const dirs = [
    resolveDataDir(),
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
      ? join(
          dirname(dirname(dirname(dirname(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR)))),
          'plugin_data',
          'agy-diff',
        )
      : '',
    resolveFallbackDataDir(),
  ].filter(Boolean);
  return [...new Set(dirs)];
}

const DEFAULT_PREFS = {
  workspaceIde: {}, // { [repoRoot]: 'vscode' | 'cursor' | 'idea' | ... }
  defaultMode: 'cli', // 'cli' | 'url'
  jetbrainsProjectArg: 'auto', // 'auto' | 'always' | 'never'
  uiLang: 'auto', // 'auto' | 'zh' | 'en'
  autoRefresh: true,
  maxStorageMb: 64, // 32 | 64 | 128 (rolling storage cap)
  customCliPaths: {}, // { [ideId]: '/custom/path/to/bin' }
  customIde: {
    enabled: false,
    name: '自定义 IDE',
    jumpCmd: '',
    diffCmd: '',
  },
};

function prefsFilePath() {
  return join(resolveDataDir(), 'prefs.json');
}

function sanitizeStringMap(obj, { allowedKeys = null, allowedValues = null, maxEntries = MAX_WORKSPACE_PREFS, maxValLen = 512 } = {}) {
  const valid = [];
  if (!isPlainObject(obj)) return {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof k !== 'string' || !k || FORBIDDEN_KEYS.has(k) || k.includes('\0') || k.length > 512) continue;
    if (allowedKeys && !allowedKeys.has(k)) continue;
    if (typeof v !== 'string' || v.includes('\0')) continue;
    if (allowedValues && !allowedValues.has(v)) continue;
    valid.push([k, v.slice(0, maxValLen)]);
  }
  const sliced = valid.length > maxEntries ? valid.slice(-maxEntries) : valid;
  return Object.fromEntries(sliced);
}

function sanitizeCustomIde(raw, base) {
  if (!isPlainObject(raw)) return { ...base };
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled,
    name: typeof raw.name === 'string' && !raw.name.includes('\0')
      ? (raw.name.trim().slice(0, 64) || '自定义 IDE')
      : base.name,
    jumpCmd: typeof raw.jumpCmd === 'string' && !raw.jumpCmd.includes('\0')
      ? raw.jumpCmd.trim().slice(0, 512)
      : base.jumpCmd,
    diffCmd: typeof raw.diffCmd === 'string' && !raw.diffCmd.includes('\0')
      ? raw.diffCmd.trim().slice(0, 512)
      : base.diffCmd,
  };
}

export function loadPrefs() {
  const file = prefsFilePath();
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf-8'));
      if (isPlainObject(parsed)) {
        return {
          defaultMode: ALLOWED_MODES.has(parsed.defaultMode) ? parsed.defaultMode : DEFAULT_PREFS.defaultMode,
          jetbrainsProjectArg: ALLOWED_JB_ARGS.has(parsed.jetbrainsProjectArg)
            ? parsed.jetbrainsProjectArg
            : DEFAULT_PREFS.jetbrainsProjectArg,
          uiLang: ALLOWED_UI_LANGS.has(parsed.uiLang) ? parsed.uiLang : DEFAULT_PREFS.uiLang,
          autoRefresh: typeof parsed.autoRefresh === 'boolean' ? parsed.autoRefresh : DEFAULT_PREFS.autoRefresh,
          maxStorageMb: ALLOWED_MAX_STORAGE_MB.has(Number(parsed.maxStorageMb))
            ? Number(parsed.maxStorageMb)
            : DEFAULT_PREFS.maxStorageMb,
          workspaceIde: sanitizeStringMap(parsed.workspaceIde, { allowedValues: ALLOWED_IDE_IDS }),
          customCliPaths: sanitizeStringMap(parsed.customCliPaths, { allowedKeys: ALLOWED_CLI_IDS }),
          customIde: sanitizeCustomIde(parsed.customIde, DEFAULT_PREFS.customIde),
        };
      }
    }
  } catch {
    // fallback to defaults
  }
  return structuredClone(DEFAULT_PREFS);
}

export function savePrefs(patch) {
  const current = loadPrefs();
  if (!isPlainObject(patch)) return current;

  // LRU-ordered workspace IDE map: re-selecting an existing workspace moves it to the newest end
  const patchWs = sanitizeStringMap(patch.workspaceIde, { allowedValues: ALLOWED_IDE_IDS });
  const rawMergedWs = { ...current.workspaceIde };
  for (const [k, v] of Object.entries(patchWs)) {
    delete rawMergedWs[k];
    rawMergedWs[k] = v;
  }
  const mergedWorkspaceIde = sanitizeStringMap(rawMergedWs, {
    allowedValues: ALLOWED_IDE_IDS,
    maxEntries: MAX_WORKSPACE_PREFS,
  });

  const rawCli = {
    ...current.customCliPaths,
    ...sanitizeStringMap(patch.customCliPaths, { allowedKeys: ALLOWED_CLI_IDS }),
  };
  const mergedCustomCli = Object.fromEntries(
    Object.entries(rawCli).filter(([, v]) => String(v || '').trim().length > 0),
  );

  const next = {
    defaultMode: ALLOWED_MODES.has(patch.defaultMode) ? patch.defaultMode : current.defaultMode,
    jetbrainsProjectArg: ALLOWED_JB_ARGS.has(patch.jetbrainsProjectArg)
      ? patch.jetbrainsProjectArg
      : current.jetbrainsProjectArg,
    uiLang: ALLOWED_UI_LANGS.has(patch.uiLang) ? patch.uiLang : current.uiLang,
    autoRefresh: typeof patch.autoRefresh === 'boolean' ? patch.autoRefresh : current.autoRefresh,
    maxStorageMb: ALLOWED_MAX_STORAGE_MB.has(Number(patch.maxStorageMb))
      ? Number(patch.maxStorageMb)
      : current.maxStorageMb,
    workspaceIde: mergedWorkspaceIde,
    customCliPaths: mergedCustomCli,
    customIde: sanitizeCustomIde(patch.customIde, current.customIde),
  };

  const file = prefsFilePath();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
  return next;
}

export function rememberWorkspaceIde(workspace, ideId) {
  if (!workspace || typeof workspace !== 'string' || !ideId || !ALLOWED_IDE_IDS.has(ideId)) {
    return loadPrefs();
  }
  return savePrefs({ workspaceIde: { [workspace]: ideId } });
}

export function loadAgentEditsState() {
  const candidates = [
    join(resolveDataDir(), 'agent-edits.json'),
    // ANTIGRAVITY_EXECUTABLE_DATA_DIR = <appData>/sidecar_data/<plugin>/<sidecar>/data (4 levels up to <appData>)
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
      ? join(dirname(dirname(dirname(dirname(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR)))), 'plugin_data', 'agy-diff', 'agent-edits.json')
      : '',
    join(resolveFallbackDataDir(), 'agent-edits.json'),
  ].filter(Boolean);

  let newest = null;
  let newestTs = -1;
  for (const p of new Set(candidates)) {
    try {
      if (!existsSync(p)) continue;
      const parsed = JSON.parse(readFileSync(p, 'utf-8'));
      if (!isPlainObject(parsed)) continue;
      const ts = Number(parsed.updatedAt) || 0;
      if (!newest || ts > newestTs) {
        newest = parsed;
        newestTs = ts;
      }
    } catch {
      // ignore corrupted/partial file
    }
  }
  return newest;
}
