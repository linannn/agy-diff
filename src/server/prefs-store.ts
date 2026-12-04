import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  AgentEditsState,
  CustomIdeConfig,
  JetBrainsProjectArg,
  JumpMode,
  Prefs,
  PrefsPatch,
  UiLangPref,
} from '../shared/types.ts';
import { atomicWriteJson, resolveFallbackDataDir } from './runtime-utils.ts';

export { resolveFallbackDataDir };

const ALLOWED_MODES = new Set<string>(['cli', 'url']);
const ALLOWED_JB_ARGS = new Set<string>(['auto', 'always', 'never']);
const ALLOWED_UI_LANGS = new Set<string>(['auto', 'zh', 'en']);
export const ALLOWED_MAX_STORAGE_MB = new Set<number>([16, 32, 64, 128, 256]);
export const ALLOWED_CLI_IDS = new Set<string>([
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
const ALLOWED_IDE_IDS = new Set<string>([...ALLOWED_CLI_IDS, 'custom']);
const FORBIDDEN_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);
const MAX_WORKSPACE_PREFS = 64;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

export function resolveDataDir(): string {
  if (process.env.PLUGIN_DATA) return process.env.PLUGIN_DATA;
  if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  }
  return resolveFallbackDataDir();
}

export function getAllDataDirs(): string[] {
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

const DEFAULT_PREFS: Prefs = {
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

function prefsFilePath(): string {
  return join(resolveDataDir(), 'prefs.json');
}

interface SanitizeStringMapOptions {
  allowedKeys?: Set<string> | null;
  allowedValues?: Set<string> | null;
  maxEntries?: number;
  maxValLen?: number;
}

function sanitizeStringMap(
  obj: unknown,
  { allowedKeys = null, allowedValues = null, maxEntries = MAX_WORKSPACE_PREFS, maxValLen = 512 }: SanitizeStringMapOptions = {},
): Record<string, string> {
  const valid: [string, string][] = [];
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

function sanitizeCustomIde(raw: unknown, base: CustomIdeConfig): CustomIdeConfig {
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

function isJumpMode(v: unknown): v is JumpMode {
  return typeof v === 'string' && ALLOWED_MODES.has(v);
}

function isJbArg(v: unknown): v is JetBrainsProjectArg {
  return typeof v === 'string' && ALLOWED_JB_ARGS.has(v);
}

function isUiLangPref(v: unknown): v is UiLangPref {
  return typeof v === 'string' && ALLOWED_UI_LANGS.has(v);
}

const prefsFileCache = new Map<string, { sig: string; value: Prefs }>();
const agentEditsFileCache = new Map<string, { sig: string; value: AgentEditsState }>();

function fileStatSig(filePath: string): string | null {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return null;
  }
}

export function loadPrefs(): Prefs {
  const file = prefsFilePath();
  try {
    const sig = fileStatSig(file);
    if (sig) {
      const hit = prefsFileCache.get(file);
      if (hit && hit.sig === sig) {
        return structuredClone(hit.value);
      }
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf-8'));
      if (isPlainObject(parsed)) {
        const result: Prefs = {
          defaultMode: isJumpMode(parsed.defaultMode) ? parsed.defaultMode : DEFAULT_PREFS.defaultMode,
          jetbrainsProjectArg: isJbArg(parsed.jetbrainsProjectArg)
            ? parsed.jetbrainsProjectArg
            : DEFAULT_PREFS.jetbrainsProjectArg,
          uiLang: isUiLangPref(parsed.uiLang) ? parsed.uiLang : DEFAULT_PREFS.uiLang,
          autoRefresh: typeof parsed.autoRefresh === 'boolean' ? parsed.autoRefresh : DEFAULT_PREFS.autoRefresh,
          maxStorageMb: ALLOWED_MAX_STORAGE_MB.has(Number(parsed.maxStorageMb))
            ? Number(parsed.maxStorageMb)
            : DEFAULT_PREFS.maxStorageMb,
          workspaceIde: sanitizeStringMap(parsed.workspaceIde, { allowedValues: ALLOWED_IDE_IDS }),
          customCliPaths: sanitizeStringMap(parsed.customCliPaths, { allowedKeys: ALLOWED_CLI_IDS }),
          customIde: sanitizeCustomIde(parsed.customIde, DEFAULT_PREFS.customIde),
        };
        if (prefsFileCache.size > 16) prefsFileCache.clear();
        prefsFileCache.set(file, { sig, value: result });
        return structuredClone(result);
      }
    } else {
      prefsFileCache.delete(file);
    }
  } catch {
    // fallback to defaults
  }
  return structuredClone(DEFAULT_PREFS);
}

export function savePrefs(patch: PrefsPatch | Record<string, unknown>): Prefs {
  const current = loadPrefs();
  if (!isPlainObject(patch)) return current;

  // LRU-ordered workspace IDE map: re-selecting an existing workspace moves it to the newest end
  const patchWs = sanitizeStringMap(patch.workspaceIde, { allowedValues: ALLOWED_IDE_IDS });
  const rawMergedWs: Record<string, string> = { ...current.workspaceIde };
  for (const [k, v] of Object.entries(patchWs)) {
    delete rawMergedWs[k];
    rawMergedWs[k] = v;
  }
  const mergedWorkspaceIde = sanitizeStringMap(rawMergedWs, {
    allowedValues: ALLOWED_IDE_IDS,
    maxEntries: MAX_WORKSPACE_PREFS,
  });

  const rawCli: Record<string, string> = {
    ...current.customCliPaths,
    ...sanitizeStringMap(patch.customCliPaths, { allowedKeys: ALLOWED_CLI_IDS }),
  };
  const mergedCustomCli = Object.fromEntries(
    Object.entries(rawCli).filter(([, v]) => String(v || '').trim().length > 0),
  );

  const next: Prefs = {
    defaultMode: isJumpMode(patch.defaultMode) ? patch.defaultMode : current.defaultMode,
    jetbrainsProjectArg: isJbArg(patch.jetbrainsProjectArg)
      ? patch.jetbrainsProjectArg
      : current.jetbrainsProjectArg,
    uiLang: isUiLangPref(patch.uiLang) ? patch.uiLang : current.uiLang,
    autoRefresh: typeof patch.autoRefresh === 'boolean' ? patch.autoRefresh : current.autoRefresh,
    maxStorageMb: ALLOWED_MAX_STORAGE_MB.has(Number(patch.maxStorageMb))
      ? Number(patch.maxStorageMb)
      : current.maxStorageMb,
    workspaceIde: mergedWorkspaceIde,
    customCliPaths: mergedCustomCli,
    customIde: sanitizeCustomIde(patch.customIde, current.customIde),
  };

  const file = prefsFilePath();
  atomicWriteJson(file, next);
  const nextSig = fileStatSig(file);
  if (nextSig) {
    if (prefsFileCache.size > 16) prefsFileCache.clear();
    prefsFileCache.set(file, { sig: nextSig, value: structuredClone(next) });
  } else {
    prefsFileCache.delete(file);
  }
  return next;
}

export function rememberWorkspaceIde(workspace: string, ideId: string): Prefs {
  if (!workspace || typeof workspace !== 'string' || !ideId || !ALLOWED_IDE_IDS.has(ideId)) {
    return loadPrefs();
  }
  return savePrefs({ workspaceIde: { [workspace]: ideId } });
}

export function loadAgentEditsState(): AgentEditsState | null {
  const candidates = getAllDataDirs().map((dir) => join(dir, 'agent-edits.json'));

  let newest: AgentEditsState | null = null;
  let newestTs = -1;
  for (const p of new Set(candidates)) {
    try {
      const sig = fileStatSig(p);
      if (!sig) {
        agentEditsFileCache.delete(p);
        continue;
      }
      let parsedObj: AgentEditsState | null = null;
      const hit = agentEditsFileCache.get(p);
      if (hit && hit.sig === sig) {
        parsedObj = hit.value;
      } else {
        if (!existsSync(p)) continue;
        const parsed: unknown = JSON.parse(readFileSync(p, 'utf-8'));
        if (!isPlainObject(parsed)) continue;
        parsedObj = parsed as AgentEditsState;
        if (agentEditsFileCache.size > 16) agentEditsFileCache.clear();
        agentEditsFileCache.set(p, { sig, value: parsedObj });
      }
      const ts = Number(parsedObj.updatedAt) || 0;
      if (!newest || ts > newestTs) {
        newest = parsedObj;
        newestTs = ts;
      }
    } catch {
      // ignore corrupted/partial file
    }
  }
  return newest ? structuredClone(newest) : null;
}
