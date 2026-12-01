import { execFile, spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { canonicalizePath, isStrictSubpath, resolvePathInsideRoot } from './path-safety.mjs';
import { loadPrefs, resolveDataDir } from './prefs-store.mjs';
import { resolveAllScopedFilesBeforeAfter, resolveScopedFileBeforeAfter } from './rewind-engine.mjs';
import { isLinkedWorktreeRoot } from './worktree-discovery.mjs';

const execFileAsync = promisify(execFile);
const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';

const CLI_CACHE_TTL_MS = 60_000;
const PS_CACHE_TTL_MS = 4_000;
const OPEN_WS_CACHE_TTL_MS = 4_000;
const WIN_EXEC_EXTS = ['.exe', '.cmd', '.bat', '.com'];
const WIN_EXEC_RE = /\.(?:exe|cmd|bat|com)$/i;

let cliDiscoveryCache = null; // { ts, customSig, entries: Map<id, { cliPath, appPath, customInvalid }> }
let psCache = null; // { ts, lines: string[] }
let openWsCache = null; // { ts, runningSig, map: Map<ideId, string[]> }

export function invalidateIdeCache() {
  cliDiscoveryCache = null;
  psCache = null;
  openWsCache = null;
}

export function isExecutable(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (IS_WIN) return WIN_EXEC_RE.test(filePath);
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a command in process.env.PATH directly in Node (ZERO `which`/`where` subprocesses!).
 * On Windows, ranks .exe > .cmd > .bat > .com and ignores extensionless POSIX shims.
 */
function findInPath(cmd) {
  if (!cmd) return null;
  const pathEnv = process.env.PATH || process.env.Path || '';
  if (!pathEnv) return null;
  const dirs = pathEnv.split(delimiter).filter(Boolean);

  if (IS_WIN) {
    let fallbackWrapper = null;
    for (const dir of dirs) {
      for (const ext of WIN_EXEC_EXTS) {
        const candidate = join(dir, `${cmd}${ext}`);
        if (isExecutable(candidate)) {
          if (ext === '.exe') return candidate;
          if (!fallbackWrapper) fallbackWrapper = candidate;
        }
      }
    }
    return fallbackWrapper;
  }

  for (const dir of dirs) {
    const candidate = join(dir, cmd);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * Extracts executable paths/names from running processes (NOT command arguments!),
 * preventing false positives such as `git -C /Users/dev/code status`.
 */
function extractProcessExecutables(rawStdout) {
  const lines = String(rawStdout || '').split(/\r?\n/);
  const execs = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (IS_WIN) {
      // tasklist /FO CSV /NH -> "Code.exe","1234","Console","1","100,000 K"
      const m = /^"([^"]+)"/.exec(line);
      if (m) execs.push(m[1]);
      continue;
    }
    // macOS .app bundles often have spaces in path: `/Applications/Visual Studio Code.app/Contents/MacOS/Electron --flag`
    const appIdx = line.indexOf('.app/Contents/');
    if (appIdx >= 0) {
      const afterMacOs = line.indexOf(' ', appIdx + 14);
      execs.push(afterMacOs > 0 ? line.slice(0, afterMacOs) : line);
      continue;
    }
    const sp = line.search(/\s/);
    execs.push(sp > 0 ? line.slice(0, sp) : line);
  }
  return execs;
}

async function getRunningExecutables() {
  const now = Date.now();
  if (psCache && (now - psCache.ts) < PS_CACHE_TTL_MS) {
    return psCache.lines;
  }
  try {
    const { stdout } = IS_WIN
      ? await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], { timeout: 2500, maxBuffer: 8 * 1024 * 1024 })
      : await execFileAsync('ps', ['-axo', 'command'], { timeout: 2000, maxBuffer: 8 * 1024 * 1024 });
    const lines = extractProcessExecutables(stdout);
    psCache = { ts: now, lines };
    return lines;
  } catch {
    // Cache empty result briefly to avoid hammering on transient error
    psCache = { ts: now, lines: [] };
    return [];
  }
}

const HOME = homedir();
const LOCAL_APP_DATA = process.env.LOCALAPPDATA || join(HOME, 'AppData', 'Local');
const PROGRAM_FILES = process.env.ProgramFiles || 'C:\\Program Files';
const MAC_TOOLBOX = join(HOME, 'Library/Application Support/JetBrains/Toolbox/scripts');
const LINUX_TOOLBOX = join(HOME, '.local/share/JetBrains/Toolbox/scripts');
const WIN_TOOLBOX = join(LOCAL_APP_DATA, 'JetBrains', 'Toolbox', 'scripts');

function scanWindowsJetBrainsExes(exeName) {
  if (!IS_WIN) return [];
  const found = [];
  for (const base of [join(PROGRAM_FILES, 'JetBrains'), join(LOCAL_APP_DATA, 'Programs')]) {
    try {
      if (!existsSync(base)) continue;
      for (const entry of readdirSync(base)) {
        const candidate = join(base, entry, 'bin', exeName);
        if (existsSync(candidate)) found.push(candidate);
      }
    } catch {
      // ignore
    }
  }
  return found;
}

function jetbrainsPaths(cliName, macAppNames, linuxSnapNames = [cliName]) {
  return {
    macCliPaths: [
      join(MAC_TOOLBOX, cliName),
      `/usr/local/bin/${cliName}`,
      `/opt/homebrew/bin/${cliName}`,
      ...macAppNames.flatMap((app) => [
        `/Applications/${app}.app/Contents/MacOS/${cliName}`,
        join(HOME, `Applications/${app}.app/Contents/MacOS/${cliName}`),
      ]),
    ],
    macAppPaths: macAppNames.flatMap((app) => [
      `/Applications/${app}.app`,
      join(HOME, `Applications/${app}.app`),
    ]),
    linuxCliPaths: [
      join(LINUX_TOOLBOX, cliName),
      join(HOME, '.local/bin', cliName),
      `/usr/local/bin/${cliName}`,
      `/usr/bin/${cliName}`,
      ...linuxSnapNames.map((s) => `/snap/bin/${s}`),
    ],
    winExeName: `${cliName}64.exe`,
    winCliPaths: [
      join(WIN_TOOLBOX, `${cliName}.cmd`),
      join(WIN_TOOLBOX, `${cliName}.bat`),
    ],
  };
}

