import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DetectedIde } from '../shared/types.ts';
import { canonicalizePath, isStrictSubpath } from './path-safety.ts';

const execFileAsync = promisify(execFile);
const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const HOME = homedir();
const LOCAL_APP_DATA = process.env.LOCALAPPDATA || join(HOME, 'AppData', 'Local');
const OPEN_WS_CACHE_TTL_MS = 4_000;

interface OpenWsCacheEntry {
  ts: number;
  runningSig: string;
  map: Map<string, string[]>;
}

let openWsCache: OpenWsCacheEntry | null = null;

export function invalidateOpenWorkspaceCache(): void {
  openWsCache = null;
}

const JETBRAINS_CONFIG_PREFIXES: Record<string, string[]> = {
  idea: ['IntelliJIdea', 'IdeaIC'],
  webstorm: ['WebStorm'],
  pycharm: ['PyCharm', 'PyCharmCE'],
  goland: ['GoLand'],
  clion: ['CLion'],
  rustrover: ['RustRover'],
  rider: ['Rider'],
};

const VSCODE_APP_DATA_DIRS: Record<string, string> = {
  vscode: 'Code',
  cursor: 'Cursor',
  windsurf: 'Windsurf',
};

function decodeXmlEntities(str: string): string {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function fileUriToLocalPath(rawUri: string): string {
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

export function parseJetBrainsRecentProjectsXml(xmlContent: string, homeDir = HOME): string[] {
  const opened: string[] = [];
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

interface VsCodeWindowEntry {
  folder?: string;
  workspace?: string;
  workspaceIdentifier?: { configPath?: string };
}

interface VsCodeStoragePayload {
  windowsState?: {
    lastActiveWindow?: VsCodeWindowEntry;
    openedWindows?: VsCodeWindowEntry[];
  };
}

export function parseVsCodeStorageJson(
  rawJson: string | VsCodeStoragePayload,
  { readFile = null }: { readFile?: ((fp: string) => string) | null } = {},
): string[] {
  let parsed: VsCodeStoragePayload | null = null;
  try {
    parsed = typeof rawJson === 'string' ? (JSON.parse(rawJson) as VsCodeStoragePayload) : rawJson;
  } catch {
    return [];
  }
  const ws = parsed?.windowsState;
  if (!ws || typeof ws !== 'object') return [];
  const windows: VsCodeWindowEntry[] = [];
  if (ws.lastActiveWindow && typeof ws.lastActiveWindow === 'object') windows.push(ws.lastActiveWindow);
  if (Array.isArray(ws.openedWindows)) {
    for (const w of ws.openedWindows) {
      if (w && typeof w === 'object') windows.push(w);
    }
  }
  const out: string[] = [];
  for (const w of windows) {
    if (typeof w.folder === 'string' && w.folder) {
      const p = fileUriToLocalPath(w.folder);
      if (p) out.push(canonicalizePath(p));
    }
    const cfgUri = w.workspaceIdentifier?.configPath || (typeof w.workspace === 'string' ? w.workspace : '');
    if (cfgUri) {
      const cfgPath = fileUriToLocalPath(cfgUri);
      if (cfgPath) {
        const reader = readFile || ((fp: string) => (existsSync(fp) ? readFileSync(fp, 'utf-8') : ''));
        try {
          const wsRaw = reader(cfgPath);
          const wsObj = wsRaw ? (JSON.parse(wsRaw) as { folders?: Array<{ path?: string }> }) : null;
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

function getJetBrainsConfigRoots(): string[] {
  if (IS_MAC) return [join(HOME, 'Library/Application Support/JetBrains')];
  if (IS_WIN) {
    const appData = process.env.APPDATA || join(HOME, 'AppData', 'Roaming');
    return [join(appData, 'JetBrains')];
  }
  const xdg = process.env.XDG_CONFIG_HOME || join(HOME, '.config');
  return [join(xdg, 'JetBrains')];
}

function readJetBrainsOpenedProjects(ideId: string): string[] {
  const prefixes = JETBRAINS_CONFIG_PREFIXES[ideId];
  if (!prefixes?.length) return [];
  let latestXmlPath = '';
  let latestMtime = 0;

  for (const root of getJetBrainsConfigRoots()) {
    if (!existsSync(root)) continue;
    let entries: string[];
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

function readVsCodeOpenedProjects(ideId: string): string[] {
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

async function readZedOpenedProjects(): Promise<string[]> {
  const candidates = IS_MAC
    ? [join(HOME, 'Library/Application Support/Zed/db/0-stable/db.sqlite')]
    : (IS_WIN
        ? [join(LOCAL_APP_DATA, 'Zed', 'db', '0-stable', 'db.sqlite')]
        : [join(process.env.XDG_DATA_HOME || join(HOME, '.local/share'), 'zed/db/0-stable/db.sqlite')]);

  const dbPath = candidates.find((p) => existsSync(p));
  if (!dbPath) return [];

  const sql = `SELECT paths FROM workspaces WHERE session_id = (SELECT session_id FROM workspaces WHERE session_id IS NOT NULL AND window_id IS NOT NULL ORDER BY timestamp DESC LIMIT 1) AND window_id IS NOT NULL ORDER BY timestamp DESC;`;
  try {
    const { stdout } = await execFileAsync('sqlite3', ['-batch', '-list', '-noheader', '-readonly', dbPath, sql], {
      timeout: 1500,
      maxBuffer: 2 * 1024 * 1024,
    });
    const paths: string[] = [];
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
export async function detectOpenWorkspacesByIde(
  ides: DetectedIde[] = [],
  { forceRefresh = false }: { forceRefresh?: boolean } = {},
): Promise<Map<string, string[]>> {
  const runningIds = (ides || []).filter((i) => i.installed && i.running).map((i) => i.id);
  const runningSig = runningIds.join(',');
  const now = Date.now();
  if (!forceRefresh && openWsCache && openWsCache.runningSig === runningSig && (now - openWsCache.ts) < OPEN_WS_CACHE_TTL_MS) {
    return openWsCache.map;
  }

  const map = new Map<string, string[]>();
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

export interface WorkspaceOpenMatchScore {
  score: number;
  specificity: number;
}

export function scoreWorkspaceOpenMatch(workspaceDir: string, openedPaths: string[] = []): WorkspaceOpenMatchScore {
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

export interface OpenedIdeMatch {
  ideId: string;
  score: number;
  matchedIds: string[];
}

export function matchOpenedIdeForWorkspace(
  ides: Array<Pick<DetectedIde, 'id' | 'installed' | 'running'>> = [],
  workspaceDir = '',
  openedWorkspacesByIde: Map<string, string[]> | null = null,
  savedIdeId = '',
): OpenedIdeMatch | null {
  if (!workspaceDir || !openedWorkspacesByIde || typeof openedWorkspacesByIde.get !== 'function') {
    return null;
  }
  const candidates: Array<{ ideId: string; score: number; specificity: number }> = [];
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
