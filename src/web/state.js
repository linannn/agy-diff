import { createTranslator, resolveUiLang } from './i18n.js';

export const POLL_ACTIVE_MS = 2500;
export const POLL_HIDDEN_MS = 15000;

export const CUSTOM_IDE_PRESETS = {
  cursor: {
    name: 'Cursor',
    jumpCmd: 'cursor --goto "{{filename}}:{{line}}:{{column}}"',
    diffCmd: 'cursor --diff "{{oldFile}}" "{{newFile}}"',
  },
  windsurf: {
    name: 'Windsurf',
    jumpCmd: 'windsurf --goto "{{filename}}:{{line}}:{{column}}"',
    diffCmd: 'windsurf --diff "{{oldFile}}" "{{newFile}}"',
  },
  sublime: {
    name: 'Sublime',
    jumpCmd: 'subl "{{filename}}:{{line}}:{{column}}"',
    diffCmd: '',
  },
  neovide: {
    name: 'Neovide',
    jumpCmd: 'neovide +"call cursor({{line}},{{column}})" "{{filename}}"',
    diffCmd: 'neovide -d "{{oldFile}}" "{{newFile}}"',
  },
};

export const IS_MAC_UI = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');

export const ALL_EDITOR_DEFS = [
  { id: 'vscode', label: 'VS Code', fallbackPlaceholder: 'code' },
  { id: 'cursor', label: 'Cursor', fallbackPlaceholder: 'cursor' },
  { id: 'windsurf', label: 'Windsurf', fallbackPlaceholder: 'windsurf' },
  { id: 'zed', label: 'Zed', fallbackPlaceholder: 'zed' },
  { id: 'idea', label: 'IntelliJ IDEA', fallbackPlaceholder: 'idea' },
  { id: 'webstorm', label: 'WebStorm', fallbackPlaceholder: 'webstorm' },
  { id: 'pycharm', label: 'PyCharm', fallbackPlaceholder: 'pycharm' },
  { id: 'goland', label: 'GoLand', fallbackPlaceholder: 'goland' },
  { id: 'clion', label: 'CLion', fallbackPlaceholder: 'clion' },
  { id: 'rustrover', label: 'RustRover', fallbackPlaceholder: 'rustrover' },
  { id: 'rider', label: 'Rider', fallbackPlaceholder: 'rider' },
  { id: 'sublime', label: 'Sublime Text', fallbackPlaceholder: 'subl' },
];

export const runtime = {
  mounted: false,
  loadSeq: 0,
  cacheGen: 0,
  toastTimer: null,
  filterDebounceTimer: null,
  dockHideTimer: null,
  dockLastScrollY: 0,
  dockHovered: false,
  dockFocused: false,
  imeComposing: false,
  renderCtx: { scopeInfo: null, fileByPath: new Map() },
};

export const state = {
  workspace: '',
  clientWorkspace: '',
  extraClientWorkspaces: [],
  anchorWorkspace: '',
  lastConvId: '',
  manualTargetByConv: new Map(), // convKey -> targetRootPath
  lastTargetByGroup: new Map(), // projectGroupId -> last viewed targetRootPath
  lastOpenedByIdeByWs: new Map(), // workspace -> last detected openedByIde
  selectedIde: '',
  savedIde: '',
  mode: 'cli',
  jetbrainsProjectArg: 'auto',
  uiLang: 'auto', // 'auto' | 'zh' | 'en'
  autoRefresh: true,
  scope: 'auto', // 'auto' | 'turn' | 'session' | 'git'
  selectedTurn: null,
  viewMode: 'diff', // 'diff' | 'outline'
  hideNoise: true,
  filterQuery: '',
  showSettings: false,
  showCliOverrides: false,
  settingsDraft: null,
  storageStats: null,
  storageLoading: false,
  storageCleaning: false,
  showWsEditor: false,
  loading: false,
  etag: '',
  data: null,
  collapsedByUser: new Set(),
  expandedByUser: new Set(),
  openOutlines: new Set(),
  fileDiffCache: new Map(), // `${scope}:${turn}:${relPath}` -> diff payload
  toast: null,
  commentTarget: null, // { rowKey, absPath, relPath, line, label, codeLine }
  rewindConfirm: null, // { scope, turnNumber, relPath, fileName, absPath, fileCount, hasExactSnapshot }
  rewindBusy: false,
  openImpacts: new Set(), // impactKey -> open drawer
  impactCache: new Map(), // impactKey -> { loading, error, data, showImports }
};

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

export function activeLang() {
  const pref = state.showSettings && state.settingsDraft ? state.settingsDraft.uiLang : state.uiLang;
  return resolveUiLang(pref || 'auto');
}

export function t(key, vars) {
  return createTranslator(activeLang())(key, vars);
}