export const IDE_SPECS = [
  {
    id: 'vscode',
    name: 'VS Code',
    shortName: 'VS Code',
    family: 'vscode',
    cliName: 'code',
    urlScheme: 'vscode',
    fallbackShow: true,
    macCliPaths: [
      '/usr/local/bin/code',
      '/opt/homebrew/bin/code',
      '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
      join(HOME, 'Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'),
    ],
    macAppPaths: [
      '/Applications/Visual Studio Code.app',
      join(HOME, 'Applications/Visual Studio Code.app'),
    ],
    linuxCliPaths: ['/usr/bin/code', '/usr/local/bin/code', '/snap/bin/code', join(HOME, '.local/bin/code')],
    winCliPaths: [
      join(LOCAL_APP_DATA, 'Programs', 'Microsoft VS Code', 'Code.exe'),
      join(PROGRAM_FILES, 'Microsoft VS Code', 'Code.exe'),
      join(LOCAL_APP_DATA, 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
    ],
    runningPattern: /(?:Visual Studio Code\.app\/Contents\/MacOS\/Electron|(?:^|\/)code$|^Code\.exe$)/i,
  },
  {
    id: 'cursor',
    name: 'Cursor',
    shortName: 'Cursor',
    family: 'vscode',
    cliName: 'cursor',
    urlScheme: 'cursor',
    macCliPaths: [
      '/usr/local/bin/cursor',
      '/opt/homebrew/bin/cursor',
      '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
      join(HOME, 'Applications/Cursor.app/Contents/Resources/app/bin/cursor'),
    ],
    macAppPaths: ['/Applications/Cursor.app', join(HOME, 'Applications/Cursor.app')],
    linuxCliPaths: ['/usr/bin/cursor', '/usr/local/bin/cursor', join(HOME, '.local/bin/cursor')],
    winCliPaths: [
      join(LOCAL_APP_DATA, 'Programs', 'cursor', 'Cursor.exe'),
      join(LOCAL_APP_DATA, 'Programs', 'cursor', 'resources', 'app', 'bin', 'cursor.cmd'),
    ],
    runningPattern: /(?:Cursor\.app\/Contents\/MacOS\/Cursor|(?:^|\/)cursor$|^Cursor\.exe$)/i,
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    shortName: 'Windsurf',
    family: 'vscode',
    cliName: 'windsurf',
    urlScheme: 'windsurf',
    macCliPaths: [
      '/usr/local/bin/windsurf',
      '/opt/homebrew/bin/windsurf',
      '/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf',
      join(HOME, 'Applications/Windsurf.app/Contents/Resources/app/bin/windsurf'),
    ],
    macAppPaths: ['/Applications/Windsurf.app', join(HOME, 'Applications/Windsurf.app')],
    linuxCliPaths: ['/usr/bin/windsurf', '/usr/local/bin/windsurf', join(HOME, '.local/bin/windsurf')],
    winCliPaths: [
      join(LOCAL_APP_DATA, 'Programs', 'Windsurf', 'Windsurf.exe'),
      join(LOCAL_APP_DATA, 'Programs', 'Windsurf', 'bin', 'windsurf.cmd'),
    ],
    runningPattern: /(?:Windsurf\.app\/Contents\/MacOS\/(?:Electron|Windsurf)|(?:^|\/)windsurf$|^Windsurf\.exe$)/i,
  },
  {
    id: 'zed',
    name: 'Zed',
    shortName: 'Zed',
    family: 'zed',
    cliName: 'zed',
    urlScheme: 'zed',
    fallbackShow: true,
    macCliPaths: [
      '/usr/local/bin/zed',
      '/opt/homebrew/bin/zed',
      '/Applications/Zed.app/Contents/MacOS/cli',
      join(HOME, 'Applications/Zed.app/Contents/MacOS/cli'),
    ],
    macAppPaths: ['/Applications/Zed.app', join(HOME, 'Applications/Zed.app')],
    linuxCliPaths: [join(HOME, '.local/bin/zed'), '/usr/local/bin/zed', '/usr/bin/zed'],
    winCliPaths: [join(LOCAL_APP_DATA, 'Programs', 'Zed', 'zed.exe')],
    runningPattern: /(?:Zed\.app\/Contents\/MacOS\/zed|(?:^|\/)zed-editor$|^zed\.exe$)/i,
  },
  {
    id: 'idea',
    name: 'IntelliJ IDEA',
    shortName: 'IDEA',
    family: 'jetbrains',
    cliName: 'idea',
    urlScheme: 'idea',
    fallbackShow: true,
    ...jetbrainsPaths('idea', ['IntelliJ IDEA', 'IntelliJ IDEA Ultimate', 'IntelliJ IDEA CE'], ['intellij-idea-ultimate', 'intellij-idea-community']),
    runningPattern: /(?:IntelliJ IDEA(?:\s+(?:CE|Ultimate))?\.app\/Contents\/MacOS\/idea|(?:^|\/)idea(?:\.sh)?$|^idea64\.exe$)/i,
  },
  {
    id: 'webstorm',
    name: 'WebStorm',
    shortName: 'WebStorm',
    family: 'jetbrains',
    cliName: 'webstorm',
    urlScheme: 'webstorm',
    ...jetbrainsPaths('webstorm', ['WebStorm'], ['webstorm']),
    runningPattern: /(?:WebStorm\.app\/Contents\/MacOS\/webstorm|(?:^|\/)webstorm(?:\.sh)?$|^webstorm64\.exe$)/i,
  },
  {
    id: 'pycharm',
    name: 'PyCharm',
    shortName: 'PyCharm',
    family: 'jetbrains',
    cliName: 'pycharm',
    urlScheme: 'pycharm',
    ...jetbrainsPaths('pycharm', ['PyCharm', 'PyCharm CE', 'PyCharm Professional'], ['pycharm-professional', 'pycharm-community']),
    runningPattern: /(?:PyCharm(?:\s+(?:CE|Professional))?\.app\/Contents\/MacOS\/pycharm|(?:^|\/)pycharm(?:\.sh)?$|^pycharm64\.exe$)/i,
  },
  {
    id: 'goland',
    name: 'GoLand',
    shortName: 'GoLand',
    family: 'jetbrains',
    cliName: 'goland',
    urlScheme: 'goland',
    ...jetbrainsPaths('goland', ['GoLand'], ['goland']),
    runningPattern: /(?:GoLand\.app\/Contents\/MacOS\/goland|(?:^|\/)goland(?:\.sh)?$|^goland64\.exe$)/i,
  },
  {
    id: 'clion',
    name: 'CLion',
    shortName: 'CLion',
    family: 'jetbrains',
    cliName: 'clion',
    urlScheme: 'clion',
    ...jetbrainsPaths('clion', ['CLion'], ['clion']),
    runningPattern: /(?:CLion\.app\/Contents\/MacOS\/clion|(?:^|\/)clion(?:\.sh)?$|^clion64\.exe$)/i,
  },
  {
    id: 'rustrover',
    name: 'RustRover',
    shortName: 'RustRover',
    family: 'jetbrains',
    cliName: 'rustrover',
    urlScheme: 'rustrover',
    ...jetbrainsPaths('rustrover', ['RustRover'], ['rustrover']),
    runningPattern: /(?:RustRover\.app\/Contents\/MacOS\/rustrover|(?:^|\/)rustrover(?:\.sh)?$|^rustrover64\.exe$)/i,
  },
  {
    id: 'rider',
    name: 'Rider',
    shortName: 'Rider',
    family: 'jetbrains',
    cliName: 'rider',
    urlScheme: 'rider',
    ...jetbrainsPaths('rider', ['Rider'], ['rider']),
    runningPattern: /(?:Rider\.app\/Contents\/MacOS\/rider|(?:^|\/)rider(?:\.sh)?$|^rider64\.exe$)/i,
  },
  {
    id: 'sublime',
    name: 'Sublime Text',
    shortName: 'Sublime',
    family: 'sublime',
    cliName: 'subl',
    urlScheme: '',
    macCliPaths: [
      '/usr/local/bin/subl',
      '/opt/homebrew/bin/subl',
      '/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl',
    ],
    macAppPaths: ['/Applications/Sublime Text.app'],
    linuxCliPaths: ['/usr/bin/subl', '/usr/local/bin/subl', '/opt/sublime_text/sublime_text'],
    winCliPaths: [join(PROGRAM_FILES, 'Sublime Text', 'subl.exe')],
    runningPattern: /(?:Sublime Text\.app\/Contents\/MacOS\/sublime_text|(?:^|\/)sublime_text$|^sublime_text\.exe$)/i,
  },
];

function platformCandidatePaths(spec) {
  if (IS_MAC) return spec.macCliPaths || [];
  if (IS_LINUX) return spec.linuxCliPaths || [];
  if (IS_WIN) {
    const scanned = spec.winExeName ? scanWindowsJetBrainsExes(spec.winExeName) : [];
    return [...scanned, ...(spec.winCliPaths || [])];
  }
  return spec.linuxCliPaths || [];
}

function discoverCliPaths(prefs) {
  const customSig = JSON.stringify(prefs.customCliPaths || {});
  const now = Date.now();
  if (cliDiscoveryCache && cliDiscoveryCache.customSig === customSig && (now - cliDiscoveryCache.ts) < CLI_CACHE_TTL_MS) {
    return cliDiscoveryCache.entries;
  }

  const entries = new Map();
  for (const spec of IDE_SPECS) {
    const customPath = prefs.customCliPaths?.[spec.id]?.trim() || '';
    const customValid = Boolean(customPath && isExecutable(customPath));
    const customInvalid = Boolean(customPath && !customValid);
    let cliPath = customValid ? customPath : null;

    if (!cliPath) {
      const fromPath = findInPath(spec.cliName);
      if (IS_WIN && fromPath && /\.(?:cmd|bat)$/i.test(fromPath)) {
        // On Windows, prefer direct .exe candidate over .cmd/.bat wrapper if installed!
        const directExe = platformCandidatePaths(spec).find((p) => /\.exe$/i.test(p) && isExecutable(p));
        cliPath = directExe || fromPath;
      } else {
        cliPath = fromPath;
      }
    }
    if (!cliPath) {
      for (const candidate of platformCandidatePaths(spec)) {
        if (isExecutable(candidate)) {
          cliPath = candidate;
          break;
        }
      }
    }
    const appPath = IS_MAC ? ((spec.macAppPaths || []).find((p) => existsSync(p)) || null) : null;
    entries.set(spec.id, { cliPath, appPath, customInvalid });
  }

  cliDiscoveryCache = { ts: now, customSig, entries };
  return entries;
}

export async function detectIdes({ forceRefresh = false } = {}) {
  if (forceRefresh) invalidateIdeCache();
  const prefs = loadPrefs();
  const discovered = discoverCliPaths(prefs);
  const runningExecs = await getRunningExecutables();

  const allEntries = IDE_SPECS.map((spec) => {
    const { cliPath = null, appPath = null, customInvalid = false } = discovered.get(spec.id) || {};
    const installed = Boolean(cliPath || appPath);
    const supportsNativeDiff = Boolean(cliPath) && spec.family !== 'sublime';
    return {
      id: spec.id,
      name: spec.name,
      shortName: spec.shortName,
      family: spec.family,
      installed,
      running: installed && runningExecs.some((exe) => spec.runningPattern.test(exe)),
      cliPath,
      appPath,
      customInvalid,
      urlScheme: spec.urlScheme || '',
      supportsNativeDiff,
      _fallback: Boolean(spec.fallbackShow),
    };
  });

  const installedList = allEntries.filter((e) => e.installed);
  const visible = installedList.length > 0
    ? [...installedList].sort((a, b) => Number(b.running) - Number(a.running))
    : allEntries.filter((e) => e._fallback);

  const list = visible.map(({ _fallback, ...rest }) => rest);

  if (prefs.customIde?.enabled && prefs.customIde?.jumpCmd?.trim()) {
    list.push({
      id: 'custom',
      name: prefs.customIde.name || '自定义 IDE',
      shortName: prefs.customIde.name || '自定义',
      family: 'custom',
      installed: true,
      running: false,
      cliPath: prefs.customIde.jumpCmd.trim(),
      appPath: null,
      customInvalid: false,
      urlScheme: '',
      supportsNativeDiff: Boolean(prefs.customIde.diffCmd?.trim()),
    });
  }

  return list;
}

function pickPreferred(installed, candidates) {
  for (const id of candidates) {
    const hit = installed.find((i) => i.id === id && i.running);
    if (hit) return hit.id;
  }
  for (const id of candidates) {
    const hit = installed.find((i) => i.id === id);
    if (hit) return hit.id;
  }
  return '';
}

const JETBRAINS_CONFIG_PREFIXES = {
  idea: ['IntelliJIdea', 'IdeaIC'],
  webstorm: ['WebStorm'],
  pycharm: ['PyCharm', 'PyCharmCE'],
  goland: ['GoLand'],
  clion: ['CLion'],
  rustrover: ['RustRover'],
  rider: ['Rider'],
};

const VSCODE_APP_DATA_DIRS = {
  vscode: 'Code',
  cursor: 'Cursor',
  windsurf: 'Windsurf',
};

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function fileUriToLocalPath(rawUri) {
  if (!rawUri || typeof rawUri !== 'string') return '';
  if (!rawUri.startsWith('file://')) return rawUri;
  try {
    return fileURLToPath(rawUri);
  } catch {
    try {
      const stripped = decodeURIComponent(rawUri.replace(/^file:\/\//i, ''));
      return IS_WIN && /^\/[A-Za-z]:/.test(stripped) ? stripped.slice(1) : stripped;
    } catch {
      return '';
    }
  }
}

export function parseJetBrainsRecentProjectsXml(xmlContent, homeDir = HOME) {
  const opened = [];
  const blocks = String(xmlContent || '').match(/<entry\s+key="[^"]+"[\s\S]*?<\/entry>/g) || [];
  for (const block of blocks) {
    if (!/\bopened="true"/.test(block)) continue;
    const km = /<entry\s+key="([^"]+)"/.exec(block);
    if (!km) continue;
    const raw = decodeXmlEntities(km[1]).replace(/\$USER_HOME\$/g, homeDir);
    if (raw) opened.push(canonicalizePath(raw));
  }
  return [...new Set(opened)];
}

export function parseVsCodeStorageJson(rawJson, { readFile = null } = {}) {
  let parsed = null;
  try {
    parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  } catch {
    return [];
  }
  const ws = parsed?.windowsState;
  if (!ws || typeof ws !== 'object') return [];
  const windows = [];
  if (ws.lastActiveWindow && typeof ws.lastActiveWindow === 'object') windows.push(ws.lastActiveWindow);
  if (Array.isArray(ws.openedWindows)) {
    for (const w of ws.openedWindows) {
      if (w && typeof w === 'object') windows.push(w);
    }
  }
  const out = [];
  for (const w of windows) {
    if (typeof w.folder === 'string' && w.folder) {
      const p = fileUriToLocalPath(w.folder);
      if (p) out.push(canonicalizePath(p));
    }
    const cfgUri = w.workspaceIdentifier?.configPath || (typeof w.workspace === 'string' ? w.workspace : '');
    if (cfgUri) {
      const cfgPath = fileUriToLocalPath(cfgUri);
      if (cfgPath) {
        const reader = readFile || ((fp) => (existsSync(fp) ? readFileSync(fp, 'utf-8') : ''));
        try {
          const wsRaw = reader(cfgPath);
          const wsObj = wsRaw ? JSON.parse(wsRaw) : null;
          if (Array.isArray(wsObj?.folders)) {
            for (const f of wsObj.folders) {
              if (typeof f?.path === 'string' && f.path) {
                out.push(canonicalizePath(resolve(dirname(cfgPath), f.path)));
              }
            }
          }
        } catch {
          // ignore malformed .code-workspace
        }
      }
    }
  }
  return [...new Set(out)];
}

function getJetBrainsConfigRoots() {
  if (IS_MAC) return [join(HOME, 'Library/Application Support/JetBrains')];
  if (IS_WIN) {
    const appData = process.env.APPDATA || join(HOME, 'AppData', 'Roaming');
    return [join(appData, 'JetBrains')];
  }
  const xdg = process.env.XDG_CONFIG_HOME || join(HOME, '.config');
  return [join(xdg, 'JetBrains')];
}

function readJetBrainsOpenedProjects(ideId) {
  const prefixes = JETBRAINS_CONFIG_PREFIXES[ideId];
  if (!prefixes?.length) return [];
  let latestXmlPath = '';
  let latestMtime = 0;

  for (const root of getJetBrainsConfigRoots()) {
    if (!existsSync(root)) continue;
    let entries;
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!prefixes.some((p) => name.startsWith(p))) continue;
      const xmlPath = join(root, name, 'options', 'recentProjects.xml');
      try {
        const st = statSync(xmlPath);
        if (st.isFile() && st.mtimeMs > latestMtime) {
          latestMtime = st.mtimeMs;
          latestXmlPath = xmlPath;
        }
      } catch {
        // ignore
      }
    }
  }

  if (!latestXmlPath) return [];
  try {
    return parseJetBrainsRecentProjectsXml(readFileSync(latestXmlPath, 'utf-8'), HOME);
  } catch {
    return [];
  }
}

