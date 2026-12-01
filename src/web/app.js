import { createTranslator, resolveUiLang } from './i18n.js';

(() => {
  const POLL_ACTIVE_MS = 2500;
  const POLL_HIDDEN_MS = 15000;

  const CUSTOM_IDE_PRESETS = {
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

  let mounted = false;
  let loadSeq = 0;
  let cacheGen = 0;
  let toastTimer = null;
  let filterDebounceTimer = null;
  let dockHideTimer = null;
  let dockLastScrollY = 0;
  let dockHovered = false;
  let dockFocused = false;
  let imeComposing = false;
  let renderCtx = { scopeInfo: null, fileByPath: new Map() };
  const IS_MAC_UI = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');

  const ALL_EDITOR_DEFS = [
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

  const state = {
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

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  function activeLang() {
    const pref = state.showSettings && state.settingsDraft ? state.settingsDraft.uiLang : state.uiLang;
    return resolveUiLang(pref || 'auto');
  }

  function t(key, vars) {
    return createTranslator(activeLang())(key, vars);
  }

  function syncDocLang() {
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

  function uriToPath(uri) {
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

  function pathToFileUri(absPath) {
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

  function joinWorkspacePath(ws, rel) {
    const cleanWs = String(ws || '').replace(/[\\/]+$/, '');
    const cleanRel = String(rel || '').replace(/^[\\/]+/, '');
    if (!cleanWs) return cleanRel;
    return `${cleanWs}/${cleanRel}`;
  }

  function showFatalOrToast(prefix, errLike) {
    const msg = errLike && errLike.message ? errLike.message : String(errLike || 'Unknown error');
    if (!mounted) {
      const rootEl = document.getElementById('root');
      if (rootEl) {
        rootEl.textContent = '';
        const pre = document.createElement('pre');
        pre.className = 'boot-error';
        pre.textContent = `${prefix}: ${msg}`;
        rootEl.appendChild(pre);
      }
      return;
    }
    showToast({ ok: false, text: `${prefix}: ${msg}`, cmd: '' });
  }

  window.addEventListener('error', (e) => {
    showFatalOrToast('Runtime Error', e?.error || e?.message || e);
  });
  window.addEventListener('unhandledrejection', (e) => {
    showFatalOrToast('Unhandled Error', e?.reason || e);
  });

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

  function syncScheme() {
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
  }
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

  function sidecarFetch(url, opts) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    return f(url, opts);
  }

  async function apiGet(path) {
    const res = await sidecarFetch(path, { method: 'GET' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function apiPost(path, body) {
    const res = await sidecarFetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  function renderToast() {
    const host = document.getElementById('toast-host');
    if (!host) return;
    if (!state.toast) {
      host.innerHTML = '';
      return;
    }
    const actions = Array.isArray(state.toast.actions) ? state.toast.actions : [];
    const actionsHtml = actions.length
      ? `<div class="toast-actions">${actions.map((a, idx) => `<button class="toast-action-btn ${a.primary ? 'primary' : ''}" data-toast-action="${idx}">${esc(a.label)}</button>`).join('')}</div>`
      : '';
    const cmdHtml = !state.toast.ok && state.toast.cmd
      ? `<details class="toast-details"><summary>${esc(t('toastCmdDetails'))}</summary><code title="${esc(state.toast.cmd)}">${esc(state.toast.cmd)}</code></details>`
      : '';
    host.innerHTML = `<div class="toast ${state.toast.ok ? 'ok' : 'err'}">
      <div class="toast-body">
        <div>${esc(state.toast.text)}</div>
        ${cmdHtml}
        ${actionsHtml}
      </div>
      <button class="toast-close" id="btn-toast-close" title="${esc(t('closeTip'))}">×</button>
    </div>`;
    host.querySelector('#btn-toast-close')?.addEventListener('click', () => {
      clearTimeout(toastTimer);
      state.toast = null;
      renderToast();
      if (state.data?.rewindInfo?.lastUndo) renderFiles();
    });
    host.querySelectorAll('[data-toast-action]').forEach((btnEl) => {
      btnEl.addEventListener('click', () => {
        const idx = Number(btnEl.getAttribute('data-toast-action'));
        const action = actions[idx];
        if (action && typeof action.onClick === 'function') action.onClick();
      });
    });
  }

  function showToast(toast, { autoHideMs = 0 } = {}) {
    clearTimeout(toastTimer);
    state.toast = toast;
    renderToast();
    if (autoHideMs > 0) {
      toastTimer = setTimeout(() => {
        state.toast = null;
        renderToast();
        if (state.data?.rewindInfo?.lastUndo) renderFiles();
      }, autoHideMs);
    }
  }

  function isUserTyping() {
    const el = document.activeElement;
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }

  function hasActiveSelection() {
    try {
      return Boolean(window.getSelection && window.getSelection().toString().trim());
    } catch {
      return false;
    }
  }

  function canBackgroundRefresh() {
    return state.autoRefresh
      && !state.showSettings
      && !state.showWsEditor
      && !state.commentTarget
      && !state.rewindConfirm
      && !state.rewindBusy
      && !imeComposing
      && !isUserTyping()
      && !hasActiveSelection();
  }

  function ensureValidSelectedIde(ides, recommendedIde) {
    if (!Array.isArray(ides) || ides.length === 0) return;
    const valid = ides.some((i) => i.id === state.selectedIde && i.installed);
    if (!valid) {
      const recValid = Boolean(recommendedIde && ides.some((i) => i.id === recommendedIde && i.installed));
      state.selectedIde = recValid ? recommendedIde : (ides.find((i) => i.installed)?.id || 'vscode');
    }
  }

  function openSettingsDrawer() {
    const prefs = state.data?.prefs || {};
    const cliPaths = { ...(prefs.customCliPaths || {}) };
    state.settingsDraft = {
      defaultMode: prefs.defaultMode || state.mode || 'cli',
      jetbrainsProjectArg: prefs.jetbrainsProjectArg || state.jetbrainsProjectArg || 'auto',
      uiLang: prefs.uiLang || state.uiLang || 'auto',
      maxStorageMb: Number(prefs.maxStorageMb) || 64,
      customCliPaths: cliPaths,
      customIde: {
        enabled: Boolean(prefs.customIde?.enabled),
        name: prefs.customIde?.name || t('customIdeDefaultName'),
        jumpCmd: prefs.customIde?.jumpCmd || '',
        diffCmd: prefs.customIde?.diffCmd || '',
      },
    };
    state.showCliOverrides = Object.values(cliPaths).some((v) => Boolean(String(v || '').trim()));
    state.commentTarget = null;
    state.showSettings = true;
    renderChrome();
    fetchStorageStats();
  }

  function formatBytes(bytes) {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) {
      const kb = n / 1024;
      return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`;
    }
    const mb = n / (1024 * 1024);
    return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1)} MB`;
  }

  async function fetchStorageStats() {
    if (state.storageLoading) return;
    state.storageLoading = true;
    try {
      const res = await apiGet('/api/storage');
      if (res && res.ok) state.storageStats = res;
    } catch {
      // ignore
    } finally {
      state.storageLoading = false;
      if (state.showSettings) renderChrome();
    }
  }

  async function triggerStorageClean() {
    if (state.storageCleaning) return;
    state.storageCleaning = true;
    renderChrome();
    try {
      const res = await apiPost('/api/storage-clean', {});
      state.storageCleaning = false;
      if (res && res.ok) {
        if (res.stats) state.storageStats = res.stats;
        const msg = res.freedBytes > 0
          ? t('toastStorageCleaned', { freed: formatBytes(res.freedBytes) })
          : t('toastStorageCleanEmpty', { after: formatBytes(res.afterBytes || 0) });
        showToast({ ok: true, text: msg, cmd: '' }, { autoHideMs: 4000 });
        state.etag = '';
        await loadDiff({ force: true });
      } else {
        showToast({ ok: false, text: t('toastStorageCleanErr', { err: res?.error || t('unknownErr') }), cmd: '' });
        renderChrome();
      }
    } catch (err) {
      state.storageCleaning = false;
      showToast({ ok: false, text: t('toastStorageCleanErr', { err: err?.message || err }), cmd: '' });
      renderChrome();
    }
  }

  function effectiveScope() {
    if (state.scope !== 'auto') return state.scope;
    if (state.data?.turnView?.hasTurns) return 'turn';
    return 'git';
  }

  function activeConvId() {
    return window.sidecar?.conversationId || new URLSearchParams(location.search).get('conversationId') || '';
  }

  function convTargetKey() {
    return activeConvId() || '__default__';
  }

  function activeTurnNumber() {
    return state.selectedTurn || state.data?.turnView?.selectedTurn?.turnNumber || null;
  }

  function cardKey(scope, relPath) {
    const turnTag = scope === 'turn' ? String(activeTurnNumber() || 'latest') : '0';
    return `${scope}:${turnTag}:${relPath}`;
  }

  function isFileExpanded(scope, f) {
    if (state.viewMode === 'outline') {
      return state.expandedByUser.has(cardKey(scope, f.path));
    }
    const key = cardKey(scope, f.path);
    if (state.collapsedByUser.has(key)) return false;
    if (state.expandedByUser.has(key)) return true;
    return Boolean(f.previewDiff && !f.isGenerated && !f.isDeleted);
  }

  function getCachedDiff(scope, f) {
    const key = cardKey(scope, f.path);
    const fetched = state.fileDiffCache.get(key);
    if (fetched) return fetched;
    if (f.previewDiff) return f.previewDiff;
    return null;
  }

  async function fetchSingleFileDiff(scope, relPath, { full = false, oldPath = '' } = {}) {
    if (!state.workspace || !relPath) return;
    const reqWorkspace = state.workspace;
    const reqGen = cacheGen;
    const turnNum = scope === 'turn' ? activeTurnNumber() : null;
    const key = `${scope}:${scope === 'turn' ? String(turnNum || 'latest') : '0'}:${relPath}`;
    const convId = window.sidecar?.conversationId || new URLSearchParams(location.search).get('conversationId') || '';

    const prevEntry = state.fileDiffCache.get(key)
      || renderCtx.fileByPath.get(relPath)?.previewDiff
      || null;
    const hasExistingHunks = Boolean(prevEntry?.hunks?.length);

    state.fileDiffCache.set(key, {
      ...(prevEntry || {}),
      loading: !hasExistingHunks,
      loadingFull: hasExistingHunks && full,
      error: '',
    });
    renderFiles();

    try {
      const qs = new URLSearchParams({
        workspace: reqWorkspace,
        path: relPath,
        scope,
        ...(oldPath ? { oldPath } : {}),
        ...(convId ? { conversationId: convId } : {}),
        ...(turnNum ? { turn: String(turnNum) } : {}),
        ...(full ? { full: '1' } : {}),
      });
      const res = await apiGet(`/api/file-diff?${qs.toString()}`);
      if (state.workspace !== reqWorkspace || reqGen !== cacheGen) return;
      state.fileDiffCache.set(key, {
        loading: false,
        loadingFull: false,
        error: res.ok ? '' : (res.error || t('loadFailed')),
        hunks: res.hunks || [],
        truncated: Boolean(res.truncated),
        omittedLines: res.omittedLines || 0,
        totalLines: res.totalLines || 0,
        reason: res.reason || '',
      });
    } catch (err) {
      if (state.workspace !== reqWorkspace || reqGen !== cacheGen) return;
      state.fileDiffCache.set(key, {
        ...(prevEntry || {}),
        loading: false,
        loadingFull: false,
        error: err?.message || t('loadFailed'),
        hunks: prevEntry?.hunks || [],
      });
    }
    renderFiles();
  }

  async function toggleFileDiff(scope, f) {
    const key = cardKey(scope, f.path);
    const currentlyOpen = isFileExpanded(scope, f);
    if (currentlyOpen) {
      state.expandedByUser.delete(key);
      state.collapsedByUser.add(key);
      if (state.commentTarget && state.commentTarget.absPath === f.absPath) {
        state.commentTarget = null;
      }
      renderFiles();
      return;
    }
    state.collapsedByUser.delete(key);
    state.expandedByUser.add(key);
    if (!getCachedDiff(scope, f)) {
      await fetchSingleFileDiff(scope, f.path, { full: false, oldPath: f.oldPath || '' });
    } else {
      renderFiles();
    }
  }

  async function loadDiff({ targetOverride, anchorOverride, force = false } = {}) {
    const seq = ++loadSeq;
    const convId = activeConvId();
    const cKey = convId || '__default__';
    if (convId !== state.lastConvId) {
      state.lastConvId = convId;
      state.lastTargetByGroup.clear();
      state.selectedTurn = null;
      state.rewindConfirm = null;
      state.commentTarget = null;
      state.etag = '';
    }
    if (anchorOverride !== undefined && anchorOverride) {
      state.clientWorkspace = anchorOverride;
      state.anchorWorkspace = anchorOverride;
    }
    if (targetOverride !== undefined) {
      if (targetOverride) state.manualTargetByConv.set(cKey, targetOverride);
      else state.manualTargetByConv.delete(cKey);
    }
    const manualTarget = state.manualTargetByConv.get(cKey) || '';
    const anchor = state.clientWorkspace || state.anchorWorkspace || '';
    const switchingTarget = (targetOverride !== undefined && targetOverride !== state.workspace)
      || (anchorOverride !== undefined && anchorOverride !== state.workspace);
    if (switchingTarget) {
      state.selectedTurn = null;
      state.rewindConfirm = null;
      state.etag = '';
    }
    if (force) {
      state.loading = true;
      render();
    }
    try {
      const qs = new URLSearchParams();
      if (anchor) qs.set('anchor', anchor);
      if (state.extraClientWorkspaces.length > 0) {
        qs.set('extraAnchors', JSON.stringify(state.extraClientWorkspaces));
      }
      if (manualTarget) qs.set('target', manualTarget);
      if (!anchor && !manualTarget && state.workspace) qs.set('anchor', state.workspace);
      if (convId) qs.set('conversationId', convId);
      if (state.selectedTurn) qs.set('turn', String(state.selectedTurn));
      if (!force && state.etag && targetOverride === undefined && anchorOverride === undefined) {
        qs.set('etag', state.etag);
      }
      const res = await apiGet(`/api/diff?${qs.toString()}`);
      if (seq !== loadSeq) return;

      state.loading = false;
      if (res.unchanged) {
        state.etag = res.etag || state.etag;
        if (force) render();
        return;
      }

      const prevWorkspace = state.workspace;
      const prevDiffEtag = state.data?.diff?.etag || '';
      const prevTurnEtag = state.data?.turnView?.etag || '';
      state.data = res;
      state.etag = res.etag || '';
      state.anchorWorkspace = res.anchorWorkspace || anchor || res.workspace || '';
      state.workspace = res.workspace || manualTarget || anchor || '';
      if (res.activeProjectGroupId && state.workspace) {
        state.lastTargetByGroup.set(res.activeProjectGroupId, state.workspace);
      }
      if (manualTarget && res.workspace !== manualTarget && !(res.targets || []).some((t) => t.root === manualTarget) && res.diff?.ok !== false) {
        state.manualTargetByConv.delete(cKey);
      }
      state.savedIde = res.savedIde || '';
      if (res.prefs) {
        state.mode = res.prefs.defaultMode || 'cli';
        state.jetbrainsProjectArg = res.prefs.jetbrainsProjectArg || 'auto';
        state.uiLang = res.prefs.uiLang || 'auto';
        state.autoRefresh = res.prefs.autoRefresh !== false;
      }
      const prevOpenedByIde = state.lastOpenedByIdeByWs.get(state.workspace) || '';
      const nextOpenedByIde = res.openedByIde || '';
      if (state.workspace) state.lastOpenedByIdeByWs.set(state.workspace, nextOpenedByIde);

      if (!state.selectedIde || prevWorkspace !== state.workspace) {
        state.selectedIde = res.recommendedIde || 'vscode';
      } else if (nextOpenedByIde && nextOpenedByIde !== prevOpenedByIde) {
        // Folder was newly opened in a running IDE -> auto-follow that IDE
        state.selectedIde = nextOpenedByIde;
      }
      ensureValidSelectedIde(res.ides || [], res.recommendedIde);

      const needCacheReset = prevWorkspace !== state.workspace
        || prevDiffEtag !== res.diff?.etag
        || prevTurnEtag !== res.turnView?.etag;

      if (needCacheReset) {
        cacheGen++;
        state.fileDiffCache.clear();
        state.impactCache.clear();
        state.openImpacts.clear();
        state.rewindConfirm = null;
        if (prevWorkspace !== state.workspace) {
          state.selectedTurn = null;
          state.collapsedByUser.clear();
          state.expandedByUser.clear();
          state.openOutlines.clear();
          state.commentTarget = null;
        }
      }
      render();

      // Re-fetch any user-expanded non-inline files so they NEVER get trapped on "加载代码 Diff 中…"
      if (needCacheReset && prevWorkspace === state.workspace) {
        const active = getActiveScopeInfo();
        const toRefetch = active.allFiles.filter((f) => isFileExpanded(active.scope, f) && !getCachedDiff(active.scope, f));
        for (const f of toRefetch.slice(0, 4)) {
          fetchSingleFileDiff(active.scope, f.path, { full: false, oldPath: f.oldPath || '' });
        }
      }
    } catch (err) {
      if (seq !== loadSeq) return;
      state.loading = false;
      showToast({ ok: false, text: t('toastRefreshFailed', { err: err?.message || err }), cmd: '' });
      render();
    }
  }

  async function selectIde(ideId) {
    state.selectedIde = ideId;
    state.savedIde = ideId;
    render();
    if (state.workspace) {
      try {
        await apiPost('/api/prefs', { workspaceIde: { [state.workspace]: ideId } });
      } catch {
        // ignore save error
      }
    }
  }

  async function triggerJump(file, line, label) {
    const ide = state.selectedIde || 'vscode';
    try {
      const res = await apiPost('/api/jump', {
        ide,
        file,
        line,
        column: 1,
        workspace: state.workspace,
        mode: state.mode,
        jetbrainsProjectArg: state.jetbrainsProjectArg,
      });
      if (res.ok) {
        showToast(
          { ok: true, text: t('toastJumped', { ide: res.ideName, line: res.line }), cmd: '' },
          { autoHideMs: 1800 },
        );
      } else {
        showToast({ ok: false, text: t('toastJumpFailed', { err: res.error || t('unknownErr') }), cmd: res.command || '' });
      }
    } catch (err) {
      showToast({ ok: false, text: t('toastJumpErr', { err: err?.message || err }), cmd: '' });
    }
  }

  async function triggerIdeDiff(relPath, oldPath = '') {
    const ide = state.selectedIde || 'vscode';
    const scopeInfo = getActiveScopeInfo();
    const convId = activeConvId();
    const turnNum = scopeInfo.scope === 'turn'
      ? (state.data?.turnView?.selectedTurn?.turnNumber || state.selectedTurn || null)
      : null;
    try {
      const res = await apiPost('/api/open-diff', {
        ide,
        workspace: state.workspace,
        anchor: state.anchorWorkspace || state.clientWorkspace || '',
        relPath,
        scope: scopeInfo.scope,
        ...(convId ? { conversationId: convId } : {}),
        ...(turnNum ? { turnNumber: turnNum } : {}),
        ...(oldPath ? { oldPath } : {}),
      });
      if (res.ok) {
        showToast(
          { ok: true, text: t('toastDiffOpened', { ide: res.ideName }), cmd: '' },
          { autoHideMs: 1800 },
        );
      } else {
        showToast({ ok: false, text: t('toastDiffFailed', { err: res.error || t('unknownErr') }), cmd: res.command || '' });
      }
    } catch (err) {
      showToast({ ok: false, text: t('toastCallErr', { err: err?.message || err }), cmd: '' });
    }
  }

  async function triggerOpenAllDiff() {
    const ide = state.selectedIde || 'vscode';
    const scopeInfo = getActiveScopeInfo();
    const convId = activeConvId();
    const turnNum = scopeInfo.scope === 'turn'
      ? (state.data?.turnView?.selectedTurn?.turnNumber || state.selectedTurn || null)
      : null;
    try {
      const res = await apiPost('/api/open-all-diff', {
        ide,
        workspace: state.workspace,
        anchor: state.anchorWorkspace || state.clientWorkspace || '',
        scope: scopeInfo.scope,
        ...(convId ? { conversationId: convId } : {}),
        ...(turnNum ? { turnNumber: turnNum } : {}),
        hideNoise: scopeInfo.scope === 'git' ? Boolean(state.hideNoise && scopeInfo.hiddenNoiseCount > 0) : false,
      });
      if (res.ok) {
        const msg = res.skippedCount > 0
          ? t('toastAllDiffOpenedSkipped', { ide: res.ideName, count: res.fileCount, skipped: res.skippedCount })
          : t('toastAllDiffOpened', { ide: res.ideName, count: res.fileCount });
        showToast({ ok: true, text: msg, cmd: '' }, { autoHideMs: 2200 });
      } else {
        showToast({ ok: false, text: t('toastAllDiffFailed', { err: res.error || t('unknownErr') }), cmd: res.command || '' });
      }
    } catch (err) {
      showToast({ ok: false, text: t('toastCallErr', { err: err?.message || err }), cmd: '' });
    }
  }

  function openInAgy(absPath) {
    if (window.sidecar?.ui?.toggleAuxPane) {
      window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: pathToFileUri(absPath) });
      showToast(
        { ok: true, text: t('toastAgyPreviewOk'), cmd: '' },
        { autoHideMs: 1800 },
      );
    } else {
      showToast(
        { ok: false, text: t('toastAgyPreviewUnavail'), cmd: '' },
        { autoHideMs: 3500 },
      );
    }
  }

  function submitReviewComment(text) {
    const target = state.commentTarget;
    if (!target || !text.trim()) return;
    const selection = target.codeLine
      ? `${target.relPath}:${target.line} (${target.label})\n${target.codeLine}`
      : `${target.relPath}:${target.line} (${target.label})`;

    if (window.sidecar?.ui?.addArtifactComment) {
      window.sidecar.ui.addArtifactComment({
        uri: pathToFileUri(target.absPath),
        comment: text.trim(),
        selection,
        pageTitle: `${target.relPath}:L${target.line}`,
      });
      showToast(
        {
          ok: true,
          text: t('toastCommentAttached', { path: target.relPath, line: target.line }),
          cmd: text.trim(),
        },
        { autoHideMs: 4500 },
      );
    } else if (window.sidecar?.agent?.sendMessage) {
      window.sidecar.agent.sendMessage(t('promptCommentFallback', {
        path: target.relPath,
        line: target.line,
        label: target.label,
        text: text.trim(),
      }));
      showToast({ ok: true, text: t('toastCommentSent'), cmd: '' }, { autoHideMs: 3500 });
    } else {
      showToast({ ok: false, text: t('toastCommentUnavail'), cmd: '' });
    }
    state.commentTarget = null;
    renderFiles();
  }

  function makeImpactKey(relPath, symName, line) {
    return `${relPath}::${symName}::${line || 0}`;
  }

  async function toggleImpactDrawer({ drawerId, relPath, symbolName, className = '', kind = '', line = 0 }) {
    if (!relPath || !symbolName) return;
    const key = makeImpactKey(relPath, symbolName, line);
    const id = drawerId || key;
    if (state.openImpacts.has(id)) {
      state.openImpacts.delete(id);
      renderFiles();
      return;
    }
    state.openImpacts.add(id);
    const existing = state.impactCache.get(key);
    const hasGitEtag = Boolean(state.data?.diff?.etag);
    const cacheFresh = Boolean(existing?.data && (hasGitEtag || (Date.now() - (existing.ts || 0) < 4000)));
    if (existing && (existing.loading || cacheFresh)) {
      renderFiles();
      return;
    }

    const reqWs = state.workspace;
    const reqGen = cacheGen;
    state.impactCache.set(key, { loading: true, error: '', data: null, showImports: false, ts: Date.now() });
    renderFiles();

    try {
      const qs = new URLSearchParams({
        workspace: reqWs,
        path: relPath,
        symbol: symbolName,
        ...(className ? { className } : {}),
        ...(kind ? { kind } : {}),
        ...(line ? { line: String(line) } : {}),
      });
      const res = await apiGet(`/api/impact?${qs.toString()}`);
      if (state.workspace !== reqWs || reqGen !== cacheGen) return;
      if (!res.ok) {
        state.impactCache.set(key, { loading: false, error: res.error || t('loadFailed'), data: null, showImports: false, ts: Date.now() });
      } else {
        state.impactCache.set(key, { loading: false, error: '', data: res, showImports: false, ts: Date.now() });
      }
    } catch (err) {
      if (state.workspace !== reqWs || reqGen !== cacheGen) return;
      state.impactCache.set(key, { loading: false, error: err?.message || t('loadFailed'), data: null, showImports: false, ts: Date.now() });
    }
    renderFiles();
  }

  function sendImpactToAgy(impactKey) {
    const entry = state.impactCache.get(impactKey);
    const data = entry?.data;
    if (!data) return;
    const topCallers = (data.callers || []).slice(0, 10)
      .map((c) => `- \`${c.relPath}:${c.line}\`${c.callerName ? ` (${c.callerName})` : ''}${c.isTest ? ` [${t('kindTest')}]` : ''}`)
      .join('\n');
    const summaryText = data.stats.testFiles === 0
      ? t('promptImpactNoTests', {
          sym: data.symbol,
          path: data.defPath,
          line: data.defLine,
          srcFiles: data.stats.sourceFiles,
          callers: topCallers || t('promptImpactNoExternal'),
        })
      : t('promptImpactWithTests', {
          sym: data.symbol,
          path: data.defPath,
          line: data.defLine,
          srcFiles: data.stats.sourceFiles,
          testFiles: data.stats.testFiles,
          callers: topCallers,
        });

    const defAbs = data.defAbsPath || joinWorkspacePath(state.workspace, data.defPath);
    if (window.sidecar?.ui?.addArtifactComment) {
      window.sidecar.ui.addArtifactComment({
        uri: pathToFileUri(defAbs),
        comment: summaryText,
        selection: `${data.defPath}:${data.defLine} (${data.symbol})`,
        pageTitle: `${t('impactTitle')}: ${data.symbol}`,
      });
      showToast({ ok: true, text: t('toastImpactAttached', { sym: data.symbol }), cmd: '' }, { autoHideMs: 4000 });
    } else if (window.sidecar?.agent?.sendMessage) {
      window.sidecar.agent.sendMessage(summaryText);
      showToast({ ok: true, text: t('toastImpactSent', { sym: data.symbol }), cmd: '' }, { autoHideMs: 3500 });
    } else {
      showToast({ ok: false, text: t('toastImpactUnavail'), cmd: '' }, { autoHideMs: 3500 });
    }
  }

  function notifyAgyAboutRewind(label, filesList) {
    const sep = activeLang() === 'zh' ? '、' : ', ';
    const paths = (filesList || []).slice(0, 8).map((p) => `\`${p}\``).join(sep);
    const msg = t('promptRewindMsg', {
      label,
      filesPart: paths ? t('promptRewindFilesPart', { paths }) : '',
    });
    const firstAbs = filesList?.[0] ? joinWorkspacePath(state.workspace, filesList[0]) : state.workspace;
    if (window.sidecar?.ui?.addArtifactComment && firstAbs) {
      window.sidecar.ui.addArtifactComment({
        uri: pathToFileUri(firstAbs),
        comment: msg,
        selection: `Rewind: ${label}`,
        pageTitle: `Rewind: ${label}`,
      });
      showToast({ ok: true, text: t('toastRewindNoteAttached'), cmd: '' }, { autoHideMs: 4000 });
    } else if (window.sidecar?.agent?.sendMessage) {
      window.sidecar.agent.sendMessage(msg);
      showToast({ ok: true, text: t('toastRewindNoteSent'), cmd: '' }, { autoHideMs: 3500 });
    } else {
      showToast({ ok: false, text: t('toastRewindNoteUnavail'), cmd: '' }, { autoHideMs: 3500 });
    }
  }

  async function executeRewindConfirm() {
    const cfg = state.rewindConfirm;
    if (!cfg || state.rewindBusy) return;
    state.rewindBusy = true;
    render();
    try {
      const convId = window.sidecar?.conversationId || new URLSearchParams(location.search).get('conversationId') || '';
      const res = await apiPost('/api/rewind', {
        workspace: state.workspace,
        scope: cfg.scope,
        conversationId: convId,
        turnNumber: cfg.turnNumber || null,
        relPath: cfg.relPath || '',
      });
      state.rewindBusy = false;
      state.rewindConfirm = null;
      if (!res.ok) {
        showToast({ ok: false, text: t('toastRewindBlocked', { err: res.error || t('unknownReason') }), cmd: '' });
        render();
        return;
      }
      const affectedPaths = [
        ...(res.restoredFiles || []).map((f) => f.path),
        ...(res.deletedFiles || []).map((f) => f.path),
      ];
      const skippedHint = res.skippedFiles?.length
        ? `${t('skippedPrefix')}${res.skippedFiles.map((s) => `${s.path} (${s.reason})`).slice(0, 2).join('; ')}`
        : '';
      showToast(
        {
          ok: true,
          text: activeLang() === 'zh' ? (res.summary || t('toastRewindOk')) : `${t('toastRewindOk')} (${affectedPaths.length})`,
          cmd: `${affectedPaths.slice(0, 4).join(', ')}${skippedHint}`,
          actions: [
            ...(res.undoId ? [{
              label: t('undoRewindBtn'),
              primary: true,
              onClick: () => triggerUndoRewind(res.undoId),
            }] : []),
            {
              label: t('tellAgyBtn'),
              onClick: () => notifyAgyAboutRewind(res.label || cfg.fileName || t('thisTurnTag'), affectedPaths),
            },
          ],
        },
        { autoHideMs: 12000 },
      );
      cacheGen++;
      state.fileDiffCache.clear();
      state.impactCache.clear();
      state.openImpacts.clear();
      state.etag = '';
      await loadDiff({ force: true });
    } catch (err) {
      state.rewindBusy = false;
      state.rewindConfirm = null;
      showToast({ ok: false, text: t('toastRewindErr', { err: err?.message || err }), cmd: '' });
      render();
    }
  }

  async function triggerUndoRewind(undoId) {
    if (!undoId || state.rewindBusy) return;
    state.rewindBusy = true;
    render();
    try {
      const res = await apiPost('/api/rewind-undo', {
        workspace: state.workspace,
        undoId,
      });
      state.rewindBusy = false;
      if (!res.ok) {
        showToast({ ok: false, text: t('toastUndoFailed', { err: res.error || t('unknownReason') }), cmd: '' });
        render();
        return;
      }
      showToast({ ok: true, text: activeLang() === 'zh' ? (res.summary || t('toastUndoOk')) : t('toastUndoOk'), cmd: '' }, { autoHideMs: 4500 });
      cacheGen++;
      state.fileDiffCache.clear();
      state.impactCache.clear();
      state.openImpacts.clear();
      state.etag = '';
      await loadDiff({ force: true });
    } catch (err) {
      state.rewindBusy = false;
      showToast({ ok: false, text: t('toastUndoErr', { err: err?.message || err }), cmd: '' });
      render();
    }
  }

  function splitPathParts(relPath) {
    const normalized = String(relPath || '').replace(/\\/g, '/');
    const idx = normalized.lastIndexOf('/');
    if (idx < 0) return { dir: '', name: normalized };
    return { dir: normalized.slice(0, idx), name: normalized.slice(idx + 1) };
  }

  function compactDir(dir) {
    if (!dir || dir.length <= 22) return dir;
    const parts = dir.split('/').filter(Boolean);
    if (parts.length <= 2) return dir;
    return `${parts[0]}/…/${parts[parts.length - 1]}`;
  }

  function formatStatusBadge(status) {
    const s = String(status || 'M').trim();
    if (s === '??') return { letter: 'U', cls: 'status-U', tip: t('statusU') };
    if (s.includes('D')) return { letter: 'D', cls: 'status-D', tip: t('statusD') };
    if (s.includes('R')) return { letter: 'R', cls: 'status-R', tip: t('statusR') };
    if (s.includes('A')) return { letter: 'A', cls: 'status-A', tip: t('statusA') };
    return { letter: 'M', cls: 'status-M', tip: t('statusM') };
  }

  function getActiveScopeInfo() {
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

  function getFilteredFiles(scopeInfo) {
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

  function renderSettingsPanel() {
    const draft = state.settingsDraft;
    if (!draft) return '';
    const ides = state.data?.ides || [];
    const builtInIdes = ides.filter((i) => i.id !== 'custom');
    const installedCount = builtInIdes.filter((i) => i.installed).length;
    const hasJetBrains = builtInIdes.some((i) => i.family === 'jetbrains' && i.installed);
    const byId = new Map(builtInIdes.map((i) => [i.id, i]));

    const modeHint = draft.defaultMode === 'cli' ? t('modeHintCli') : t('modeHintUrl');

    const jbHintMap = {
      auto: t('jbHintAuto'),
      always: t('jbHintAlways'),
      never: t('jbHintNever'),
    };

    // Show detected editors first, then all remaining supported editors (collapsed by default inside accordion!)
    const overrideMap = new Map();
    for (const ide of builtInIdes) {
      overrideMap.set(ide.id, { id: ide.id, label: ide.name, fallbackPlaceholder: ide.cliPath || ide.id });
    }
    for (const def of ALL_EDITOR_DEFS) {
      if (!overrideMap.has(def.id)) overrideMap.set(def.id, def);
    }
    const overrideDefs = [...overrideMap.values()];

    return `<div class="settings-panel" id="settings-panel">
      <div class="settings-head">
        <div class="settings-head-left">
          <span class="settings-title">${esc(t('settingsHeading'))}</span>
          <span class="version-tag">v2.1</span>
        </div>
        <button class="btn btn-ghost" id="btn-close-settings" title="${esc(t('settingsCloseTitle'))}">✕</button>
      </div>

      <div class="settings-section">
        <div class="setting-item">
          <span class="setting-label">${esc(t('settingUiLang'))}</span>
          <div class="seg-control seg-3">
            <button class="seg-btn ${(draft.uiLang || 'auto') === 'auto' ? 'active' : ''}" data-set-lang="auto">${esc(t('langAuto'))}</button>
            <button class="seg-btn ${draft.uiLang === 'zh' ? 'active' : ''}" data-set-lang="zh">${esc(t('langZh'))}</button>
            <button class="seg-btn ${draft.uiLang === 'en' ? 'active' : ''}" data-set-lang="en">${esc(t('langEn'))}</button>
          </div>
        </div>

        <div class="setting-item">
          <span class="setting-label">${esc(t('settingMode'))}</span>
          <div class="seg-control seg-2">
            <button class="seg-btn ${draft.defaultMode === 'cli' ? 'active' : ''}" data-set-mode="cli">${esc(t('modeCli'))}</button>
            <button class="seg-btn ${draft.defaultMode === 'url' ? 'active' : ''}" data-set-mode="url">${esc(t('modeUrl'))}</button>
          </div>
          <span class="hint">${esc(modeHint)}</span>
        </div>

        ${hasJetBrains ? `<div class="setting-item">
          <span class="setting-label">${esc(t('settingJb'))}</span>
          <div class="seg-control seg-3">
            <button class="seg-btn ${draft.jetbrainsProjectArg === 'auto' ? 'active' : ''}" data-set-jb="auto">${esc(t('jbAuto'))}</button>
            <button class="seg-btn ${draft.jetbrainsProjectArg === 'always' ? 'active' : ''}" data-set-jb="always">${esc(t('jbAlways'))}</button>
            <button class="seg-btn ${draft.jetbrainsProjectArg === 'never' ? 'active' : ''}" data-set-jb="never">${esc(t('jbNever'))}</button>
          </div>
          <span class="hint">${esc(jbHintMap[draft.jetbrainsProjectArg] || jbHintMap.auto)}</span>
        </div>` : ''}
      </div>

      <div class="settings-section">
        ${(() => {
          const st = state.storageStats;
          const capMb = Number(draft.maxStorageMb) || 64;
          const usageText = st
            ? `${formatBytes(st.totalBytes)} / ${capMb} MB`
            : t('storageLoading');
          const default64Label = activeLang() === 'zh' ? '64 MB（默认）' : '64 MB (Default)';
          return `<div class="storage-row">
            <span class="setting-label">${esc(t('storageUsageLabel'))}</span>
            <div class="storage-row-right">
              <span class="storage-usage">${esc(usageText)}</span>
              <button class="btn-clean" id="btn-clean-storage" ${state.storageCleaning ? 'disabled' : ''} title="${esc(t('storageCleanTitle'))}">${esc(state.storageCleaning ? t('storageCleaningBtn') : t('storageCleanBtn'))}</button>
            </div>
          </div>
          <div class="setting-item">
            <span class="setting-label">${esc(t('storageCapLabel'))}</span>
            <div class="seg-control seg-3">
              <button class="seg-btn ${capMb === 32 ? 'active' : ''}" data-set-quota="32">32 MB</button>
              <button class="seg-btn ${capMb === 64 ? 'active' : ''}" data-set-quota="64">${esc(default64Label)}</button>
              <button class="seg-btn ${capMb === 128 ? 'active' : ''}" data-set-quota="128">128 MB</button>
            </div>
          </div>`;
        })()}
      </div>

      <div class="settings-accordion ${state.showCliOverrides ? 'open' : ''}">
        <button class="accordion-btn" id="btn-toggle-cli-overrides">
          <span class="accordion-left">
            <span class="chevron">${state.showCliOverrides ? '▾' : '▸'}</span>
            <span>${esc(t('cliAccordionTitle'))}</span>
          </span>
          <span class="accordion-badge">${esc(t('cliDetectedBadge', { n: installedCount }))}</span>
        </button>
        ${state.showCliOverrides ? `<div class="accordion-body">
          ${overrideDefs.map((def) => {
            const detected = byId.get(def.id);
            const detectedCli = detected?.cliPath || '';
            return `<div class="ide-override-row">
              <div class="ide-override-head">
                <span>${esc(def.label)}</span>
                ${detectedCli ? `<span class="ide-found-tag">${esc(t('cliFoundTag'))}</span>` : `<span class="ide-missing-tag">${esc(t('cliMissingTag'))}</span>`}
              </div>
              <input class="text-input" data-draft-cli="${esc(def.id)}" value="${esc(draft.customCliPaths[def.id] || '')}" placeholder="${esc(detectedCli || def.fallbackPlaceholder)}" />
            </div>`;
          }).join('')}
        </div>` : ''}
      </div>

      <div>
        <div class="switch-row" id="btn-toggle-custom-ide" role="switch" aria-checked="${draft.customIde.enabled ? 'true' : 'false'}">
          <div class="switch-meta">
            <span class="setting-label">${esc(t('customIdeTitle'))}</span>
            <span class="hint">${esc(t('customIdeHint'))}</span>
          </div>
          <span class="toggle-switch ${draft.customIde.enabled ? 'on' : ''}"></span>
        </div>
        ${draft.customIde.enabled ? `<div class="custom-ide-body">
          <div class="preset-row">
            <span class="hint">${esc(t('presetApply'))}</span>
            <button class="preset-chip" data-preset-ide="cursor">Cursor</button>
            <button class="preset-chip" data-preset-ide="windsurf">Windsurf</button>
            <button class="preset-chip" data-preset-ide="sublime">Sublime</button>
            <button class="preset-chip" data-preset-ide="neovide">Neovide</button>
          </div>
          <div class="field">
            <label>${esc(t('customNameLabel'))}</label>
            <input class="text-input" data-draft-custom="name" value="${esc(draft.customIde.name)}" placeholder="${esc(t('customIdeDefaultName'))}" />
          </div>
          <div class="field">
            <label>${esc(t('customJumpLabel'))}</label>
            <input class="text-input" data-draft-custom="jumpCmd" value="${esc(draft.customIde.jumpCmd)}" placeholder='cursor --goto "{{filename}}:{{line}}:{{column}}"' />
          </div>
          <div class="field">
            <label>${esc(t('customDiffLabel'))}</label>
            <input class="text-input" data-draft-custom="diffCmd" value="${esc(draft.customIde.diffCmd)}" placeholder='cursor --diff "{{oldFile}}" "{{newFile}}"' />
          </div>
          <div class="var-pills">
            <span class="var-pill">{{filename}}</span>
            <span class="var-pill">{{line}}</span>
            <span class="var-pill">{{column}}</span>
            <span class="var-pill">{{oldFile}}</span>
            <span class="var-pill">{{newFile}}</span>
          </div>
        </div>` : ''}
      </div>

      <div class="settings-foot">
        <button class="btn btn-ghost" id="btn-reset-settings">${esc(t('resetSettings'))}</button>
        <div class="row">
          <button class="btn btn-ghost" id="btn-cancel-settings">${esc(t('cancel'))}</button>
          <button class="btn btn-primary" id="btn-save-settings">${esc(t('saveSettings'))}</button>
        </div>
      </div>
    </div>`;
  }

  function renderCommentBox() {
    const target = state.commentTarget;
    return `<div class="comment-composer">
      <div class="hint">${esc(t('commentTargetPrefix'))}<strong>${esc(target.label)}</strong>${esc(t('commentTargetHint'))}</div>
      <textarea id="comment-textarea" placeholder="${esc(t('commentPlaceholder'))}">${esc(target.draft || '')}</textarea>
      <div class="row-between">
        <span class="hint">${esc(t('commentShortcut', { key: IS_MAC_UI ? '⌘+Enter' : 'Ctrl+Enter' }))}</span>
        <div class="row">
          <button class="btn btn-ghost" id="btn-comment-cancel">${esc(t('cancel'))}</button>
          <button class="btn btn-primary" id="btn-comment-send">${esc(t('attachToAgy'))}</button>
        </div>
      </div>
    </div>`;
  }

  function renderImpactDrawer(drawerId, impactKey, sym) {
    if (!state.openImpacts.has(drawerId)) return '';
    const entry = state.impactCache.get(impactKey);
    if (!entry || entry.loading) {
      return `<div class="impact-drawer">
        <div class="impact-head">
          <span class="impact-loading" style="padding:0">${esc(t('impactLoading', { sym: sym.name }))}</span>
          <button class="toast-close" data-impact-close="${esc(drawerId)}" title="${esc(t('close'))}">×</button>
        </div>
      </div>`;
    }
    if (entry.error) {
      return `<div class="impact-drawer">
        <div class="impact-head">
          <span class="impact-title" style="color:var(--jp-del-fg)">${esc(t('impactFailed', { err: entry.error }))}</span>
          <button class="toast-close" data-impact-close="${esc(drawerId)}" title="${esc(t('close'))}">×</button>
        </div>
      </div>`;
    }
    const data = entry.data;
    const stats = data.stats || {};
    const callers = data.callers || [];
    const imports = data.imports || [];
    const kindLabels = {
      call: t('kindCall'),
      type: t('kindType'),
      ref: t('kindRef'),
      import: t('kindImport'),
    };

    const statSummary = callers.length > 0
      ? t('impactStats', { srcFiles: stats.sourceFiles, srcHits: stats.sourceHits, testFiles: stats.testFiles })
      : t('impactNone');

    const renderHitRow = (c) => {
      const { dir, name } = splitPathParts(c.relPath);
      const shortDir = compactDir(dir);
      const badgeCls = c.isTest ? 'tag-test' : `tag-${c.kind}`;
      const badgeText = c.isTest ? t('kindTest') : (kindLabels[c.kind] || t('kindRef'));
      return `<div class="impact-row" data-jump-file="${esc(c.absPath)}" data-jump-line="${c.line}" data-jump-label="${esc(name)}:L${c.line}" title="${esc(c.relPath)}:${c.line} · ${esc(t('clickJumpIde'))}">
        <div class="impact-row-top">
          <div class="impact-row-left">
            <span class="impact-file">${esc(name)}</span>
            ${shortDir ? `<span class="impact-dir">${esc(shortDir)}</span>` : ''}
            ${c.callerName ? `<span class="impact-caller">ƒ ${esc(c.callerName)}</span>` : ''}
          </div>
          <div class="impact-row-right">
            <span class="impact-tag ${badgeCls}">${esc(badgeText)}</span>
            <span class="impact-ln">L${c.line}</span>
            <span class="jump-hint">↗</span>
          </div>
        </div>
        ${c.snippet ? `<div class="impact-snippet">${esc(c.snippet)}</div>` : ''}
      </div>`;
    };

    const emptyTail = imports.length
      ? t('impactEmptyWithImports', { n: imports.length })
      : t('impactEmptyFallback');

    return `<div class="impact-drawer">
      <div class="impact-head">
        <div class="impact-head-left">
          <span class="impact-title">${esc(t('impactTitle'))}</span>
          <span class="impact-stat">${esc(statSummary)}</span>
          ${stats.sourceFiles > 0 && stats.testFiles === 0 ? `<span class="impact-warn-pill" title="${esc(stats.truncated ? t('impactNoTestsScannedTitle') : t('impactNoTestsTitle'))}">${esc(stats.truncated ? t('impactNoTestsScanned') : t('impactNoTests'))}</span>` : ''}
          ${data.isGenericName ? `<span class="impact-muted-pill" title="${esc(t('impactGenericTitle'))}">${esc(t('impactGeneric'))}</span>` : ''}
        </div>
        <div class="impact-head-right">
          <button class="impact-send-btn" data-impact-send="${esc(impactKey)}" title="${esc(t('impactSendTitle'))}">${esc(t('impactSendBtn'))}</button>
          <button class="toast-close" data-impact-close="${esc(drawerId)}" title="${esc(t('impactCloseTitle'))}">×</button>
        </div>
      </div>
      ${callers.length > 0
        ? `<div class="impact-list">${callers.map(renderHitRow).join('')}</div>`
        : `<div class="impact-empty">${t('impactEmpty', { token: esc(data.searchToken), tail: esc(emptyTail) })}</div>`}
      ${imports.length > 0 ? `<div class="impact-imports-bar">
        <button class="impact-imports-toggle" data-impact-toggle-imports="${esc(impactKey)}">
          ${esc(entry.showImports ? t('impactHideImports', { n: imports.length }) : t('impactShowImports', { n: imports.length }))}
        </button>
        ${entry.showImports ? `<div class="impact-list">${imports.map(renderHitRow).join('')}</div>` : ''}
      </div>` : ''}
      ${stats.truncated ? `<div class="impact-foot-hint">${esc(t('impactTruncatedHint'))}</div>` : ''}
    </div>`;
  }

  function renderSymbolInline(sym, className, f, instancePrefix = 'hunk') {
    const symIcon = sym.kind === 'constructor' ? 'ⓒ' : (sym.kind === 'class' ? '◇' : 'ƒ');
    const shortLabel = sym.displayClass ? `${sym.displayClass}.${sym.name}` : sym.name;
    const paramsStr = sym.kind !== 'class' ? `(${sym.params || ''})` : '';
    const fullTip = `${sym.fullName || shortLabel}${paramsStr} · L${sym.jumpLine} · ${t('clickJumpIde')}`;
    const defLine = sym.nameLine || sym.startLine || sym.jumpLine;
    const impactKey = makeImpactKey(f.path, sym.name, defLine);
    const drawerId = `${instancePrefix}::${impactKey}`;
    const isImpactOpen = state.openImpacts.has(drawerId);
    const cachedImpact = state.impactCache.get(impactKey)?.data;
    const impactCount = cachedImpact ? cachedImpact.stats?.totalCallers : null;
    const impactBtnHtml = !f.isDeleted
      ? `<button class="impact-btn ${isImpactOpen ? 'active' : ''}" data-impact-drawer="${esc(drawerId)}" data-impact-path="${esc(f.path)}" data-impact-sym="${esc(sym.name)}" data-impact-cls="${esc(sym.className || '')}" data-impact-kind="${esc(sym.kind || '')}" data-impact-line="${defLine}" title="${esc(t('impactBtnTitle', { sym: sym.name }))}">${esc(t('impactBtn'))}${impactCount !== null ? ` ${impactCount}` : ''}</button>`
      : '';
    return `<div class="${className}" ${f.isDeleted ? '' : `data-jump-file="${esc(f.absPath)}" data-jump-line="${sym.jumpLine}" data-jump-label="${esc(shortLabel)}()"`} title="${esc(fullTip)}">
      <span class="hunk-sym-left">
        <span class="method-sym">${symIcon}</span>
        ${sym.displayClass ? `<span class="hunk-cls">${esc(sym.displayClass)}.</span>` : ''}<span class="hunk-fn">${esc(sym.name)}</span>${paramsStr ? `<span class="hunk-params">${esc(paramsStr)}</span>` : ''}
      </span>
      <span class="hunk-meta">
        ${impactBtnHtml}
        <span>L${sym.jumpLine}</span>
        <span class="jump-hint">↗</span>
      </span>
    </div>${renderImpactDrawer(drawerId, impactKey, sym)}`;
  }

  function formatHunkFallback(h) {
    const lines = h.lines || [];
    const newLines = lines.map((l) => l.newLine).filter((n) => typeof n === 'number');
    const start = newLines.length ? newLines[0] : (h.newStart || 1);
    const end = newLines.length ? newLines[newLines.length - 1] : start;
    const range = end > start ? `L${start}–${end}` : `L${start}`;
    const ctx = String(h.header || '').replace(/^@@[^@]*@@\s*/, '').trim();
    return ctx ? `${range} · ${ctx}` : range;
  }

  function renderExpandedDiff(scope, f, fileName, selectedIdeObj) {
    const cached = getCachedDiff(scope, f);
    if (!cached || (cached.loading && !cached.hunks?.length)) {
      return `<div class="diff-box" data-diff-card="${esc(f.path)}"><div class="diff-loading">${esc(t('loadingDiff'))}</div></div>`;
    }
    if (cached.error && !cached.hunks?.length) {
      return `<div class="diff-box" data-diff-card="${esc(f.path)}"><div class="diff-loading" style="color:var(--jp-del-fg)">${esc(t('loadFailed'))}: ${esc(cached.error)}</div></div>`;
    }
    if (cached.reason) {
      return `<div class="diff-box" data-diff-card="${esc(f.path)}"><div class="diff-loading">${esc(cached.reason)}</div></div>`;
    }
    if (!cached.hunks?.length) {
      return `<div class="diff-box" data-diff-card="${esc(f.path)}"><div class="diff-loading">${esc(t('noTextDiff'))}</div></div>`;
    }

    const hunksHtml = cached.hunks.map((h, hunkIdx) => {
      const hunkHeadHtml = h.symbol
        ? renderSymbolInline(h.symbol, 'hunk-head', f, `hunk:${hunkIdx}`)
        : `<div class="hunk-head" ${f.isDeleted ? '' : `data-jump-file="${esc(f.absPath)}" data-jump-line="${h.newStart}" data-jump-label="${esc(fileName)}:L${h.newStart}"`} title="${esc(h.header || '')}">
            <span class="hunk-range">${esc(formatHunkFallback(h))}</span>
            <span class="hunk-meta"><span class="jump-hint">↗</span></span>
          </div>`;

      const linesHtml = (h.lines || []).map((l, lineIdx) => {
        const dividerHtml = l.methodDivider
          ? renderSymbolInline(l.methodDivider, 'method-divider', f, `div:${hunkIdx}:${lineIdx}`)
          : '';
        const targetLine = l.newLine ?? l.anchorNewLine ?? h.newStart;
        const sign = l.type === 'add' ? '+' : (l.type === 'del' ? '-' : ' ');
        const lineLabel = `${fileName}:L${targetLine}`;
        const rowKey = `diff:${f.absPath}:${hunkIdx}:${lineIdx}`;
        const isCommenting = state.commentTarget && state.commentTarget.rowKey === rowKey;
        const codeHtml = l.html !== undefined ? l.html : esc(l.text);
        const delOpensDiff = l.type === 'del' && Boolean(selectedIdeObj?.supportsNativeDiff);
        const lineClickAttr = delOpensDiff
          ? `data-ide-diff-rel="${esc(f.path)}" data-ide-diff-old="${esc(f.oldPath || '')}"`
          : (f.isDeleted ? '' : `data-jump-file="${esc(f.absPath)}" data-jump-line="${targetLine}" data-jump-label="${esc(lineLabel)}"`);
        const lineTip = delOpensDiff
          ? t('clickDelDiffTip', { ide: selectedIdeObj.shortName || selectedIdeObj.name })
          : (f.isDeleted ? t('deletedFileTip') : t('clickJumpLine', { line: targetLine }));
        return `${dividerHtml}<div class="diff-line ${l.type}" ${lineClickAttr} title="${esc(lineTip)}">
          <span class="diff-gutter">
            <button class="gutter-comment" data-comment-row="${esc(rowKey)}" data-comment-file="${esc(f.absPath)}" data-comment-rel="${esc(f.path)}" data-comment-line="${targetLine}" data-comment-label="${esc(lineLabel)}" data-comment-code="${esc(l.text)}" title="${esc(t('addLineCommentTip'))}">+</button>
            <span class="ln">${l.newLine ?? ''}</span>
            <span class="sign">${sign}</span>
          </span>
          <span class="code-text">${codeHtml}</span>
        </div>
        ${isCommenting ? renderCommentBox() : ''}`;
      }).join('');

      return `${hunkHeadHtml}${linesHtml}`;
    }).join('');

    const footerHtml = cached.truncated
      ? `<div class="diff-footer">
          <span>${esc(t('diffOmitted', { omitted: cached.omittedLines, total: cached.totalLines }))}</span>
          <div class="row">
            <button class="btn" data-load-full="${esc(f.path)}" data-load-old="${esc(f.oldPath || '')}" ${cached.loadingFull ? 'disabled' : ''}>${esc(cached.loadingFull ? t('expanding') : t('expandRemaining'))}</button>
            ${selectedIdeObj?.supportsNativeDiff ? `<button class="btn btn-primary" data-ide-diff-rel="${esc(f.path)}" data-ide-diff-old="${esc(f.oldPath || '')}">${esc(t('fullDiffInIde', { ide: selectedIdeObj.shortName }))}</button>` : ''}
          </div>
        </div>`
      : '';

    return `<div class="diff-box" data-diff-card="${esc(f.path)}">${hunksHtml}${footerHtml}</div>`;
  }

  function renderMethodsBlock(scope, f) {
    if (!f.methods?.length) return '';
    const showOutline = state.viewMode === 'outline' || state.openOutlines.has(cardKey(scope, f.path));
    if (!showOutline) return '';
    return `<div class="methods-list">
      ${f.methods.map((m, idx) => {
        const fullLabel = m.className ? `${m.className}.${m.name}(${m.params || ''})` : `${m.name}(${m.params || ''})`;
        const shortLabel = m.displayClass ? `${m.displayClass}.${m.name}()` : `${m.name}()`;
        const rowKey = `method:${f.absPath}:${idx}:${m.jumpLine}`;
        const isCommenting = state.commentTarget && state.commentTarget.rowKey === rowKey;
        const defLine = m.nameLine || m.startLine || m.jumpLine;
        const impactKey = makeImpactKey(f.path, m.name, defLine);
        const drawerId = `outline:${idx}::${impactKey}`;
        const isImpactOpen = state.openImpacts.has(drawerId);
        const cachedImpact = state.impactCache.get(impactKey)?.data;
        const impactCount = cachedImpact ? cachedImpact.stats?.totalCallers : null;
        return `<div class="method-row" data-jump-file="${esc(f.absPath)}" data-jump-line="${m.jumpLine}" data-jump-label="${esc(shortLabel)}" title="${esc(fullLabel)} · ${esc(t('changedLineTip', { line: m.jumpLine }))}">
          <div class="method-main">
            <span class="method-sym">${m.kind === 'constructor' ? 'ⓒ' : 'ƒ'}</span>
            ${m.displayClass ? `<span class="method-cls">${esc(m.displayClass)}.</span>` : ''}<span class="method-name">${esc(m.name)}</span><span class="method-params">(${esc(m.params || '')})</span>
          </div>
          <div class="method-right">
            <span class="add">+${m.added}</span>
            ${m.removed ? `<span class="del">-${m.removed}</span>` : ''}
            <button class="impact-btn ${isImpactOpen ? 'active' : ''}" data-impact-drawer="${esc(drawerId)}" data-impact-path="${esc(f.path)}" data-impact-sym="${esc(m.name)}" data-impact-cls="${esc(m.className || '')}" data-impact-kind="${esc(m.kind || '')}" data-impact-line="${defLine}" title="${esc(t('impactBtnTitle', { sym: m.name }))}">${esc(t('impactBtn'))}${impactCount !== null ? ` ${impactCount}` : ''}</button>
            <span>L${m.jumpLine}</span>
            <button class="comment-trigger" data-comment-row="${esc(rowKey)}" data-comment-file="${esc(f.absPath)}" data-comment-rel="${esc(f.path)}" data-comment-line="${m.jumpLine}" data-comment-label="${esc(shortLabel)}" title="${esc(t('addMethodCommentTip'))}">💬</button>
            <span class="jump-hint">↗</span>
          </div>
        </div>
        ${renderImpactDrawer(drawerId, impactKey, m)}
        ${isCommenting ? renderCommentBox() : ''}`;
      }).join('')}
    </div>`;
  }

  function syncStickyDock({ fromScroll = false } = {}) {
    const shell = document.querySelector('.shell');
    const dock = document.getElementById('chrome-dock');
    const spacer = document.getElementById('chrome-spacer');
    if (!shell || !dock || !spacer) return;

    const lockedOpen = Boolean(state.showSettings || state.showWsEditor || state.rewindConfirm);
    const y = window.scrollY || 0;
    const isDocked = dock.classList.contains('is-docked');

    if (lockedOpen || y <= 18) {
      clearTimeout(dockHideTimer);
      dock.classList.remove('is-docked', 'is-revealed');
      shell.classList.remove('has-dock');
      spacer.style.height = '';
      dockLastScrollY = y;
      return;
    }

    if (!isDocked && y > 48) {
      const h = dock.offsetHeight;
      if (h > 0) spacer.style.height = `${h}px`;
      dock.classList.add('is-docked');
      dock.classList.remove('is-revealed');
      shell.classList.add('has-dock');
      dockLastScrollY = y;
      return;
    }

    if (fromScroll && isDocked && dock.classList.contains('is-revealed') && !dockFocused && !imeComposing) {
      if (Math.abs(y - dockLastScrollY) > 18) {
        clearTimeout(dockHideTimer);
        dock.classList.remove('is-revealed');
      }
    }
    dockLastScrollY = y;
  }

  function revealStickyDock() {
    const dock = document.getElementById('chrome-dock');
    if (!dock || !dock.classList.contains('is-docked')) return;
    clearTimeout(dockHideTimer);
    dockLastScrollY = window.scrollY || 0;
    dock.classList.add('is-revealed');
  }

  function scheduleHideStickyDock(delayMs = 240) {
    clearTimeout(dockHideTimer);
    dockHideTimer = setTimeout(() => {
      const dock = document.getElementById('chrome-dock');
      if (!dock || !dock.classList.contains('is-docked')) return;
      if (dockHovered || dockFocused || imeComposing || state.showSettings || state.showWsEditor || state.rewindConfirm) return;
      dock.classList.remove('is-revealed');
    }, delayMs);
  }

  function ensureShellMounted() {
    const rootEl = document.getElementById('root');
    if (!rootEl) return null;
    if (!mounted) {
      rootEl.innerHTML = `<div class="shell">
        <div class="chrome-spacer" id="chrome-spacer"></div>
        <div class="chrome-dock" id="chrome-dock">
          <div class="dock-peek" id="chrome-peek-host" role="button" tabindex="0" title="${esc(t('dockPeekTitle'))}"></div>
          <div class="dock-body">
            <div id="chrome-host"></div>
            <div class="filter-bar">
              <input class="filter-input" id="filter-input" placeholder="${esc(t('filterPlaceholder'))}" />
              <div id="filter-chips-host" style="display:flex;align-items:center;gap:5px;flex-shrink:0"></div>
            </div>
          </div>
        </div>
        <div id="files-host"></div>
      </div>`;
      mounted = true;
      bindDelegatedEvents(rootEl);

      const dock = rootEl.querySelector('#chrome-dock');
      if (dock) {
        dock.addEventListener('mouseenter', () => {
          dockHovered = true;
          revealStickyDock();
        });
        dock.addEventListener('mouseleave', () => {
          dockHovered = false;
          scheduleHideStickyDock(240);
        });
        dock.addEventListener('focusin', () => {
          dockFocused = true;
          revealStickyDock();
        });
        dock.addEventListener('focusout', () => {
          setTimeout(() => {
            dockFocused = Boolean(dock.contains(document.activeElement));
            if (!dockFocused && !dockHovered) scheduleHideStickyDock(180);
          }, 0);
        });
        dock.querySelector('#chrome-peek-host')?.addEventListener('click', () => {
          revealStickyDock();
        });
      }
      window.addEventListener('scroll', () => syncStickyDock({ fromScroll: true }), { passive: true });
    }
    return rootEl;
  }

  function captureHorizontalScrolls(container) {
    const map = new Map();
    if (!container) return map;
    container.querySelectorAll('.diff-box[data-diff-card]').forEach((el) => {
      if (el.scrollLeft > 0) {
        map.set(el.getAttribute('data-diff-card'), el.scrollLeft);
      }
    });
    return map;
  }

  function restoreHorizontalScrolls(container, map) {
    if (!container || map.size === 0) return;
    container.querySelectorAll('.diff-box[data-diff-card]').forEach((el) => {
      const saved = map.get(el.getAttribute('data-diff-card'));
      if (saved) el.scrollLeft = saved;
    });
  }

  function renderFilterChips(scopeInfo) {
    const chipsHost = document.getElementById('filter-chips-host');
    if (!chipsHost) return;
    chipsHost.innerHTML = `
      <button class="chip ${state.viewMode === 'diff' ? 'active' : ''}" id="btn-view-mode" title="${esc(t('viewModeTitle'))}">${esc(state.viewMode === 'diff' ? t('viewDiff') : t('viewOutline'))}</button>
      ${scopeInfo.scope === 'git' && scopeInfo.hiddenNoiseCount > 0 ? `<button class="chip ${state.hideNoise ? 'active' : ''}" id="btn-hide-noise" title="${esc(t('codeOnlyTitle'))}">${esc(t('codeOnly'))}</button>` : ''}
    `;
  }

  function renderFiles() {
    ensureShellMounted();
    syncDocLang();
    const filesHost = document.getElementById('files-host');
    if (!filesHost) return;

    const savedScrollY = window.scrollY;
    const hScrolls = captureHorizontalScrolls(filesHost);

    const ides = state.data?.ides || [];
    const selectedIdeObj = ides.find((i) => i.id === state.selectedIde);
    const scopeInfo = getActiveScopeInfo();
    const files = getFilteredFiles(scopeInfo);
    renderCtx = {
      scopeInfo,
      fileByPath: new Map(files.map((f) => [f.path, f])),
    };

    renderFilterChips(scopeInfo);

    const filesHtml = !state.data
      ? `<div class="empty">${esc(t('scanning'))}</div>`
      : files.length === 0
        ? `<div class="empty">${
            scopeInfo.allFiles.length > 0
              ? esc(t('noFilterMatch'))
              : esc(scopeInfo.emptyText)
          }</div>`
        : files.map((f) => {
          const isOpen = isFileExpanded(scopeInfo.scope, f);
          const isOutlineOpen = state.openOutlines.has(cardKey(scopeInfo.scope, f.path));
          const hasBody = isOpen || (f.methods?.length > 0 && (state.viewMode === 'outline' || isOutlineOpen));
          const { dir, name } = splitPathParts(f.path);
          const shortDir = compactDir(dir);
          const badge = formatStatusBadge(f.status);

          const outlineBtnHtml = state.viewMode === 'diff' && !f.isDeleted && f.methods?.length > 0
            ? `<button class="outline-link ${isOutlineOpen ? 'active' : ''}" data-toggle-outline="${esc(f.path)}" title="${esc(t('outlineBtnTitle', { n: f.methods.length }))}"><span class="outline-fn">ƒ</span>${f.methods.length}</button>`
            : '';

          const quickDiffBtnHtml = selectedIdeObj?.supportsNativeDiff
            ? `<button class="quick-diff-btn" data-ide-diff-rel="${esc(f.path)}" data-ide-diff-old="${esc(f.oldPath || '')}" title="${esc(f.isDeleted ? t('ideDiffDeletedTitle', { ide: selectedIdeObj.name }) : t('ideDiffBtnTitle', { ide: selectedIdeObj.name }))}">Diff</button>`
            : '';

          const restRightHtml = f.isDeleted
            ? `<span class="muted-badge">${esc(t('deletedBadge'))}</span>
               <div class="file-stats">${f.removed ? `<span class="del">-${f.removed}</span>` : ''}</div>
               ${quickDiffBtnHtml}`
            : `<div class="file-stats">
                 ${f.added ? `<span class="add">+${f.added}</span>` : ''}
                 ${f.removed ? `<span class="del">-${f.removed}</span>` : ''}
               </div>
               ${quickDiffBtnHtml}
               <button class="quick-jump-icon" data-jump-file="${esc(f.absPath)}" data-jump-line="${f.firstChangedLine}" data-jump-label="${esc(name)}:L${f.firstChangedLine}" title="${esc(t('openInIdeTitle', { ide: selectedIdeObj?.name || 'IDE' }))}">↗</button>`;

          const statusStr = String(f.status || 'M').trim();
          const isNewForGitRewind = statusStr === '??' || statusStr === 'A' || statusStr.startsWith('A');
          const isRenamedForGitRewind = statusStr.includes('R');
          const rewindTip = scopeInfo.scope === 'turn'
            ? t('rewindFileTipTurn')
            : (isNewForGitRewind
                ? t('rewindFileTipNew')
                : (isRenamedForGitRewind ? t('rewindFileTipRename') : t('rewindFileTipHead')));
          const rewindFileBtn = `<button class="action-ghost action-rewind" data-rewind-file="${esc(f.path)}" title="${esc(rewindTip)}">↺</button>`;
          const isRewindConfirming = Boolean(state.rewindConfirm && state.rewindConfirm.relPath === f.path);

          const hoverActionsHtml = f.isDeleted
            ? `<span class="muted-badge">${esc(t('deletedBadge'))}</span>
               ${rewindFileBtn}
               ${selectedIdeObj?.supportsNativeDiff ? `<button class="action-ghost" data-ide-diff-rel="${esc(f.path)}" data-ide-diff-old="${esc(f.oldPath || '')}" title="${esc(t('ideDiffDeletedTitle', { ide: selectedIdeObj.name }))}">Diff</button>` : ''}`
            : `${outlineBtnHtml}
               ${rewindFileBtn}
               <button class="action-ghost" data-agy-file="${esc(f.absPath)}" title="${esc(t('previewBtnTitle'))}">${esc(t('previewBtn'))}</button>
               ${selectedIdeObj?.supportsNativeDiff ? `<button class="action-ghost" data-ide-diff-rel="${esc(f.path)}" data-ide-diff-old="${esc(f.oldPath || '')}" title="${esc(t('ideDiffBtnTitle', { ide: selectedIdeObj.name }))}">Diff</button>` : ''}
               <button class="action-primary" data-jump-file="${esc(f.absPath)}" data-jump-line="${f.firstChangedLine}" data-jump-label="${esc(name)}:L${f.firstChangedLine}" title="${esc(t('openBtnTitle', { ide: selectedIdeObj?.name || 'IDE' }))}">${esc(t('openBtn'))}</button>`;

          const confirmTurnTag = state.rewindConfirm?.turnNumber ? t('turnNth', { n: state.rewindConfirm.turnNumber }) : t('thisTurnTag');
          const fileConfirmDesc = scopeInfo.scope === 'turn'
            ? t('rewindFileConfirmTurn', { turnTag: esc(confirmTurnTag), path: esc(f.path) })
            : (isNewForGitRewind
                ? t('rewindFileConfirmNew', { path: esc(f.path) })
                : (isRenamedForGitRewind
                    ? t('rewindFileConfirmRename', { path: esc(f.path) })
                    : t('rewindFileConfirmHead', { path: esc(f.path) })));

          const fileRewindConfirmHtml = isRewindConfirming
            ? `<div class="rewind-confirm-bar">
                <span class="rewind-confirm-text">${fileConfirmDesc}</span>
                <div class="row">
                  <button class="btn btn-ghost" id="btn-rewind-cancel" ${state.rewindBusy ? 'disabled' : ''}>${esc(t('cancel'))}</button>
                  <button class="btn btn-warn" id="btn-rewind-confirm" ${state.rewindBusy || state.loading ? 'disabled' : ''}>${esc(state.rewindBusy ? t('rewinding') : t('confirmRevert'))}</button>
                </div>
              </div>`
            : '';

          return `<div class="file-card file-${badge.cls} ${f.isDeleted ? 'is-deleted' : ''} ${hasBody || isRewindConfirming ? '' : 'is-collapsed'} ${isOutlineOpen ? 'has-outline-open' : ''}">
            <div class="file-head" data-toggle-file="${esc(f.path)}" title="${esc(t('fileHeadTitle', { path: f.path }))}">
              <div class="file-title-group">
                <span class="chevron">${isOpen ? '▾' : '▸'}</span>
                <span class="status-letter ${badge.cls}" title="${esc(badge.tip)}">${badge.letter}</span>
                <span class="file-name">${esc(name)}</span>
                ${shortDir ? `<span class="file-dir-inline" title="${esc(dir)}">${esc(shortDir)}</span>` : ''}
                ${scopeInfo.scope === 'git' && f.touchedByAgent ? `<span class="agent-tag" title="${esc(t('agentTagTitle'))}">AI</span>` : ''}
                ${f.isGenerated ? `<span class="muted-badge">${esc(t('generatedBadge'))}</span>` : ''}
              </div>
              <div class="file-rest-right">${restRightHtml}</div>
              <div class="file-hover-actions">${hoverActionsHtml}</div>
            </div>
            ${fileRewindConfirmHtml}
            ${renderMethodsBlock(scopeInfo.scope, f)}
            ${isOpen ? renderExpandedDiff(scopeInfo.scope, f, name, selectedIdeObj) : ''}
          </div>`;
        }).join('');

    const isFiltered = state.filterQuery.trim().length > 0;
    const shownAdded = isFiltered ? files.reduce((s, f) => s + (f.added || 0), 0) : scopeInfo.totalAdded;
    const shownRemoved = isFiltered ? files.reduce((s, f) => s + (f.removed || 0), 0) : scopeInfo.totalRemoved;
    const largeBanner = scopeInfo.scope === 'git' && state.data?.diff?.diffTooLarge
      ? `<div class="hint" style="padding:4px 6px;margin-bottom:6px;border-radius:6px;background:var(--jp-bg-2);border:1px solid var(--jp-border)">${esc(t('largeBanner'))}</div>`
      : '';

    // Auto-clear hidden file-level rewind confirmation so polling never freezes if filtered out
    if (state.rewindConfirm?.relPath && !files.some((f) => f.path === state.rewindConfirm.relPath)) {
      state.rewindConfirm = null;
    }

    const lastUndo = state.data?.rewindInfo?.lastUndo || null;
    const undoPillHtml = lastUndo
      ? `<button class="undo-pill" data-undo-rewind="${esc(lastUndo.undoId)}" title="${esc(t('undoPillTitle', { label: lastUndo.label }))}">${esc(t('undoPill'))}</button>`
      : '';

    const allFilesExpanded = files.length > 0 && files.every((f) => isFileExpanded(scopeInfo.scope, f));
    const toggleAllBtnHtml = files.length > 1
      ? `<button class="summary-pill-btn" id="btn-toggle-all-files" title="${esc(allFilesExpanded ? t('collapseAllTitle') : t('expandAllTitle'))}">${esc(allFilesExpanded ? t('collapseAllBtn') : t('expandAllBtn'))}</button>`
      : '';
    const openAllDiffBtnHtml = files.length > 0 && selectedIdeObj?.installed
      ? `<button class="summary-pill-btn primary" id="btn-open-all-diff" title="${esc(t('openAllDiffTitle', { ide: selectedIdeObj.name }))}">${esc(t('openAllDiffBtn', { ide: selectedIdeObj.shortName || selectedIdeObj.name }))}</button>`
      : '';

    filesHost.innerHTML = `
      ${largeBanner}
      <div class="summary-bar" style="margin-bottom:8px">
        <span class="summary-left">
          <span>${esc(t('summaryFiles', { shown: files.length, totalPart: files.length !== scopeInfo.allFiles.length ? ` / ${scopeInfo.allFiles.length}` : '' }))}</span>
          <span class="add">+${shownAdded}</span> <span class="del">-${shownRemoved}</span>
        </span>
        <span class="summary-right">
          ${undoPillHtml}
          ${toggleAllBtnHtml}
          ${openAllDiffBtnHtml}
        </span>
      </div>
      <div class="files-list">${filesHtml}</div>
    `;

    restoreHorizontalScrolls(filesHost, hScrolls);
    if (savedScrollY > 0) window.scrollTo(0, savedScrollY);
  }

  function renderChrome() {
    ensureShellMounted();
    syncDocLang();
    const chromeHost = document.getElementById('chrome-host');
    if (!chromeHost) return;

    const ides = state.data?.ides || [];
    const diff = state.data?.diff || null;
    const turnView = state.data?.turnView || null;
    const sessionView = state.data?.sessionView || null;
    const scopeInfo = getActiveScopeInfo();
    const recentWorkspaces = state.data?.recentWorkspaces || [];
    const selectedIdeObj = ides.find((i) => i.id === state.selectedIde);
    const repoName = state.workspace ? state.workspace.split(/[\\/]/).filter(Boolean).pop() : t('noRepo');

    const selectedDotCls = selectedIdeObj?.running ? 'running' : (selectedIdeObj?.installed ? 'installed' : '');
    const ideOptionsHtml = ides.length
      ? ides.map((ide) => {
          const suffix = ide.installed ? '' : t('ideMissingSuffix');
          return `<option value="${esc(ide.id)}" ${state.selectedIde === ide.id ? 'selected' : ''} ${ide.installed ? '' : 'disabled'}>${esc(ide.shortName || ide.name)}${esc(suffix)}</option>`;
        }).join('')
      : `<option value="">${esc(t('detectingIdes'))}</option>`;
    const openedHere = Boolean(selectedIdeObj && state.data?.openedByIde && state.data.openedByIde === selectedIdeObj.id);
    const idePickerTitle = selectedIdeObj
      ? `${selectedIdeObj.name}${selectedIdeObj.running ? t('ideRunningSuffix') : ''}${openedHere ? t('ideOpenedHereSuffix') : ''}${selectedIdeObj.cliPath || selectedIdeObj.appPath ? ` · ${selectedIdeObj.cliPath || selectedIdeObj.appPath}` : ''}`
      : t('selectIdeTitle');

    const turnCount = turnView?.totalFiles || 0;
    const sessionCount = sessionView?.totalFiles || 0;
    const gitCount = diff?.codeFilesCount ?? diff?.totalFiles ?? 0;

    const selectedTurnNum = turnView?.selectedTurn?.turnNumber || null;
    const turnSnapMeta = selectedTurnNum ? state.data?.rewindInfo?.turnSnapshots?.[selectedTurnNum] : null;
    const isTurnRewindConfirming = Boolean(state.rewindConfirm && !state.rewindConfirm.relPath && state.rewindConfirm.scope === 'turn');

    const snapHintText = turnSnapMeta?.hasExactSnapshot
      ? t('snapExact')
      : (turnSnapMeta?.hasPartialSnapshot
          ? t('snapPartial', { a: turnSnapMeta.snapshotFiles, b: turnSnapMeta.totalFiles })
          : t('snapReverse'));
    const overlapWarning = turnSnapMeta?.laterOverlapCount > 0
      ? t('overlapWarn', { n: turnSnapMeta.laterOverlapCount })
      : '';

    const turnSelectorHtml = scopeInfo.scope === 'turn' && turnView?.turnsMeta?.length > 0
      ? `<div class="turn-bar">
          <select class="turn-select" id="sel-turn" title="${esc(t('turnSelectTitle'))}">
            ${[...turnView.turnsMeta].reverse().map((tm, idx) => {
              const isSelected = turnView.selectedTurn?.turnNumber === tm.turnNumber;
              const prefix = idx === 0 ? t('turnLatest') : t('turnNth', { n: tm.turnNumber });
              const tSnap = state.data?.rewindInfo?.turnSnapshots?.[tm.turnNumber];
              const snapTag = tSnap?.hasExactSnapshot ? ' · ⏱' : (tSnap?.hasPartialSnapshot ? ' · ◷' : '');
              return `<option value="${tm.turnNumber}" ${isSelected ? 'selected' : ''}>${esc(prefix)} · ${esc(tm.prompt)} (${esc(t('turnFilesUnit', { n: tm.fileCount }))}${snapTag})</option>`;
            }).join('')}
          </select>
          <button class="btn-rewind-turn ${isTurnRewindConfirming ? 'active' : ''}" id="btn-rewind-turn" title="${esc(turnSnapMeta?.hasExactSnapshot ? t('rewindTurnTipExact') : t('rewindTurnTipFallback'))}">
            <span class="rewind-dot ${turnSnapMeta?.hasExactSnapshot ? 'exact' : ''}"></span>
            <span>${esc(t('rewindTurnBtn'))}</span>
          </button>
        </div>
        ${isTurnRewindConfirming ? `<div class="rewind-confirm-bar rounded">
          <span class="rewind-confirm-text">${t('rewindTurnConfirm', { n: selectedTurnNum, count: turnView.totalFiles, mode: esc(snapHintText), overlap: esc(overlapWarning) })}</span>
          <div class="row">
            <button class="btn btn-ghost" id="btn-rewind-cancel" ${state.rewindBusy ? 'disabled' : ''}>${esc(t('cancel'))}</button>
            <button class="btn btn-warn" id="btn-rewind-confirm" ${state.rewindBusy || state.loading ? 'disabled' : ''}>${esc(state.rewindBusy ? t('rewinding') : t('confirmRewind'))}</button>
          </div>
        </div>` : ''}`
      : '';

    const targets = state.data?.targets || [];
    const projectGroups = state.data?.projectGroups || [];
    const hasProjectTabs = projectGroups.length > 1;
    const activeProjectGroupId = state.data?.activeProjectGroupId || projectGroups[0]?.id || '';
    const activeProjectGroup = projectGroups.find((g) => g.id === activeProjectGroupId) || projectGroups[0] || null;
    const scopedTargets = hasProjectTabs && activeProjectGroup
      ? targets.filter((tgt) => tgt.projectGroupId === activeProjectGroup.id)
      : targets;
    const visibleTargets = scopedTargets.length > 0 ? scopedTargets : targets;
    const showRepoInTarget = !hasProjectTabs
      ? Boolean(state.data?.hasMultipleProjects)
      : Boolean(activeProjectGroup?.isOther);

    const projectTabsHtml = hasProjectTabs
      ? `<div class="project-tabs" role="tablist" aria-label="${esc(t('projectTabsAria'))}">
          ${projectGroups.map((g) => {
            const isActive = g.id === activeProjectGroup?.id;
            const label = g.isOther ? t('projectOther') : g.name;
            const count = scopeInfo.scope === 'git'
              ? (g.dirtyCount || 0)
              : (g.sessionCount || g.dirtyCount || 0);
            const titleText = g.isOther
              ? t('projectOtherTitle', {
                  list: (g.targets || []).map((p) => p.split(/[\\/]/).filter(Boolean).pop() || p).join(', '),
                })
              : t('projectGroupTitle', { name: g.name, path: g.rootPath });
            return `<button class="project-tab ${isActive ? 'active' : ''} ${g.isOther ? 'is-other' : ''}" role="tab" aria-selected="${isActive ? 'true' : 'false'}" data-project-group="${esc(g.id)}" title="${esc(titleText)}">
              <span class="project-tab-name">${esc(label)}</span>
              ${count > 0 ? `<span class="project-tab-count">${count}</span>` : ''}
            </button>`;
          }).join('')}
        </div>`
      : '';

    const formatTargetOption = (tgt) => {
      const count = scopeInfo.scope === 'git'
        ? (tgt.dirtyCount || 0)
        : (tgt.sessionCount || tgt.dirtyCount || 0);
      const countSuffix = count > 0 ? ` (${count})` : '';
      if (tgt.kind === 'worktree') {
        const branchPart = tgt.branch && tgt.branch !== tgt.worktreeName ? ` · ${tgt.branch}` : '';
        const repoSuffix = showRepoInTarget ? ` · ${tgt.repoName}` : '';
        return `⎇ ${tgt.worktreeName}${branchPart}${repoSuffix}${countSuffix}`;
      }
      if (!showRepoInTarget && hasProjectTabs) {
        return `${tgt.branch || tgt.repoName}${countSuffix}`;
      }
      const branchPart = tgt.branch ? ` · ${tgt.branch}` : '';
      return `${tgt.repoName}${branchPart}${countSuffix}`;
    };
    const singleTargetLabel = hasProjectTabs && !activeProjectGroup?.isOther
      ? (diff?.branch || visibleTargets[0]?.worktreeName || repoName)
      : `${repoName}${diff?.branch ? ` · ${diff.branch}` : ''}`;
    const targetPillHtml = visibleTargets.length > 1
      ? `<div class="target-picker" title="${esc(t('selectTargetTitle', { path: state.workspace }))}">
          <select class="target-select" id="sel-target" aria-label="${esc(t('selectTargetAria'))}">
            ${visibleTargets.map((tgt) => `<option value="${esc(tgt.root)}" ${tgt.root === state.workspace ? 'selected' : ''}>${esc(formatTargetOption(tgt))}</option>`).join('')}
          </select>
        </div>`
      : `<span class="branch-pill" title="${esc(state.workspace)}">${esc(singleTargetLabel)}</span>`;

    chromeHost.innerHTML = `<div style="display:flex;flex-direction:column;gap:8px">
      ${projectTabsHtml}
      <div class="topbar">
        <div class="topbar-left">
          <div class="ide-picker" title="${esc(idePickerTitle)}">
            <span class="status-dot ${selectedDotCls}"></span>
            <select class="ide-select" id="sel-ide" aria-label="${esc(t('selectIdeAria'))}">${ideOptionsHtml}</select>
          </div>
          ${targetPillHtml}
        </div>
        <div class="topbar-actions">
          <button class="icon-btn ${state.autoRefresh ? 'active' : ''}" id="btn-auto" title="${esc(state.autoRefresh ? t('autoRefreshOn') : t('autoRefreshOff'))}">
            <span class="live-dot ${state.autoRefresh ? 'on' : ''}"></span>
          </button>
          <button class="icon-btn ${state.showWsEditor ? 'active' : ''}" id="btn-toggle-ws" title="${esc(t('switchWsTitle'))}">📁</button>
          <button class="icon-btn ${state.showSettings ? 'active' : ''}" id="btn-toggle-settings" title="${esc(t('settingsTitle'))}">⚙</button>
          <button class="icon-btn" id="btn-refresh" ${state.loading ? 'disabled' : ''} title="${esc(t('refreshTitle'))}">↻</button>
        </div>
      </div>

      ${state.showWsEditor ? `<div class="card">
        <div class="ws-bar">
          <input class="ws-input" id="ws-input" value="${esc(state.workspace)}" placeholder="/path/to/your/repo" list="ws-datalist" />
          <datalist id="ws-datalist">${recentWorkspaces.map((w) => `<option value="${esc(w)}"></option>`).join('')}</datalist>
          <button class="btn btn-primary" id="btn-ws-apply">${esc(t('switchBtn'))}</button>
        </div>
      </div>` : ''}

      <div class="scope-tabs">
        <button class="scope-tab ${scopeInfo.scope === 'turn' ? 'active' : ''}" data-scope="turn" title="${esc(t('scopeTurnTitle'))}">
          <span>${esc(t('scopeTurn'))}</span>
          <span class="scope-count">${turnCount}</span>
        </button>
        <button class="scope-tab ${scopeInfo.scope === 'session' ? 'active' : ''}" data-scope="session" title="${esc(t('scopeSessionTitle'))}">
          <span>${esc(t('scopeSession'))}</span>
          <span class="scope-count">${sessionCount}</span>
        </button>
        <button class="scope-tab ${scopeInfo.scope === 'git' ? 'active' : ''}" data-scope="git" title="${esc(t('scopeGitTitle'))}">
          <span>${esc(t('scopeGit'))}</span>
          <span class="scope-count">${gitCount}</span>
        </button>
      </div>

      ${turnSelectorHtml}
      ${state.showSettings ? renderSettingsPanel() : ''}
    </div>`;

    const peekHost = document.getElementById('chrome-peek-host');
    if (peekHost) {
      const activeScopeLabel = scopeInfo.scope === 'turn'
        ? `${t('scopeTurn')} ${turnCount}`
        : (scopeInfo.scope === 'session' ? `${t('scopeSession')} ${sessionCount}` : `${t('scopeGit')} ${gitCount}`);
      const peekProjLabel = hasProjectTabs && activeProjectGroup
        ? (activeProjectGroup.isOther ? t('projectOther') : activeProjectGroup.name)
        : repoName;
      const peekBranch = diff?.branch ? ` · ${diff.branch}` : '';
      peekHost.innerHTML = `<div class="dock-peek-left">
        <span class="status-dot ${selectedDotCls}"></span>
        <span class="dock-peek-ide">${esc(selectedIdeObj?.shortName || selectedIdeObj?.name || 'IDE')}</span>
        <span class="dock-peek-sep">·</span>
        <span class="dock-peek-target">${esc(peekProjLabel)}${esc(peekBranch)}</span>
        <span class="dock-peek-scope">${esc(activeScopeLabel)}</span>
      </div>
      <span class="dock-peek-chevron">▾</span>`;
    }

    const filterInput = document.getElementById('filter-input');
    if (filterInput && !imeComposing && filterInput.value !== state.filterQuery) {
      filterInput.value = state.filterQuery;
    }
    syncStickyDock();
  }

  function render() {
    renderChrome();
    renderFiles();
    renderToast();
  }

  function bindDelegatedEvents(rootEl) {
    // Persistent filter input with full CJK/Pinyin IME composition support
    const filterInput = rootEl.querySelector('#filter-input');
    if (filterInput) {
      filterInput.addEventListener('compositionstart', () => {
        imeComposing = true;
      });
      filterInput.addEventListener('compositionend', (e) => {
        imeComposing = false;
        clearTimeout(filterDebounceTimer);
        state.filterQuery = e.target.value;
        renderFiles();
      });
      filterInput.addEventListener('input', (e) => {
        if (e.isComposing || imeComposing) return;
        state.filterQuery = e.target.value;
        clearTimeout(filterDebounceTimer);
        filterDebounceTimer = setTimeout(() => renderFiles(), 90);
      });
    }

    // Keep settingsDraft & comment draft synced live on text inputs without losing work on async redraws
    rootEl.addEventListener('input', (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (target.id === 'comment-textarea' && state.commentTarget) {
        state.commentTarget.draft = target.value;
        return;
      }
      if (!state.settingsDraft) return;
      const cliKey = target.getAttribute('data-draft-cli');
      if (cliKey) {
        state.settingsDraft.customCliPaths[cliKey] = target.value;
        return;
      }
      const customKey = target.getAttribute('data-draft-custom');
      if (customKey) {
        state.settingsDraft.customIde[customKey] = target.value;
      }
    });

    // Delegated change handler (IDE selector, Target switcher & Turn selector)
    rootEl.addEventListener('change', (e) => {
      const target = e.target;
      if (!target) return;
      if (target.id === 'sel-ide' && target.value) {
        selectIde(target.value);
        target.blur?.();
      } else if (target.id === 'sel-target' && target.value) {
        state.commentTarget = null;
        state.rewindConfirm = null;
        loadDiff({ targetOverride: target.value, force: true });
        target.blur?.();
      } else if (target.id === 'sel-turn') {
        state.selectedTurn = Number(target.value) || null;
        state.commentTarget = null;
        state.rewindConfirm = null;
        state.etag = '';
        loadDiff({ force: true });
        target.blur?.();
      }
    });

    // Delegated keydown handler
    rootEl.addEventListener('keydown', (e) => {
      const target = e.target;
      if (!target) return;
      if (target.id === 'ws-input' && e.key === 'Enter') {
        const val = target.value.trim();
        if (val) {
          state.showWsEditor = false;
          loadDiff({ anchorOverride: val, targetOverride: val, force: true });
        }
      } else if (target.id === 'comment-textarea') {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          submitReviewComment(target.value || '');
        } else if (e.key === 'Escape') {
          state.commentTarget = null;
          renderFiles();
        }
      }
    });

    // Single delegated click handler for all buttons, switches, cards, hunks, and diff lines
    rootEl.addEventListener('click', async (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;

      const btn = target.closest('button, [role="switch"], [data-toggle-file], [data-ide-diff-rel], [data-jump-file]');
      if (!btn) return;

      if (btn.id === 'btn-refresh') {
        loadDiff({ force: true });
        return;
      }
      if (btn.id === 'btn-auto') {
        state.autoRefresh = !state.autoRefresh;
        renderChrome();
        try {
          await apiPost('/api/prefs', { autoRefresh: state.autoRefresh });
        } catch {
          // ignore
        }
        return;
      }
      if (btn.id === 'btn-toggle-ws') {
        state.showWsEditor = !state.showWsEditor;
        renderChrome();
        if (state.showWsEditor) {
          window.scrollTo({ top: 0 });
          document.getElementById('ws-input')?.focus();
        }
        return;
      }
      if (btn.id === 'btn-toggle-settings') {
        if (state.showSettings) {
          state.showSettings = false;
          state.settingsDraft = null;
          render();
        } else {
          window.scrollTo({ top: 0 });
          openSettingsDrawer();
        }
        return;
      }
      if (btn.id === 'btn-close-settings' || btn.id === 'btn-cancel-settings') {
        state.showSettings = false;
        state.settingsDraft = null;
        render();
        return;
      }
      if (btn.id === 'btn-toggle-cli-overrides') {
        state.showCliOverrides = !state.showCliOverrides;
        renderChrome();
        return;
      }
      if (btn.id === 'btn-toggle-custom-ide' && state.settingsDraft) {
        state.settingsDraft.customIde.enabled = !state.settingsDraft.customIde.enabled;
        renderChrome();
        return;
      }
      if (btn.id === 'btn-clean-storage') {
        triggerStorageClean();
        return;
      }
      if (btn.id === 'btn-reset-settings' && state.settingsDraft) {
        const clearedCli = {};
        for (const k of Object.keys(state.settingsDraft.customCliPaths || {})) clearedCli[k] = '';
        for (const k of Object.keys(state.data?.prefs?.customCliPaths || {})) clearedCli[k] = '';
        state.settingsDraft = {
          defaultMode: 'cli',
          jetbrainsProjectArg: 'auto',
          uiLang: 'auto',
          maxStorageMb: 64,
          customCliPaths: clearedCli,
          customIde: { enabled: false, name: t('customIdeDefaultName'), jumpCmd: '', diffCmd: '' },
        };
        render();
        showToast({ ok: true, text: t('toastResetDone'), cmd: '' }, { autoHideMs: 3000 });
        return;
      }
      if (btn.id === 'btn-save-settings' && state.settingsDraft) {
        const draft = state.settingsDraft;
        const customCliPaths = {};
        for (const [k, v] of Object.entries(draft.customCliPaths || {})) {
          customCliPaths[k] = String(v || '').trim();
        }
        const payload = {
          defaultMode: draft.defaultMode,
          jetbrainsProjectArg: draft.jetbrainsProjectArg,
          uiLang: draft.uiLang || 'auto',
          maxStorageMb: Number(draft.maxStorageMb) || 64,
          customCliPaths,
          customIde: {
            enabled: Boolean(draft.customIde.enabled),
            name: (draft.customIde.name || '').trim() || t('customIdeDefaultName'),
            jumpCmd: (draft.customIde.jumpCmd || '').trim(),
            diffCmd: (draft.customIde.diffCmd || '').trim(),
          },
        };
        try {
          const res = await apiPost('/api/prefs', payload);
          state.mode = payload.defaultMode;
          state.jetbrainsProjectArg = payload.jetbrainsProjectArg;
          state.uiLang = payload.uiLang;
          if (res.storage) state.storageStats = res.storage;
          state.showSettings = false;
          state.settingsDraft = null;
          if (state.data && res.ides) {
            state.data.ides = res.ides;
            state.data.prefs = res.prefs;
            ensureValidSelectedIde(res.ides, state.data.recommendedIde);
          }
          if (res.invalidCliPaths?.length) {
            showToast(
              { ok: false, text: t('toastSavedInvalidCli', { list: res.invalidCliPaths.join(', ') }), cmd: '' },
              { autoHideMs: 5500 },
            );
          } else {
            showToast({ ok: true, text: t('toastSavedOk'), cmd: '' }, { autoHideMs: 3000 });
          }
          render();
          loadDiff({ force: true });
        } catch (err) {
          showToast({ ok: false, text: t('toastSaveFailed', { err: err?.message || err }), cmd: '' });
        }
        return;
      }

      const setLang = btn.getAttribute('data-set-lang');
      if (setLang && state.settingsDraft) {
        state.settingsDraft.uiLang = setLang;
        render();
        return;
      }

      const setMode = btn.getAttribute('data-set-mode');
      if (setMode && state.settingsDraft) {
        state.settingsDraft.defaultMode = setMode;
        renderChrome();
        return;
      }
      const setJb = btn.getAttribute('data-set-jb');
      if (setJb && state.settingsDraft) {
        state.settingsDraft.jetbrainsProjectArg = setJb;
        renderChrome();
        return;
      }
      const setQuota = btn.getAttribute('data-set-quota');
      if (setQuota && state.settingsDraft) {
        state.settingsDraft.maxStorageMb = Number(setQuota) || 64;
        renderChrome();
        return;
      }
      const presetKey = btn.getAttribute('data-preset-ide');
      if (presetKey && CUSTOM_IDE_PRESETS[presetKey] && state.settingsDraft) {
        state.settingsDraft.customIde = {
          ...state.settingsDraft.customIde,
          enabled: true,
          ...CUSTOM_IDE_PRESETS[presetKey],
        };
        renderChrome();
        return;
      }

      if (btn.id === 'btn-ws-apply') {
        const val = document.getElementById('ws-input')?.value?.trim();
        if (val) {
          state.showWsEditor = false;
          loadDiff({ anchorOverride: val, targetOverride: val, force: true });
        }
        return;
      }
      if (btn.id === 'btn-view-mode') {
        const hadConfirm = Boolean(state.rewindConfirm);
        state.viewMode = state.viewMode === 'diff' ? 'outline' : 'diff';
        state.collapsedByUser.clear();
        state.expandedByUser.clear();
        state.openOutlines.clear();
        state.commentTarget = null;
        state.rewindConfirm = null;
        if (hadConfirm) render();
        else renderFiles();
        return;
      }
      if (btn.id === 'btn-hide-noise') {
        const hadConfirm = Boolean(state.rewindConfirm);
        state.hideNoise = !state.hideNoise;
        state.rewindConfirm = null;
        if (hadConfirm) render();
        else renderFiles();
        return;
      }
      if (btn.id === 'btn-comment-cancel') {
        state.commentTarget = null;
        renderFiles();
        return;
      }
      if (btn.id === 'btn-comment-send') {
        submitReviewComment(document.getElementById('comment-textarea')?.value || '');
        return;
      }

      const projectGroupId = btn.getAttribute('data-project-group');
      if (projectGroupId) {
        const groups = state.data?.projectGroups || [];
        const group = groups.find((g) => g.id === projectGroupId);
        if (group) {
          const remembered = state.lastTargetByGroup.get(projectGroupId);
          const groupTargets = Array.isArray(group.targets) ? group.targets : [];
          const nextTarget = (remembered && groupTargets.includes(remembered))
            ? remembered
            : (group.defaultTarget || groupTargets[0] || '');
          if (nextTarget && nextTarget !== state.workspace) {
            state.commentTarget = null;
            state.rewindConfirm = null;
            loadDiff({ targetOverride: nextTarget, force: true });
          }
        }
        return;
      }

      const scopeAttr = btn.getAttribute('data-scope');
      if (scopeAttr) {
        state.scope = scopeAttr;
        state.commentTarget = null;
        state.rewindConfirm = null;
        render();
        return;
      }

      if (btn.id === 'btn-rewind-turn') {
        if (state.loading) return;
        const tv = state.data?.turnView;
        const turnNum = tv?.selectedTurn?.turnNumber;
        if (!turnNum) return;
        if (state.rewindConfirm && !state.rewindConfirm.relPath) {
          state.rewindConfirm = null;
        } else {
          state.rewindConfirm = {
            scope: 'turn',
            turnNumber: turnNum,
            relPath: '',
            fileName: '',
            fileCount: tv.totalFiles || 0,
            hasExactSnapshot: Boolean(state.data?.rewindInfo?.turnSnapshots?.[turnNum]?.hasExactSnapshot),
          };
        }
        render();
        return;
      }
      if (btn.id === 'btn-rewind-cancel') {
        state.rewindConfirm = null;
        render();
        return;
      }
      if (btn.id === 'btn-rewind-confirm') {
        executeRewindConfirm();
        return;
      }

      const undoId = btn.getAttribute('data-undo-rewind');
      if (undoId) {
        e.stopPropagation();
        triggerUndoRewind(undoId);
        return;
      }

      const rewindFilePath = btn.getAttribute('data-rewind-file');
      if (rewindFilePath && renderCtx.scopeInfo) {
        e.stopPropagation();
        if (state.loading) return;
        const f = renderCtx.fileByPath.get(rewindFilePath);
        if (!f) return;
        if (state.rewindConfirm && state.rewindConfirm.relPath === rewindFilePath) {
          state.rewindConfirm = null;
        } else {
          const { name } = splitPathParts(f.path);
          // Bind to the ACTUALLY RENDERED turnNumber (never state.selectedTurn while a turn-switch load is in flight!)
          const renderedTurnNum = state.data?.turnView?.selectedTurn?.turnNumber || null;
          state.rewindConfirm = {
            scope: renderCtx.scopeInfo.scope,
            turnNumber: renderCtx.scopeInfo.scope === 'turn' ? renderedTurnNum : null,
            relPath: f.path,
            fileName: name,
            absPath: f.absPath,
            fileCount: 1,
          };
        }
        render();
        return;
      }

      const impactPath = btn.getAttribute('data-impact-path');
      if (impactPath) {
        e.stopPropagation();
        toggleImpactDrawer({
          drawerId: btn.getAttribute('data-impact-drawer') || '',
          relPath: impactPath,
          symbolName: btn.getAttribute('data-impact-sym') || '',
          className: btn.getAttribute('data-impact-cls') || '',
          kind: btn.getAttribute('data-impact-kind') || '',
          line: Number(btn.getAttribute('data-impact-line')) || 0,
        });
        return;
      }

      const impactCloseKey = btn.getAttribute('data-impact-close');
      if (impactCloseKey) {
        e.stopPropagation();
        state.openImpacts.delete(impactCloseKey);
        renderFiles();
        return;
      }

      const impactSendKey = btn.getAttribute('data-impact-send');
      if (impactSendKey) {
        e.stopPropagation();
        sendImpactToAgy(impactSendKey);
        return;
      }

      const impactToggleImportsKey = btn.getAttribute('data-impact-toggle-imports');
      if (impactToggleImportsKey) {
        e.stopPropagation();
        const entry = state.impactCache.get(impactToggleImportsKey);
        if (entry) {
          entry.showImports = !entry.showImports;
          renderFiles();
        }
        return;
      }

      const commentFile = btn.getAttribute('data-comment-file');
      if (commentFile) {
        e.stopPropagation();
        state.commentTarget = {
          rowKey: btn.getAttribute('data-comment-row') || '',
          absPath: commentFile,
          relPath: btn.getAttribute('data-comment-rel') || '',
          line: Number(btn.getAttribute('data-comment-line')) || 1,
          label: btn.getAttribute('data-comment-label') || '',
          codeLine: btn.getAttribute('data-comment-code') || '',
        };
        renderFiles();
        document.getElementById('comment-textarea')?.focus();
        return;
      }

      const outlinePath = btn.getAttribute('data-toggle-outline');
      if (outlinePath && renderCtx.scopeInfo) {
        e.stopPropagation();
        const key = cardKey(renderCtx.scopeInfo.scope, outlinePath);
        if (state.openOutlines.has(key)) state.openOutlines.delete(key);
        else state.openOutlines.add(key);
        renderFiles();
        return;
      }

      const loadFullPath = btn.getAttribute('data-load-full');
      if (loadFullPath && renderCtx.scopeInfo) {
        e.stopPropagation();
        fetchSingleFileDiff(renderCtx.scopeInfo.scope, loadFullPath, {
          full: true,
          oldPath: btn.getAttribute('data-load-old') || '',
        });
        return;
      }

      if (btn.id === 'btn-toggle-all-files' && renderCtx.scopeInfo) {
        const scope = renderCtx.scopeInfo.scope;
        const list = [...renderCtx.fileByPath.values()];
        const allOpen = list.length > 0 && list.every((f) => isFileExpanded(scope, f));
        if (allOpen) {
          for (const f of list) {
            const k = cardKey(scope, f.path);
            state.expandedByUser.delete(k);
            state.collapsedByUser.add(k);
          }
          state.commentTarget = null;
          renderFiles();
        } else {
          const toFetch = [];
          for (const f of list) {
            const k = cardKey(scope, f.path);
            state.collapsedByUser.delete(k);
            state.expandedByUser.add(k);
            if (!getCachedDiff(scope, f)) toFetch.push(f);
          }
          renderFiles();
          if (toFetch.length > 0) {
            const reqGen = cacheGen;
            let cursor = 0;
            const runWorker = async () => {
              while (cursor < toFetch.length && reqGen === cacheGen) {
                const item = toFetch[cursor++];
                await fetchSingleFileDiff(scope, item.path, { full: false, oldPath: item.oldPath || '' });
              }
            };
            const workers = Math.min(4, toFetch.length);
            for (let i = 0; i < workers; i++) runWorker();
          }
        }
        return;
      }

      if (btn.id === 'btn-open-all-diff') {
        triggerOpenAllDiff();
        return;
      }

      const ideDiffRel = btn.getAttribute('data-ide-diff-rel');
      if (ideDiffRel) {
        if (btn.classList.contains('diff-line') && hasActiveSelection()) return;
        e.stopPropagation();
        triggerIdeDiff(ideDiffRel, btn.getAttribute('data-ide-diff-old') || '');
        return;
      }

      const agyFile = btn.getAttribute('data-agy-file');
      if (agyFile) {
        e.stopPropagation();
        openInAgy(agyFile);
        return;
      }

      const togglePath = btn.getAttribute('data-toggle-file');
      if (togglePath && renderCtx.scopeInfo) {
        if (target.closest('.file-hover-actions')) return;
        const f = renderCtx.fileByPath.get(togglePath);
        if (f) toggleFileDiff(renderCtx.scopeInfo.scope, f);
        return;
      }

      const jumpFile = btn.getAttribute('data-jump-file');
      if (jumpFile) {
        if ((btn.classList.contains('diff-line') || btn.classList.contains('impact-row')) && hasActiveSelection()) return;
        e.stopPropagation();
        triggerJump(
          jumpFile,
          Number(btn.getAttribute('data-jump-line')) || 1,
          btn.getAttribute('data-jump-label') || '',
        );
      }
    });
  }

  if (typeof window.sidecar?.onWorkspaceChange === 'function') {
    window.sidecar.onWorkspaceChange((uris) => {
      const paths = Array.isArray(uris) ? uris.map(uriToPath).filter(Boolean) : [];
      const nextWs = paths[0] || '';
      const nextExtras = paths.slice(1);
      const extrasChanged = nextExtras.join('\0') !== state.extraClientWorkspaces.join('\0');
      if (nextWs && (nextWs !== state.clientWorkspace || extrasChanged)) {
        state.clientWorkspace = nextWs;
        state.extraClientWorkspaces = nextExtras;
        state.anchorWorkspace = nextWs;
        state.manualTargetByConv.clear();
        state.lastTargetByGroup.clear();
        state.selectedTurn = null;
        state.rewindConfirm = null;
        state.etag = '';
        loadDiff({ anchorOverride: nextWs, force: true });
      }
    });
  }

  let pollTimer = null;
  function schedulePoll() {
    clearTimeout(pollTimer);
    const delay = document.hidden ? POLL_HIDDEN_MS : POLL_ACTIVE_MS;
    pollTimer = setTimeout(async () => {
      if (canBackgroundRefresh()) {
        await loadDiff({ force: false });
      }
      schedulePoll();
    }, delay);
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && canBackgroundRefresh()) {
      loadDiff({ force: false });
    }
    schedulePoll();
  });

  render();
  (async () => {
    try {
      if (typeof window.sidecar?.getWorkspaceUris === 'function') {
        const uris = await Promise.race([
          window.sidecar.getWorkspaceUris(),
          new Promise((r) => setTimeout(() => r([]), 500)),
        ]);
        const paths = Array.isArray(uris) ? uris.map(uriToPath).filter(Boolean) : [];
        if (paths[0]) {
          state.clientWorkspace = paths[0];
          state.extraClientWorkspaces = paths.slice(1);
        }
      }
      if (!state.clientWorkspace) {
        const urlWs = new URLSearchParams(location.search).get('workspace') || '';
        if (urlWs) state.clientWorkspace = urlWs;
      }
    } catch {
      // ignore
    }
    await loadDiff({ anchorOverride: state.clientWorkspace || undefined, force: true });
    schedulePoll();
  })();
})();