export function syncDocLang() {
  const lang = activeLang();
  const attr = lang === 'zh' ? 'zh-CN' : 'en';
  if (document.documentElement.lang !== attr) {
    document.documentElement.lang = attr;
  }
  const filterInput = document.getElementById('filter-input');
  if (filterInput) {
    const ph = t('filterPlaceholder');
    if (filterInput.placeholder !== ph) filterInput.placeholder = ph;
  }
}

export function uriToPath(uri) {
  const str = String(uri || '');
  if (str.startsWith('file://')) {
    try {
      const u = new URL(str);
      const decodedPath = decodeURIComponent(u.pathname || '');
      if (u.hostname && u.hostname.toLowerCase() !== 'localhost') {
        return `//${u.hostname}${decodedPath}`;
      }
      return /^\/[A-Za-z]:\//.test(decodedPath) ? decodedPath.slice(1) : decodedPath;
    } catch {
      // fallback below
    }
  }
  const raw = str.replace(/^file:\/\//, '');
  try {
    const decoded = decodeURIComponent(raw);
    return /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
  } catch {
    return raw;
  }
}

export function pathToFileUri(absPath) {
  const posix = String(absPath || '').replace(/\\/g, '/');
  // Handle Windows UNC paths (`//server/share/...` -> `file://server/share/...`) cleanly
  if (posix.startsWith('//') && !posix.startsWith('///')) {
    const encodedUnc = encodeURIComponent(posix.slice(2)).replace(/%2F/g, '/').replace(/%3A/gi, ':');
    return `file://${encodedUnc}`;
  }
  const prefixed = /^[A-Za-z]:\//.test(posix) ? `/${posix}` : posix;
  const encoded = encodeURIComponent(prefixed).replace(/%2F/g, '/').replace(/%3A/gi, ':');
  return `file://${encoded}`;
}

export function joinWorkspacePath(ws, rel) {
  const cleanWs = String(ws || '').replace(/[\\/]+$/, '');
  const cleanRel = String(rel || '').replace(/^[\\/]+/, '');
  if (!cleanWs) return cleanRel;
  return `${cleanWs}/${cleanRel}`;
}

export function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) {
    const kb = n / 1024;
    return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  const mb = n / (1024 * 1024);
  return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

export function splitPathParts(relPath) {
  const normalized = String(relPath || '').replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  if (idx < 0) return { dir: '', name: normalized };
  return { dir: normalized.slice(0, idx), name: normalized.slice(idx + 1) };
}

export function compactDir(dir) {
  if (!dir || dir.length <= 22) return dir;
  const parts = dir.split('/').filter(Boolean);
  if (parts.length <= 2) return dir;
  return `${parts[0]}/…/${parts[parts.length - 1]}`;
}

export function formatStatusBadge(status) {
  const s = String(status || 'M').trim();
  if (s === '??') return { letter: 'U', cls: 'status-U', tip: t('statusU') };
  if (s.includes('D')) return { letter: 'D', cls: 'status-D', tip: t('statusD') };
  if (s.includes('R')) return { letter: 'R', cls: 'status-R', tip: t('statusR') };
  if (s.includes('A')) return { letter: 'A', cls: 'status-A', tip: t('statusA') };
  return { letter: 'M', cls: 'status-M', tip: t('statusM') };
}

export function makeImpactKey(relPath, symName, line) {
  return `${relPath}::${symName}::${line || 0}`;
}

function applyTheme(nextTheme) {
  if (document.documentElement.dataset.theme !== nextTheme) {
    document.documentElement.dataset.theme = nextTheme;
  }
}

function resolveColorToRgb(cssColor) {
  if (!cssColor || cssColor === 'transparent') return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = cssColor;
      ctx.fillRect(0, 0, 1, 1);
      const data = ctx.getImageData(0, 0, 1, 1).data;
      // Transparent background (alpha === 0) must NOT be misread as black (#000)
      if (data[3] === 0) return null;
      return [data[0] / 255, data[1] / 255, data[2] / 255];
    }
  } catch {
    // fallback below
  }
  if (/rgba\([^)]*,\s*0(?:\.0+)?\s*\)/i.test(cssColor)) return null;
  const nums = (String(cssColor || '').match(/[\d.]+/g) || []).map(Number);
  if (nums.length < 3) return null;
  const scale = String(cssColor).startsWith('color(') ? 1 : 255;
  return nums.slice(0, 3).map((v) => v / scale);
}

export function initThemeSync() {
  const syncScheme = () => {
    const prefersDark = Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    const rawBg = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
    if (!rawBg) {
      applyTheme(prefersDark ? 'dark' : 'light');
      return;
    }
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background)';
    document.documentElement.appendChild(probe);
    const computed = getComputedStyle(probe).color;
    probe.remove();
    const rgb = resolveColorToRgb(computed);
    if (!rgb) {
      applyTheme(prefersDark ? 'dark' : 'light');
      return;
    }
    const [r, g, b] = rgb;
    const lum = 0.2126 * r + 0.7152 * g + 0.722 * b;
    applyTheme(lum < 0.5 ? 'dark' : 'light');
  };
  syncScheme();
  new MutationObserver(syncScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'class', 'data-theme'],
  });
  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncScheme);
  } catch {
    // ignore older matchMedia
  }
}