function readVsCodeOpenedProjects(ideId) {
  const appDirName = VSCODE_APP_DATA_DIRS[ideId];
  if (!appDirName) return [];
  const base = IS_MAC
    ? join(HOME, 'Library/Application Support', appDirName)
    : (IS_WIN
        ? join(process.env.APPDATA || join(HOME, 'AppData', 'Roaming'), appDirName)
        : join(process.env.XDG_CONFIG_HOME || join(HOME, '.config'), appDirName));

  for (const rel of ['User/globalStorage/storage.json', 'storage.json']) {
    const p = join(base, rel);
    if (!existsSync(p)) continue;
    try {
      const list = parseVsCodeStorageJson(readFileSync(p, 'utf-8'));
      if (list.length > 0) return list;
    } catch {
      // ignore
    }
  }
  return [];
}

async function readZedOpenedProjects() {
  const candidates = IS_MAC
    ? [join(HOME, 'Library/Application Support/Zed/db/0-stable/db.sqlite')]
    : (IS_WIN
        ? [join(LOCAL_APP_DATA, 'Zed', 'db', '0-stable', 'db.sqlite')]
        : [join(process.env.XDG_DATA_HOME || join(HOME, '.local/share'), 'zed/db/0-stable/db.sqlite')]);

  const dbPath = candidates.find((p) => existsSync(p));
  if (!dbPath) return [];

  const sql = `SELECT paths FROM workspaces WHERE session_id = (SELECT session_id FROM workspaces WHERE session_id IS NOT NULL AND window_id IS NOT NULL ORDER BY timestamp DESC LIMIT 1) AND window_id IS NOT NULL;`;
  try {
    const { stdout } = await execFileAsync('sqlite3', ['-readonly', '-noheader', dbPath, sql], {
      timeout: 1500,
      maxBuffer: 2 * 1024 * 1024,
    });
    const paths = [];
    for (const rawLine of String(stdout || '').split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      paths.push(canonicalizePath(trimmed));
    }
    return [...new Set(paths)];
  } catch {
    return [];
  }
}

