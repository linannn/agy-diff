import { execFile, spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  detectFileStack,
  isIdeSuitableForStacks,
  pickRecommendedIdeForStacks,
} from '../shared/ide-fit.ts';
import type { DetectedIde, DiffFileCard, JumpResult, Prefs, ProjectStack } from '../shared/types.ts';
import {
  detectOpenWorkspacesByIde,
  invalidateOpenWorkspaceCache,
  matchOpenedIdeForWorkspace,
  scoreWorkspaceOpenMatch,
} from './ide-workspace-detector.ts';
import { canonicalizePath, resolvePathInsideRoot } from './path-safety.ts';
import { loadPrefs } from './prefs-store.ts';
import { isLinkedWorktreeRoot } from './worktree-discovery.ts';

const execFileAsync = promisify(execFile);
const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';

const CLI_CACHE_TTL_MS = 60_000;
const PS_CACHE_TTL_MS = 4_000;
const WIN_EXEC_EXTS = ['.exe', '.cmd', '.bat', '.com'];
const WIN_EXEC_RE = /\.(?:exe|cmd|bat|com)$/i;

interface CliDiscoveryEntry {
  cliPath: string | null;
  appPath: string | null;
  customInvalid: boolean;
}

let cliDiscoveryCache: { ts: number; customSig: string; entries: Map<string, CliDiscoveryEntry> } | null = null;
let psCache: { ts: number; lines: string[] } | null = null;

export function invalidateIdeCache(): void {
  cliDiscoveryCache = null;
  psCache = null;
  invalidateOpenWorkspaceCache();
}