export function sidecarFetch(url, opts) {
  const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  return f(url, opts);
}

export async function apiGet(path) {
  const res = await sidecarFetch(path, { method: 'GET' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function apiPost(path, body) {
  const res = await sidecarFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export function isUserTyping() {
  const el = document.activeElement;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export function hasActiveSelection() {
  try {
    return Boolean(window.getSelection && window.getSelection().toString().trim());
  } catch {
    return false;
  }
}

export function canBackgroundRefresh() {
  return state.autoRefresh
    && !state.showSettings
    && !state.showWsEditor
    && !state.commentTarget
    && !state.rewindConfirm
    && !state.rewindBusy
    && !runtime.imeComposing
    && !isUserTyping()
    && !hasActiveSelection();
}

export function ensureValidSelectedIde(ides, recommendedIde) {
  if (!Array.isArray(ides) || ides.length === 0) return;
  const valid = ides.some((i) => i.id === state.selectedIde && i.installed);
  if (!valid) {
    const recValid = Boolean(recommendedIde && ides.some((i) => i.id === recommendedIde && i.installed));
    state.selectedIde = recValid ? recommendedIde : (ides.find((i) => i.installed)?.id || 'vscode');
  }
}

export function effectiveScope() {
  if (state.scope !== 'auto') return state.scope;
  if (state.data?.turnView?.hasTurns) return 'turn';
  return 'git';
}

export function activeConvId() {
  return window.sidecar?.conversationId || new URLSearchParams(location.search).get('conversationId') || '';
}

export function activeTurnNumber() {
  return state.selectedTurn || state.data?.turnView?.selectedTurn?.turnNumber || null;
}

export function cardKey(scope, relPath) {
  const turnTag = scope === 'turn' ? String(activeTurnNumber() || 'latest') : '0';
  return `${scope}:${turnTag}:${relPath}`;
}

export function isFileExpanded(scope, f) {
  if (state.viewMode === 'outline') {
    return state.expandedByUser.has(cardKey(scope, f.path));
  }
  const key = cardKey(scope, f.path);
  if (state.collapsedByUser.has(key)) return false;
  if (state.expandedByUser.has(key)) return true;
  return Boolean(f.previewDiff && !f.isGenerated && !f.isDeleted);
}

export function getCachedDiff(scope, f) {
  const key = cardKey(scope, f.path);
  const fetched = state.fileDiffCache.get(key);
  if (fetched) return fetched;
  if (f.previewDiff) return f.previewDiff;
  return null;
}

export function getActiveScopeInfo() {
  const scope = effectiveScope();
  if (scope === 'turn') {
    const tv = state.data?.turnView || { files: [], totalAdded: 0, totalRemoved: 0, totalFiles: 0 };
    return {
      scope,
      allFiles: tv.files || [],
      totalAdded: tv.totalAdded || 0,
      totalRemoved: tv.totalRemoved || 0,
      hiddenNoiseCount: 0,
      emptyText: t('emptyTurn'),
    };
  }
  if (scope === 'session') {
    const sv = state.data?.sessionView || { files: [], totalAdded: 0, totalRemoved: 0, totalFiles: 0 };
    return {
      scope,
      allFiles: sv.files || [],
      totalAdded: sv.totalAdded || 0,
      totalRemoved: sv.totalRemoved || 0,
      hiddenNoiseCount: 0,
      emptyText: t('emptySession'),
    };
  }
  const diff = state.data?.diff || { files: [], totalAdded: 0, totalRemoved: 0, hiddenNoiseCount: 0 };
  return {
    scope: 'git',
    allFiles: diff.files || [],
    totalAdded: diff.totalAdded || 0,
    totalRemoved: diff.totalRemoved || 0,
    hiddenNoiseCount: diff.hiddenNoiseCount || 0,
    emptyText: diff?.ok === false
      ? diff.error
      : t('emptyGit'),
  };
}

export function getFilteredFiles(scopeInfo) {
  const q = state.filterQuery.trim().toLowerCase();
  const diff = state.data?.diff;
  const applyHideNoise = scopeInfo.scope === 'git' && state.hideNoise && !q && (diff?.codeFilesCount || 0) > 0;
  return scopeInfo.allFiles.filter((f) => {
    if (applyHideNoise && (f.isGenerated || f.isDeleted)) return false;
    if (!q) return true;
    if (f.path.toLowerCase().includes(q)) return true;
    return (f.methods || []).some((m) =>
      m.name.toLowerCase().includes(q)
      || (m.className || '').toLowerCase().includes(q)
      || (m.params || '').toLowerCase().includes(q),
    );
  });
}