/**
 * Inspects currently RUNNING IDEs to discover which workspace folders each IDE currently has open.
 * Never scans closed IDEs so stale historical entries cannot hijack routing.
 */
export async function detectOpenWorkspacesByIde(ides = [], { forceRefresh = false } = {}) {
  const runningIds = (ides || []).filter((i) => i.installed && i.running).map((i) => i.id);
  const runningSig = runningIds.join(',');
  const now = Date.now();
  if (!forceRefresh && openWsCache && openWsCache.runningSig === runningSig && (now - openWsCache.ts) < OPEN_WS_CACHE_TTL_MS) {
    return openWsCache.map;
  }

  const map = new Map();
  await Promise.all(
    runningIds.map(async (id) => {
      try {
        if (JETBRAINS_CONFIG_PREFIXES[id]) {
          const list = readJetBrainsOpenedProjects(id);
          if (list.length) map.set(id, list);
        } else if (VSCODE_APP_DATA_DIRS[id]) {
          const list = readVsCodeOpenedProjects(id);
          if (list.length) map.set(id, list);
        } else if (id === 'zed') {
          const list = await readZedOpenedProjects();
          if (list.length) map.set(id, list);
        }
      } catch {
        // ignore per-IDE inspection failure
      }
    }),
  );

  openWsCache = { ts: now, runningSig, map };
  return map;
}

export function scoreWorkspaceOpenMatch(workspaceDir, openedPaths = []) {
  if (!workspaceDir || !Array.isArray(openedPaths) || openedPaths.length === 0) {
    return { score: 0, specificity: 0 };
  }
  const wsCanon = canonicalizePath(workspaceDir);
  let bestScore = 0;
  let bestSpec = 0;

  for (const raw of openedPaths) {
    if (!raw) continue;
    const p = canonicalizePath(raw);
    if (p === wsCanon) {
      return { score: 3, specificity: p.length };
    }
    const relWsInP = relative(p, wsCanon);
    if (isStrictSubpath(relWsInP)) {
      if (2 > bestScore || (bestScore === 2 && p.length > bestSpec)) {
        bestScore = 2;
        bestSpec = p.length;
      }
      continue;
    }
    const relPInWs = relative(wsCanon, p);
    if (isStrictSubpath(relPInWs)) {
      if (1 > bestScore || (bestScore === 1 && p.length > bestSpec)) {
        bestScore = 1;
        bestSpec = p.length;
      }
    }
  }
  return { score: bestScore, specificity: bestSpec };
}