export function isExecutable(filePath: string): boolean {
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
function findInPath(cmd: string): string | null {
  if (!cmd) return null;
  const pathEnv = process.env.PATH || process.env.Path || '';
  if (!pathEnv) return null;
  const dirs = pathEnv.split(delimiter).filter(Boolean);

  if (IS_WIN) {
    let fallbackWrapper: string | null = null;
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
function extractProcessExecutables(rawStdout: string): string[] {
  const lines = String(rawStdout || '').split(/\r?\n/);
  const execs: string[] = [];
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

async function getRunningExecutables(): Promise<string[]> {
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

function scanWindowsJetBrainsExes(exeName: string): string[] {
  if (!IS_WIN) return [];
  const found: string[] = [];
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

function jetbrainsPaths(cliName: string, macAppNames: string[], linuxSnapNames: string[] = [cliName]) {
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

export interface IdeSpec {
  id: string;
  name: string;
  shortName: string;
  family: string;
  cliName: string;
  urlScheme: string;
  fallbackShow?: boolean;
  macCliPaths?: string[];
  macAppPaths?: string[];
  linuxCliPaths?: string[];
  winExeName?: string;
  winCliPaths?: string[];
  runningPattern: RegExp;
}

export const IDE_SPECS: IdeSpec[] = [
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
    ...jetbrainsPaths('idea', ['IntelliJ IDEA', 'IntelliJ IDEA Ultimate', 'IntelliJ IDEA CE', 'IntelliJ IDEA Community Edition'], ['intellij-idea-ultimate', 'intellij-idea-community']),
    runningPattern: /(?:IntelliJ IDEA(?:\s+(?:CE|Ultimate|Community Edition))?\.app\/Contents\/MacOS\/idea|(?:^|\/)idea(?:\.sh)?$|^idea64\.exe$)/i,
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
    ...jetbrainsPaths('pycharm', ['PyCharm', 'PyCharm CE', 'PyCharm Professional', 'PyCharm Community Edition'], ['pycharm-professional', 'pycharm-community']),
    runningPattern: /(?:PyCharm(?:\s+(?:CE|Professional|Community Edition))?\.app\/Contents\/MacOS\/pycharm|(?:^|\/)pycharm(?:\.sh)?$|^pycharm64\.exe$)/i,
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

function platformCandidatePaths(spec: IdeSpec): string[] {
  if (IS_MAC) return spec.macCliPaths || [];
  if (IS_LINUX) return spec.linuxCliPaths || [];
  if (IS_WIN) {
    const scanned = spec.winExeName ? scanWindowsJetBrainsExes(spec.winExeName) : [];
    return [...scanned, ...(spec.winCliPaths || [])];
  }
  return spec.linuxCliPaths || [];
}

function discoverCliPaths(prefs: Prefs): Map<string, CliDiscoveryEntry> {
  const customSig = JSON.stringify(prefs.customCliPaths || {});
  const now = Date.now();
  if (cliDiscoveryCache && cliDiscoveryCache.customSig === customSig && (now - cliDiscoveryCache.ts) < CLI_CACHE_TTL_MS) {
    return cliDiscoveryCache.entries;
  }

  const entries = new Map<string, CliDiscoveryEntry>();
  for (const spec of IDE_SPECS) {
    const customPath = prefs.customCliPaths?.[spec.id]?.trim() || '';
    const customValid = Boolean(customPath && isExecutable(customPath));
    const customInvalid = Boolean(customPath && !customValid);
    let cliPath: string | null = customValid ? customPath : null;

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

export async function detectIdes({ forceRefresh = false }: { forceRefresh?: boolean } = {}): Promise<DetectedIde[]> {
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

  const list: DetectedIde[] = visible.map(({ _fallback: _, ...rest }) => rest);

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

export function detectWorkspaceStacks(
  workspaceDir: string,
  changedFiles: Array<Pick<DiffFileCard, 'path' | 'isGenerated' | 'status'>> = [],
): ProjectStack[] {
  const codeFiles = changedFiles.filter((f) => !f.isGenerated && f.status !== 'D');
  const counts: Record<ProjectStack, number> = {
    jvm: 0,
    web: 0,
    python: 0,
    go: 0,
    rust: 0,
    cpp: 0,
    dotnet: 0,
  };
  for (const f of codeFiles) {
    const stack = detectFileStack(f.path);
    if (stack) counts[stack]++;
  }

  const markers = new Set<ProjectStack>();
  if (workspaceDir && existsSync(workspaceDir)) {
    if (
      existsSync(join(workspaceDir, 'pom.xml'))
      || existsSync(join(workspaceDir, 'build.gradle'))
      || existsSync(join(workspaceDir, 'build.gradle.kts'))
    ) {
      markers.add('jvm');
    }
    if (
      existsSync(join(workspaceDir, 'package.json'))
      || existsSync(join(workspaceDir, 'tsconfig.json'))
    ) {
      markers.add('web');
    }
    if (
      existsSync(join(workspaceDir, 'pyproject.toml'))
      || existsSync(join(workspaceDir, 'requirements.txt'))
      || existsSync(join(workspaceDir, 'setup.py'))
    ) {
      markers.add('python');
    }
    if (existsSync(join(workspaceDir, 'go.mod'))) markers.add('go');
    if (existsSync(join(workspaceDir, 'Cargo.toml'))) markers.add('rust');
    if (existsSync(join(workspaceDir, 'CMakeLists.txt'))) markers.add('cpp');
    try {
      const rootEntries = readdirSync(workspaceDir);
      if (rootEntries.some((name) => /\.(?:csproj|sln)$/i.test(name))) {
        markers.add('dotnet');
      }
    } catch {
      // ignore unreadable root
    }
  }

  const priorityOrder: ProjectStack[] = ['jvm', 'rust', 'cpp', 'dotnet', 'python', 'go', 'web'];
  const detected = priorityOrder.filter((stack) => markers.has(stack) || counts[stack] > 0);
  detected.sort((a, b) => {
    if (counts[b] !== counts[a]) return counts[b] - counts[a];
    const ma = markers.has(a) ? 1 : 0;
    const mb = markers.has(b) ? 1 : 0;
    if (mb !== ma) return mb - ma;
    return priorityOrder.indexOf(a) - priorityOrder.indexOf(b);
  });
  return detected;
}

export function recommendIdeForWorkspace(
  ides: Array<Pick<DetectedIde, 'id' | 'installed' | 'running'>>,
  workspaceDir: string,
  changedFiles: Array<Pick<DiffFileCard, 'path' | 'isGenerated' | 'status'>> = [],
  { openedWorkspacesByIde = null }: { openedWorkspacesByIde?: Map<string, string[]> | null } = {},
): string {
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

  const stacks = detectWorkspaceStacks(workspaceDir, changedFiles);
  const runningList = installed.filter((i) => i.running);
  if (runningList.length === 1 && isIdeSuitableForStacks(runningList[0].id, stacks)) {
    return runningList[0].id;
  }

  const pick = pickRecommendedIdeForStacks(installed, stacks);
  if (pick) return pick;
  if (runningList.length > 0) return runningList[0].id;
  return installed[0].id;
}

export function buildUrl(
  spec: { urlScheme?: string; family?: string },
  absFile: string,
  line: number,
  column: number,
): string {
  if (!spec.urlScheme) return '';
  const posixPath = String(absFile || '').replace(/\\/g, '/');
  const normalizedForUri = /^[A-Za-z]:\//.test(posixPath) ? `/${posixPath}` : posixPath;
  const encodedPath = encodeURIComponent(normalizedForUri)
    .replace(/%2F/g, '/')
    .replace(/^\/([A-Za-z])%3A\//i, '/$1:/');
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

export interface SpawnIdeResult {
  ok: boolean;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  detached?: boolean;
  error?: string;
  command?: string;
}

export async function openExternalUrl(url: string, cwd: string): Promise<SpawnIdeResult> {
  if (IS_MAC) {
    try {
      await execFileAsync('open', [url], { cwd, timeout: 5000 });
      return { ok: true, command: `open "${url}"` };
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string };
      return {
        ok: false,
        error: String(e?.stderr || e?.message || 'open failed').trim(),
        command: `open "${url}"`,
      };
    }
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

export function tokenizeCommand(template: string, vars: Record<string, string | number | undefined> = {}): string[] {
  const rawTokens: Array<{ raw: string; quoted: boolean }> = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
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

  const out: string[] = [];
  for (const tok of rawTokens) {
    const expanded = tok.raw.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ''));
    if (expanded.length > 0 || tok.quoted) {
      out.push(expanded);
    }
  }
  return out;
}

export function resolveSafeCwd(preferredDirs: string[] = []): string {
  for (const dir of preferredDirs) {
    if (dir && typeof dir === 'string' && existsSync(dir)) {
      return resolve(dir);
    }
  }
  return existsSync(HOME) ? HOME : tmpdir();
}

export type WindowsCmdInvocation =
  | {
      ok: true;
      bin: string;
      args: string[];
      verbatim: true;
    }
  | {
      ok: false;
      error: string;
    };

export function buildWindowsCmdInvocation(bin: string, args: string[]): WindowsCmdInvocation {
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

export function cleanIdeProcessError(
  stdoutBuf: string,
  stderrBuf: string,
  exitCode: number | null | undefined,
  signal: NodeJS.Signals | string | null | undefined,
): string {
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

export function spawnIdeCommand(bin: string, args: string[], cwd: string): Promise<SpawnIdeResult> {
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

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBuf.length < 4000) stdoutBuf += chunk.toString('utf-8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < 4000) stderrBuf += chunk.toString('utf-8');
    });

    const finish = (res: SpawnIdeResult): void => {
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
      (child.stdout as unknown as { unref?: () => void } | null)?.unref?.();
      child.stderr?.removeAllListeners('data');
      child.stderr?.resume();
      (child.stderr as unknown as { unref?: () => void } | null)?.unref?.();
      child.unref();
      finish({ ok: true, detached: true });
    }, 1500);
  });
}

export function formatCmd(bin: string, args: string[]): string {
  const q = (s: string): string => (/\s/.test(s) ? `"${s}"` : s);
  return [q(bin), ...args.map(q)].join(' ');
}

export interface JumpToIdeOptions {
  ide?: string;
  file?: string;
  line?: number | string;
  column?: number | string;
  workspace?: string;
  mode?: string;
  jetbrainsProjectArg?: string;
}

export async function jumpToIde({
  ide = 'vscode',
  file,
  line = 1,
  column = 1,
  workspace = '',
  mode = 'cli',
  jetbrainsProjectArg,
}: JumpToIdeOptions): Promise<JumpResult> {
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
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string };
      return {
        ok: false,
        error: e?.stderr?.trim() || e?.message || `无法通过 URL 协议打开 ${target.name}`,
        ide: target.id,
        ideName: target.name,
        mode: 'url',
        command: url,
      };
    }
  }

  const args: string[] = [];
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