export function matchOpenedIdeForWorkspace(ides = [], workspaceDir = '', openedWorkspacesByIde = null, savedIdeId = '') {
  if (!workspaceDir || !openedWorkspacesByIde || typeof openedWorkspacesByIde.get !== 'function') {
    return null;
  }
  const candidates = [];
  for (const ide of ides) {
    if (!ide?.installed || !ide?.running) continue;
    const paths = openedWorkspacesByIde.get(ide.id);
    if (!paths || paths.length === 0) continue;
    const m = scoreWorkspaceOpenMatch(workspaceDir, paths);
    if (m.score > 0) {
      candidates.push({ ideId: ide.id, score: m.score, specificity: m.specificity });
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aSaved = a.ideId === savedIdeId ? 1 : 0;
    const bSaved = b.ideId === savedIdeId ? 1 : 0;
    if (bSaved !== aSaved) return bSaved - aSaved;
    return b.specificity - a.specificity;
  });
  return {
    ideId: candidates[0].ideId,
    score: candidates[0].score,
    matchedIds: candidates.map((c) => c.ideId),
  };
}

export function recommendIdeForWorkspace(ides, workspaceDir, changedFiles = [], { openedWorkspacesByIde = null } = {}) {
  const installed = ides.filter((i) => i.installed);
  if (installed.length === 0) return 'vscode';

  const prefs = loadPrefs();
  const saved = prefs.workspaceIde?.[canonicalizePath(workspaceDir)];

  // Priority 1: Running IDE that currently has this workspace folder open (higher than saved preference!)
  const openMatch = matchOpenedIdeForWorkspace(installed, workspaceDir, openedWorkspacesByIde, saved);
  if (openMatch && installed.some((i) => i.id === openMatch.ideId)) {
    return openMatch.ideId;
  }

  // Priority 2: User's remembered IDE for this workspace
  if (saved && installed.some((i) => i.id === saved)) {
    return saved;
  }

  const runningList = installed.filter((i) => i.running);
  if (runningList.length === 1) {
    return runningList[0].id;
  }

  const codeFiles = changedFiles.filter((f) => !f.isGenerated && f.status !== 'D');
  const countExt = (re) => codeFiles.filter((f) => re.test(f.path)).length;
  const jvmCount = countExt(/\.(java|kt|kts)$/i);
  const webCount = countExt(/\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|css|scss|html)$/i);
  const pyCount = countExt(/\.py$/i);
  const goCount = countExt(/\.go$/i);
  const rsCount = countExt(/\.rs$/i);
  const cppCount = countExt(/\.(c|cc|cpp|cxx|h|hpp)$/i);
  const csCount = countExt(/\.cs$/i);

  const isJvmProject = existsSync(join(workspaceDir, 'pom.xml'))
    || existsSync(join(workspaceDir, 'build.gradle'))
    || existsSync(join(workspaceDir, 'build.gradle.kts'));
  const isWebProject = existsSync(join(workspaceDir, 'package.json'))
    || existsSync(join(workspaceDir, 'tsconfig.json'));
  const isPyProject = existsSync(join(workspaceDir, 'pyproject.toml'))
    || existsSync(join(workspaceDir, 'requirements.txt'));
  const isGoProject = existsSync(join(workspaceDir, 'go.mod'));
  const isRustProject = existsSync(join(workspaceDir, 'Cargo.toml'));
  const isCppProject = existsSync(join(workspaceDir, 'CMakeLists.txt'));

  let pick = '';
  if (isJvmProject || (jvmCount > 0 && jvmCount >= webCount && jvmCount >= pyCount)) {
    pick = pickPreferred(installed, ['idea', 'vscode', 'cursor', 'windsurf', 'zed']);
  } else if (isRustProject || rsCount > 0) {
    pick = pickPreferred(installed, ['rustrover', 'vscode', 'cursor', 'zed', 'windsurf']);
  } else if (isCppProject || cppCount > 0) {
    pick = pickPreferred(installed, ['clion', 'vscode', 'cursor', 'zed', 'windsurf']);
  } else if (csCount > 0) {
    pick = pickPreferred(installed, ['rider', 'vscode', 'cursor', 'windsurf']);
  } else if (isPyProject || (pyCount > 0 && pyCount >= webCount)) {
    pick = pickPreferred(installed, ['pycharm', 'vscode', 'cursor', 'windsurf', 'zed']);
  } else if (isGoProject || goCount > 0) {
    pick = pickPreferred(installed, ['goland', 'vscode', 'cursor', 'windsurf', 'zed']);
  } else if (isWebProject || webCount > 0) {
    pick = pickPreferred(installed, ['vscode', 'cursor', 'windsurf', 'webstorm', 'zed', 'sublime', 'idea']);
  }

  if (pick) return pick;
  if (runningList.length > 0) return runningList[0].id;
  return installed[0].id;
}

export function buildUrl(spec, absFile, line, column) {
  if (!spec.urlScheme) return '';
  const posixPath = String(absFile || '').replace(/\\/g, '/');
  const normalizedForUri = /^[A-Za-z]:\//.test(posixPath) ? `/${posixPath}` : posixPath;
  const encodedPath = encodeURIComponent(normalizedForUri).replace(/%2F/g, '/').replace(/%3A/gi, ':');
  if (spec.family === 'jetbrains') {
    return `${spec.urlScheme}://open?file=${encodeURIComponent(absFile)}&line=${line}&column=${column}`;
  }
  if (spec.family === 'vscode') {
    return `${spec.urlScheme}://file${encodedPath}:${line}:${column}`;
  }
  if (spec.family === 'zed') {
    return `zed://file${encodedPath}:${line}:${column}`;
  }
  return '';
}

async function openExternalUrl(url, cwd) {
  if (IS_MAC) {
    await execFileAsync('open', [url], { cwd, timeout: 5000 });
    return { ok: true, command: `open "${url}"` };
  }
  if (IS_LINUX) {
    // Use detached spawnIdeCommand so cold-started GUI IDEs inheriting pipes never hang xdg-open for 5s!
    const run = await spawnIdeCommand('xdg-open', [url], cwd);
    return { ...run, command: `xdg-open "${url}"` };
  }
  if (IS_WIN) {
    const run = await spawnIdeCommand('rundll32.exe', ['url.dll,FileProtocolHandler', url], cwd);
    return { ...run, command: `rundll32.exe url.dll,FileProtocolHandler "${url}"` };
  }
  return { ok: false, error: `Unsupported platform for URL open: ${process.platform}`, command: url };
}

export function tokenizeCommand(template, vars = {}) {
  const rawTokens = [];
  let cur = '';
  let quote = null;
  let hasToken = false;
  let wasQuoted = false;
  const src = String(template || '');

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
    } else if (quote === '"') {
      if (ch === '\\' && i + 1 < src.length && (src[i + 1] === '"' || src[i + 1] === '\\')) {
        cur += src[i + 1];
        i++;
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '\\' && i + 1 < src.length && !IS_WIN) {
      cur += src[i + 1];
      hasToken = true;
      i++;
    } else if (ch === '\\' && i + 1 < src.length && (src[i + 1] === ' ' || src[i + 1] === '"' || src[i + 1] === "'")) {
      cur += src[i + 1];
      hasToken = true;
      i++;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      wasQuoted = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        rawTokens.push({ raw: cur, quoted: wasQuoted });
        cur = '';
        hasToken = false;
        wasQuoted = false;
      }
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (hasToken) rawTokens.push({ raw: cur, quoted: wasQuoted });

  const out = [];
  for (const tok of rawTokens) {
    const expanded = tok.raw.replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k] ?? ''));
    if (expanded.length > 0 || tok.quoted) {
      out.push(expanded);
    }
  }
  return out;
}

function resolveSafeCwd(preferredDirs = []) {
  for (const dir of preferredDirs) {
    if (dir && typeof dir === 'string' && existsSync(dir)) {
      return resolve(dir);
    }
  }
  return existsSync(HOME) ? HOME : tmpdir();
}

export function buildWindowsCmdInvocation(bin, args) {
  const UNSAFE_CMD_RE = /[&|<>^%"!\r\n]/;
  if (UNSAFE_CMD_RE.test(bin) || args.some((a) => UNSAFE_CMD_RE.test(String(a)))) {
    return { ok: false, error: '路径包含 Windows 批处理不允许的特殊字符，建议在设置中指定直接的 .exe 路径' };
  }
  const quotedAll = [bin, ...args].map((part) => `"${part}"`).join(' ');
  return {
    ok: true,
    bin: process.env.ComSpec || 'cmd.exe',
    // cmd.exe /s strips outer quotes safely even when both bin and args contain spaces!
    args: ['/d', '/s', '/c', `"${quotedAll}"`],
    verbatim: true,
  };
}

const HARMLESS_IDE_LOG_RE = [
  /^WARNING:\s+package\s+jdk\.internal\./i,
  /^WARNING:\s+(?:A terminally deprecated|Use --enable-native-access|Restricted methods|Please consider reporting|All illegal access)/i,
  /^OpenJDK\s+64-Bit/i,
  /ja-netfilter/i,
  /^A javaagent framework/i,
  /^={8,}$/,
];

export function cleanIdeProcessError(stdoutBuf, stderrBuf, exitCode, signal) {
  const rawLines = `${stderrBuf || ''}\n${stdoutBuf || ''}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const meaningful = rawLines.filter((line) => !HARMLESS_IDE_LOG_RE.some((re) => re.test(line)));
  const exitSuffix = exitCode !== null && exitCode !== undefined
    ? ` (exit ${exitCode})`
    : (signal ? ` (${signal})` : '');
  if (meaningful.length > 0) {
    return `${meaningful.slice(-3).join(' | ')}${exitSuffix}`;
  }
  return `进程退出码 ${exitCode ?? signal ?? 'unknown'}`;
}

function spawnIdeCommand(bin, args, cwd) {
  return new Promise((resolveResult) => {
    let spawnBin = bin;
    let spawnArgs = args;
    let verbatim = false;

    if (IS_WIN && /\.(?:cmd|bat)$/i.test(bin)) {
      const cmdSpec = buildWindowsCmdInvocation(bin, args);
      if (!cmdSpec.ok) {
        resolveResult({ ok: false, error: cmdSpec.error });
        return;
      }
      spawnBin = cmdSpec.bin;
      spawnArgs = cmdSpec.args;
      verbatim = cmdSpec.verbatim;
    }

    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    const child = spawn(spawnBin, spawnArgs, {
      cwd,
      detached: !IS_WIN,
      windowsHide: true,
      ...(verbatim ? { windowsVerbatimArguments: true } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout?.on('data', (chunk) => {
      if (stdoutBuf.length < 4000) stdoutBuf += chunk.toString('utf-8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderrBuf.length < 4000) stderrBuf += chunk.toString('utf-8');
    });

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(res);
    };

    child.on('error', (err) => {
      finish({ ok: false, error: err?.message || String(err) });
    });

    child.on('exit', (code, signal) => {
      if (code === 0) {
        finish({ ok: true, exitCode: 0 });
      } else {
        finish({
          ok: false,
          exitCode: code,
          signal,
          error: cleanIdeProcessError(stdoutBuf, stderrBuf, code, signal),
        });
      }
    });

    const timer = setTimeout(() => {
      child.stdout?.removeAllListeners('data');
      child.stdout?.resume();
      child.stdout?.unref?.();
      child.stderr?.removeAllListeners('data');
      child.stderr?.resume();
      child.stderr?.unref?.();
      child.unref();
      finish({ ok: true, detached: true });
    }, 1500);
  });
}

function formatCmd(bin, args) {
  const q = (s) => (/\s/.test(s) ? `"${s}"` : s);
  return [q(bin), ...args.map(q)].join(' ');
}

function getDiffCacheDir() {
  const dir = join(resolveDataDir(), 'diff-cache');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      try {
        if (statSync(p).mtimeMs < cutoff) rmSync(p, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return dir;
}

export async function jumpToIde({
  ide = 'vscode',
  file,
  line = 1,
  column = 1,
  workspace = '',
  mode = 'cli',
  jetbrainsProjectArg,
}) {
  if (!workspace || typeof workspace !== 'string' || !workspace.trim()) {
    return { ok: false, error: '缺少工作区路径（workspace）' };
  }
  if (!file || typeof file !== 'string' || file.includes('\0')) {
    return { ok: false, error: '缺少有效文件路径' };
  }
  const checked = resolvePathInsideRoot(workspace, file, { allowMissing: false });
  if (!checked.ok) {
    return { ok: false, error: checked.error };
  }
  const absFile = checked.absPath;
  try {
    if (!statSync(absFile).isFile()) {
      return { ok: false, error: `目标不是普通文件: ${basename(absFile)}` };
    }
  } catch {
    return { ok: false, error: `无法访问文件: ${basename(absFile)}` };
  }

  const safeLine = Math.max(1, Number.parseInt(String(line || 1), 10) || 1);
  const safeCol = Math.max(1, Number.parseInt(String(column || 1), 10) || 1);

  const prefs = loadPrefs();
  const ides = await detectIdes();
  const target = ides.find((i) => i.id === ide);
  if (!target || !target.installed) {
    return { ok: false, error: `未检测到已安装的 ${ide}` };
  }

  const safeCwd = resolveSafeCwd([workspace, dirname(absFile)]);

  if (target.family === 'custom') {
    const tokens = tokenizeCommand(prefs.customIde.jumpCmd || '', {
      filename: absFile,
      line: safeLine,
      column: safeCol,
      workspace: workspace ? resolve(workspace) : '',
    });
    if (!tokens.length) return { ok: false, error: '自定义跳转命令为空' };
    const run = await spawnIdeCommand(tokens[0], tokens.slice(1), safeCwd);
    return {
      ok: run.ok,
      ...(run.error ? { error: run.error } : {}),
      ide: target.id,
      ideName: target.name,
      mode: 'custom',
      command: formatCmd(tokens[0], tokens.slice(1)),
      file: absFile,
      line: safeLine,
      column: safeCol,
    };
  }

  if (mode === 'url' || !target.cliPath) {
    const url = buildUrl(target, absFile, safeLine, safeCol);
    if (!url) return { ok: false, error: `${target.name} 不支持 URL 协议跳转` };
    try {
      const res = await openExternalUrl(url, safeCwd);
      return {
        ok: res.ok,
        ...(res.error ? { error: res.error } : {}),
        ide: target.id,
        ideName: target.name,
        mode: 'url',
        command: res.command || url,
        file: absFile,
        line: safeLine,
        column: safeCol,
      };
    } catch (err) {
      return {
        ok: false,
        error: err?.stderr?.trim() || err?.message || `无法通过 URL 协议打开 ${target.name}`,
        ide: target.id,
        ideName: target.name,
        mode: 'url',
        command: url,
      };
    }
  }

  const args = [];
  if (target.family === 'vscode') {
    args.push('--goto', `${absFile}:${safeLine}:${safeCol}`);
  } else if (target.family === 'zed' || target.family === 'sublime') {
    args.push(`${absFile}:${safeLine}:${safeCol}`);
  } else if (target.family === 'jetbrains') {
    const policy = jetbrainsProjectArg || prefs.jetbrainsProjectArg || 'auto';
    // Pass workspace when cold-starting, in a linked worktree, OR when this folder is NOT already open in the running IDE
    const isWorktree = Boolean(workspace && isLinkedWorktreeRoot(workspace));
    let isOpenInTarget = false;
    if (policy === 'auto' && target.running && !isWorktree && workspace) {
      const openedMap = await detectOpenWorkspacesByIde(ides);
      isOpenInTarget = scoreWorkspaceOpenMatch(workspace, openedMap.get(target.id) || []).score > 0;
    }
    const shouldPassWorkspace = (
      policy === 'always'
      || (policy === 'auto' && (!target.running || isWorktree || !isOpenInTarget))
    ) && workspace && existsSync(workspace);
    if (shouldPassWorkspace) {
      args.push(resolve(workspace));
    }
    args.push('--line', String(safeLine), '--column', String(safeCol), absFile);
  }

  const run = await spawnIdeCommand(target.cliPath, args, safeCwd);

  // Automatic URL-scheme fallback if JetBrains CLI fails transiently (e.g. IPC handshake failure)
  if (!run.ok && target.family === 'jetbrains' && mode === 'cli' && target.urlScheme) {
    const fallbackUrl = buildUrl(target, absFile, safeLine, safeCol);
    if (fallbackUrl) {
      try {
        const urlRes = await openExternalUrl(fallbackUrl, safeCwd);
        if (urlRes.ok) {
          return {
            ok: true,
            ide: target.id,
            ideName: target.name,
            mode: 'url-fallback',
            command: urlRes.command || fallbackUrl,
            file: absFile,
            line: safeLine,
            column: safeCol,
          };
        }
      } catch {
        // return original CLI error
      }
    }
  }

  return {
    ok: run.ok,
    ...(run.error ? { error: run.error } : {}),
    ide: target.id,
    ideName: target.name,
    mode: 'cli',
    command: formatCmd(target.cliPath, args),
    file: absFile,
    line: safeLine,
    column: safeCol,
  };
}

export async function openDiffInIde({
  ide = 'vscode',
  workspace,
  relPath,
  oldPath = '',
  scope = 'git',
  conversationId = '',
  turnNumber = null,
  fallbackCwd = '',
}) {
  if (!workspace || typeof workspace !== 'string' || !relPath || typeof relPath !== 'string') {
    return { ok: false, error: '缺少 workspace 或 relPath 参数' };
  }

  const resolved = await resolveScopedFileBeforeAfter({
    workspace,
    relPath,
    oldPath,
    scope,
    conversationId,
    turnNumber,
    fallbackCwd,
  });
  if (!resolved.ok) {
    return { ok: false, error: resolved.error };
  }

  const ides = await detectIdes();
  const target = ides.find((i) => i.id === ide);
  if (!target || !target.installed) {
    return { ok: false, error: `未检测到已安装的 ${ide}` };
  }

  const { repoRoot, relPath: safeRel, absPath: candidateRight } = resolved;
  const cacheDir = getDiffCacheDir();
  const scopeTag = resolved.turnNumber ? `T${resolved.turnNumber}` : (resolved.scope || 'git');
  const hash = createHash('sha1').update(`${repoRoot}:${safeRel}:${scopeTag}:${conversationId || ''}`).digest('hex').slice(0, 8);
  const safeBase = basename(safeRel).replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]/g, '_') || 'file';

  const leftTag = resolved.beforeExisted ? (resolved.leftTag || 'BEFORE') : 'EMPTY';
  const leftFile = join(cacheDir, `${leftTag}-${hash}-${safeBase}`);
  writeFileSync(leftFile, resolved.beforeExisted ? resolved.beforeBuf : Buffer.alloc(0), { mode: 0o600 });

  let rightFile = candidateRight;
  if (!resolved.canUseLiveRightFile || !resolved.afterExisted) {
    const rightTag = resolved.afterExisted ? (resolved.rightTag || 'AFTER') : 'DELETED';
    rightFile = join(cacheDir, `${rightTag}-${hash}-${safeBase}`);
    writeFileSync(rightFile, resolved.afterExisted ? resolved.afterBuf : Buffer.alloc(0), { mode: 0o600 });
  }

  const safeCwd = resolveSafeCwd([repoRoot, resolved.afterExisted ? dirname(candidateRight) : repoRoot]);

  if (target.family === 'custom') {
    const prefs = loadPrefs();
    const tokens = tokenizeCommand(prefs.customIde.diffCmd || '', {
      oldFile: leftFile,
      newFile: rightFile,
      workspace: repoRoot,
    });
    if (!tokens.length) return { ok: false, error: '未配置自定义 Diff 命令模板' };
    const run = await spawnIdeCommand(tokens[0], tokens.slice(1), safeCwd);
    return {
      ok: run.ok,
      ...(run.error ? { error: run.error } : {}),
      ide: target.id,
      ideName: target.name,
      command: formatCmd(tokens[0], tokens.slice(1)),
      leftFile,
      rightFile,
      source: resolved.source,
    };
  }

  if (!target.cliPath) {
    return { ok: false, error: `${target.name} 未找到 CLI 可执行文件，无法打开原生 Diff` };
  }

  let args = [];
  if (target.family === 'jetbrains') {
    args = ['diff', leftFile, rightFile];
  } else if (target.family === 'vscode' || target.family === 'zed') {
    args = ['--diff', leftFile, rightFile];
  } else {
    return { ok: false, error: `${target.name} 暂不支持原生 Diff 启动` };
  }

  const run = await spawnIdeCommand(target.cliPath, args, safeCwd);
  return {
    ok: run.ok,
    ...(run.error ? { error: run.error } : {}),
    ide: target.id,
    ideName: target.name,
    command: formatCmd(target.cliPath, args),
    leftFile,
    rightFile,
    source: resolved.source,
  };
}

function runGitNoIndexDiff(beforeDir, afterDir, cwd) {
  return new Promise((resolveDiff) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', 'diff', '--no-index', '--no-color', '--no-ext-diff', '--', beforeDir, afterDir],
      { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 10000, encoding: 'utf-8' },
      (err, stdout, stderr) => {
        // `git diff --no-index` returns exit code 0 when identical, 1 when diffs exist, >1 on error
        if (!err || err.code === 1) {
          resolveDiff({ ok: true, stdout: stdout || '' });
        } else {
          resolveDiff({ ok: false, error: (stderr || err.message || '生成汇总 Diff 失败').trim() });
        }
      },
    );
  });
}

function normalizeNoIndexPatchHeaders(rawDiff, beforeDir, afterDir) {
  const beforeSlash = beforeDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const afterSlash = afterDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const beforeNoLead = beforeSlash.replace(/^\/+/, '');
  const afterNoLead = afterSlash.replace(/^\/+/, '');
  const stripPrefixes = (line, side) => {
    let out = line;
    for (const p of [beforeNoLead, afterNoLead]) {
      if (p) out = out.replace(`${side}/${p}/`, `${side}/`);
    }
    for (const p of [beforeSlash, afterSlash]) {
      if (p) out = out.replace(`${side}${p}/`, `${side}/`);
    }
    return out;
  };
  return String(rawDiff || '')
    .split('\n')
    .map((line) => {
      if (line.startsWith('diff --git ')) {
        return stripPrefixes(stripPrefixes(line, 'a'), 'b');
      }
      if (line.startsWith('--- ')) {
        return stripPrefixes(line, 'a');
      }
      if (line.startsWith('+++ ')) {
        return stripPrefixes(line, 'b');
      }
      return line;
    })
    .join('\n');
}

/**
 * Opens ALL changed files in the active scope (`turn`, `session`, or `git`) in the external IDE:
 * - JetBrains IDEs: native Directory Diff window (`idea diff <beforeDir> <afterDir>`) with file tree + side-by-side diff
 * - VS Code / Cursor / Windsurf / Zed / Custom: unified multi-file `.diff` patch opened directly in the editor
 */
export async function openAllDiffInIde({
  ide = 'vscode',
  workspace,
  scope = 'git',
  conversationId = '',
  turnNumber = null,
  fallbackCwd = '',
  hideNoise = false,
}) {
  if (!workspace || typeof workspace !== 'string') {
    return { ok: false, error: '缺少 workspace 参数' };
  }

  const batch = await resolveAllScopedFilesBeforeAfter({
    workspace,
    scope,
    conversationId,
    turnNumber,
    fallbackCwd,
    hideNoise,
  });
  if (!batch.ok) {
    return { ok: false, error: batch.error };
  }

  const ides = await detectIdes();
  const target = ides.find((i) => i.id === ide);
  if (!target || !target.installed) {
    return { ok: false, error: `未检测到已安装的 ${ide}` };
  }

  const cacheDir = getDiffCacheDir();
  const hash = createHash('sha1').update(`${batch.repoRoot}:${batch.label}:${Date.now()}`).digest('hex').slice(0, 8);
  const batchRoot = join(cacheDir, `batch-${batch.label}-${hash}`);
  const beforeDir = join(batchRoot, 'before');
  const afterDir = join(batchRoot, 'after');
  mkdirSync(beforeDir, { recursive: true, mode: 0o700 });
  mkdirSync(afterDir, { recursive: true, mode: 0o700 });

  for (const item of batch.files) {
    const safeRel = item.relPath.replace(/\\/g, '/');
    if (!isStrictSubpath(safeRel)) continue;
    if (item.beforeExisted) {
      const dest = join(beforeDir, safeRel);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, item.beforeBuf, { mode: 0o600 });
    }
    if (item.afterExisted) {
      const dest = join(afterDir, safeRel);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, item.afterBuf, { mode: 0o600 });
    }
  }

  const safeCwd = resolveSafeCwd([batch.repoRoot, cacheDir]);

  // JetBrains natively supports directory-to-directory Diff with a full changed-file tree!
  if (target.family === 'jetbrains' && target.cliPath) {
    const args = ['diff', beforeDir, afterDir];
    const run = await spawnIdeCommand(target.cliPath, args, safeCwd);
    return {
      ok: run.ok,
      ...(run.error ? { error: run.error } : {}),
      ide: target.id,
      ideName: target.name,
      mode: 'dir-diff',
      command: formatCmd(target.cliPath, args),
      fileCount: batch.files.length,
      skippedCount: batch.skippedCount,
      scope: batch.scope,
      label: batch.label,
    };
  }

  // VS Code / Cursor / Windsurf / Zed / Custom: generate a clean unified `.diff` patch across all changed files
  const diffRes = await runGitNoIndexDiff(beforeDir, afterDir, safeCwd);
  if (!diffRes.ok) {
    return { ok: false, error: diffRes.error };
  }
  const normalizedPatch = normalizeNoIndexPatchHeaders(diffRes.stdout, beforeDir, afterDir);
  if (!normalizedPatch.trim()) {
    return { ok: false, error: '当前范围没有文本差异' };
  }

  const patchPath = join(batchRoot, `agy-diff-${batch.label}.diff`);
  const finalPatch = normalizedPatch.endsWith('\n') ? normalizedPatch : `${normalizedPatch}\n`;
  writeFileSync(patchPath, finalPatch, { encoding: 'utf-8', mode: 0o600 });

  if (target.family === 'custom') {
    const prefs = loadPrefs();
    const tokens = tokenizeCommand(prefs.customIde.jumpCmd || '', {
      filename: patchPath,
      line: 1,
      column: 1,
      workspace: batch.repoRoot,
    });
    if (!tokens.length) return { ok: false, error: '自定义跳转命令为空' };
    const run = await spawnIdeCommand(tokens[0], tokens.slice(1), safeCwd);
    return {
      ok: run.ok,
      ...(run.error ? { error: run.error } : {}),
      ide: target.id,
      ideName: target.name,
      mode: 'patch-file',
      command: formatCmd(tokens[0], tokens.slice(1)),
      fileCount: batch.files.length,
      skippedCount: batch.skippedCount,
      scope: batch.scope,
      label: batch.label,
      patchPath,
    };
  }

  if (!target.cliPath) {
    const url = buildUrl(target, patchPath, 1, 1);
    if (!url) return { ok: false, error: `${target.name} 暂不支持打开批量 Diff` };
    const urlRes = await openExternalUrl(url, safeCwd);
    return {
      ok: urlRes.ok,
      ...(urlRes.error ? { error: urlRes.error } : {}),
      ide: target.id,
      ideName: target.name,
      mode: 'patch-file',
      command: urlRes.command || url,
      fileCount: batch.files.length,
      skippedCount: batch.skippedCount,
      scope: batch.scope,
      label: batch.label,
      patchPath,
    };
  }

  let openArgs = [patchPath];
  if (target.family === 'vscode') {
    openArgs = ['--goto', `${patchPath}:1:1`];
  } else if (target.family === 'zed' || target.family === 'sublime') {
    openArgs = [`${patchPath}:1:1`];
  }
  const run = await spawnIdeCommand(target.cliPath, openArgs, safeCwd);
  return {
    ok: run.ok,
    ...(run.error ? { error: run.error } : {}),
    ide: target.id,
    ideName: target.name,
    mode: 'patch-file',
    command: formatCmd(target.cliPath, openArgs),
    fileCount: batch.files.length,
    skippedCount: batch.skippedCount,
    scope: batch.scope,
    label: batch.label,
    patchPath,
  };
}
