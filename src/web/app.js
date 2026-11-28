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
  let toastTimer = null;
  let filterDebounceTimer = null;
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
    selectedIde: '',
    savedIde: '',
    mode: 'cli',
    jetbrainsProjectArg: 'auto',
    autoRefresh: true,
    scope: 'auto', // 'auto' | 'turn' | 'session' | 'git'
    selectedTurn: null,
    viewMode: 'diff', // 'diff' | 'outline'
    hideNoise: true,
    filterQuery: '',
    showSettings: false,
    showCliOverrides: false,
    settingsDraft: null,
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

  function uriToPath(uri) {
    const raw = String(uri || '').replace(/^file:\/\//, '');
    try {
      const decoded = decodeURIComponent(raw);
      return /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
    } catch {
      return raw;
    }
  }

  function pathToFileUri(absPath) {
    const posix = String(absPath || '').replace(/\\/g, '/');
    const prefixed = /^[A-Za-z]:\//.test(posix) ? `/${posix}` : posix;
    const encoded = encodeURIComponent(prefixed).replace(/%2F/g, '/').replace(/%3A/gi, ':');
    return `file://${encoded}`;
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
    host.innerHTML = `<div class="toast ${state.toast.ok ? 'ok' : 'err'}">
      <div class="toast-body">
        <div>${esc(state.toast.text)}</div>
        ${state.toast.cmd ? `<code title="${esc(state.toast.cmd)}">${esc(state.toast.cmd)}</code>` : ''}
      </div>
      <button class="toast-close" id="btn-toast-close" title="关闭提示">×</button>
    </div>`;
    host.querySelector('#btn-toast-close')?.addEventListener('click', () => {
      clearTimeout(toastTimer);
      state.toast = null;
      renderToast();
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
      customCliPaths: cliPaths,
      customIde: {
        enabled: Boolean(prefs.customIde?.enabled),
        name: prefs.customIde?.name || '自定义 IDE',
        jumpCmd: prefs.customIde?.jumpCmd || '',
        diffCmd: prefs.customIde?.diffCmd || '',
      },
    };
    state.showCliOverrides = Object.values(cliPaths).some((v) => Boolean(String(v || '').trim()));
    state.commentTarget = null;
    state.showSettings = true;
    renderChrome();
  }

  function effectiveScope() {
    if (state.scope !== 'auto') return state.scope;
    if (state.data?.turnView?.hasTurns) return 'turn';
    return 'git';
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
      // Drop stale response if user switched workspaces while request was in flight
      if (state.workspace !== reqWorkspace) return;
      state.fileDiffCache.set(key, {
        loading: false,
        loadingFull: false,
        error: res.ok ? '' : (res.error || '加载失败'),
        hunks: res.hunks || [],
        truncated: Boolean(res.truncated),
        omittedLines: res.omittedLines || 0,
        totalLines: res.totalLines || 0,
        reason: res.reason || '',
      });
    } catch (err) {
      if (state.workspace !== reqWorkspace) return;
      state.fileDiffCache.set(key, {
        ...(prevEntry || {}),
        loading: false,
        loadingFull: false,
        error: err?.message || '加载失败',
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

  async function loadDiff({ workspaceOverride, force = false } = {}) {
    const seq = ++loadSeq;
    const switchingWs = workspaceOverride !== undefined && workspaceOverride !== state.workspace;
    if (switchingWs) {
      state.selectedTurn = null;
      state.etag = '';
    }
    if (force) {
      state.loading = true;
      render();
    }
    try {
      const ws = workspaceOverride !== undefined ? workspaceOverride : (state.workspace || state.clientWorkspace);
      const convId = window.sidecar?.conversationId || new URLSearchParams(location.search).get('conversationId') || '';
      const qs = new URLSearchParams();
      if (ws) qs.set('workspace', ws);
      if (convId) qs.set('conversationId', convId);
      if (state.selectedTurn) qs.set('turn', String(state.selectedTurn));
      if (!force && state.etag && workspaceOverride === undefined) {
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
      state.workspace = res.workspace || ws || '';
      state.savedIde = res.savedIde || '';
      if (res.prefs) {
        state.mode = res.prefs.defaultMode || 'cli';
        state.jetbrainsProjectArg = res.prefs.jetbrainsProjectArg || 'auto';
        state.autoRefresh = res.prefs.autoRefresh !== false;
      }
      if (!state.selectedIde || prevWorkspace !== state.workspace) {
        state.selectedIde = res.recommendedIde || 'vscode';
      }
      ensureValidSelectedIde(res.ides || [], res.recommendedIde);

      const needCacheReset = prevWorkspace !== state.workspace
        || prevDiffEtag !== res.diff?.etag
        || prevTurnEtag !== res.turnView?.etag;

      if (needCacheReset) {
        state.fileDiffCache.clear();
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
      showToast({ ok: false, text: `刷新失败: ${err?.message || err}`, cmd: '' });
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
    showToast({ ok: true, text: `正在跳转到 ${ide.toUpperCase()} (${label})…`, cmd: '' });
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
          { ok: true, text: `已跳转到 ${res.ideName} → L${res.line}`, cmd: res.command || '' },
          { autoHideMs: 4000 },
        );
      } else {
        showToast({ ok: false, text: `跳转失败: ${res.error || '未知错误'}`, cmd: res.command || '' });
      }
    } catch (err) {
      showToast({ ok: false, text: `跳转异常: ${err?.message || err}`, cmd: '' });
    }
  }

  async function triggerIdeDiff(relPath, oldPath = '') {
    const ide = state.selectedIde || 'vscode';
    showToast({ ok: true, text: `正在打开 ${ide.toUpperCase()} 原生对比 (${relPath})…`, cmd: '' });
    try {
      const res = await apiPost('/api/open-diff', {
        ide,
        workspace: state.workspace,
        relPath,
        ...(oldPath ? { oldPath } : {}),
      });
      if (res.ok) {
        showToast(
          { ok: true, text: `已在 ${res.ideName} 打开原生对比`, cmd: res.command || '' },
          { autoHideMs: 4500 },
        );
      } else {
        showToast({ ok: false, text: `打开原生对比失败: ${res.error || '未知错误'}`, cmd: res.command || '' });
      }
    } catch (err) {
      showToast({ ok: false, text: `调用异常: ${err?.message || err}`, cmd: '' });
    }
  }

  function openInAgy(absPath) {
    if (window.sidecar?.ui?.toggleAuxPane) {
      window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: pathToFileUri(absPath) });
      showToast(
        { ok: true, text: '已在 Agy 侧边栏打开内置文件预览', cmd: absPath },
        { autoHideMs: 3000 },
      );
    } else {
      showToast(
        { ok: false, text: '当前独立预览环境不支持 Agy 内置预览，请在 Agy 侧边栏中使用', cmd: '' },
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
          text: `已附加批注到下一条 Agy 消息 (${target.relPath}:L${target.line})`,
          cmd: text.trim(),
        },
        { autoHideMs: 4500 },
      );
    } else if (window.sidecar?.agent?.sendMessage) {
      window.sidecar.agent.sendMessage(`关于 \`${target.relPath}:${target.line}\` (${target.label}):\n${text.trim()}`);
      showToast({ ok: true, text: '已发送批注到当前对话', cmd: '' }, { autoHideMs: 3500 });
    } else {
      showToast({ ok: false, text: '当前独立预览环境无宿主对话，请在 Agy 侧边栏内使用批注功能', cmd: '' });
    }
    state.commentTarget = null;
    renderFiles();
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
    if (s === '??') return { letter: 'U', cls: 'status-U', tip: '未跟踪新文件' };
    if (s.includes('D')) return { letter: 'D', cls: 'status-D', tip: '已删除' };
    if (s.includes('R')) return { letter: 'R', cls: 'status-R', tip: '已重命名' };
    if (s.includes('A')) return { letter: 'A', cls: 'status-A', tip: '新增文件' };
    return { letter: 'M', cls: 'status-M', tip: '已修改' };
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
        emptyText: '当前对话还没有 Agent 修改工作区文件的记录。可以切到「Git 变更」查看仓库 Diff。',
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
        emptyText: '本次对话中 Agent 尚未修改任何文件。可以切到「Git 变更」查看仓库 Diff。',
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
        : '当前仓库暂无未提交的 Git 变更（工作区干净）。',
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

    const modeHint = draft.defaultMode === 'cli'
      ? '精准复用已开窗口，支持原生左右对比（推荐）'
      : '通过 vscode:// / cursor:// / idea:// / zed:// 协议直接唤起';

    const jbHintMap = {
      auto: '运行中省略工程目录，冷启动附带（适合单/多工程）',
      always: '总是附带工程目录，避免已开其他工程时误入 LightEdit',
      never: '仅传 --line 与文件路径，完全交由 IDE 自行路由',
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
          <span class="settings-title">偏好设置</span>
          <span class="version-tag">v1.5</span>
        </div>
        <button class="btn btn-ghost" id="btn-close-settings" title="关闭设置">✕</button>
      </div>

      <div class="settings-section">
        <div class="setting-item">
          <span class="setting-label">外部 IDE 跳转方式</span>
          <div class="seg-control seg-2">
            <button class="seg-btn ${draft.defaultMode === 'cli' ? 'active' : ''}" data-set-mode="cli">CLI 命令行</button>
            <button class="seg-btn ${draft.defaultMode === 'url' ? 'active' : ''}" data-set-mode="url">URL 协议</button>
          </div>
          <span class="hint">${modeHint}</span>
        </div>

        ${hasJetBrains ? `<div class="setting-item">
          <span class="setting-label">JetBrains 工程目录传参</span>
          <div class="seg-control seg-3">
            <button class="seg-btn ${draft.jetbrainsProjectArg === 'auto' ? 'active' : ''}" data-set-jb="auto">自动</button>
            <button class="seg-btn ${draft.jetbrainsProjectArg === 'always' ? 'active' : ''}" data-set-jb="always">总带工程</button>
            <button class="seg-btn ${draft.jetbrainsProjectArg === 'never' ? 'active' : ''}" data-set-jb="never">仅文件</button>
          </div>
          <span class="hint">${jbHintMap[draft.jetbrainsProjectArg] || jbHintMap.auto}</span>
        </div>` : ''}
      </div>

      <div class="settings-accordion ${state.showCliOverrides ? 'open' : ''}">
        <button class="accordion-btn" id="btn-toggle-cli-overrides">
          <span class="accordion-left">
            <span class="chevron">${state.showCliOverrides ? '▾' : '▸'}</span>
            <span>本机 IDE CLI 路径</span>
          </span>
          <span class="accordion-badge">已检测 ${installedCount} 个</span>
        </button>
        ${state.showCliOverrides ? `<div class="accordion-body">
          ${overrideDefs.map((def) => {
            const detected = byId.get(def.id);
            const detectedCli = detected?.cliPath || '';
            return `<div class="ide-override-row">
              <div class="ide-override-head">
                <span>${esc(def.label)}</span>
                ${detectedCli ? '<span class="ide-found-tag">● 自动探测成功</span>' : '<span class="ide-missing-tag">未自动找到</span>'}
              </div>
              <input class="text-input" data-draft-cli="${esc(def.id)}" value="${esc(draft.customCliPaths[def.id] || '')}" placeholder="${esc(detectedCli || def.fallbackPlaceholder)}" />
            </div>`;
          }).join('')}
        </div>` : ''}
      </div>

      <div>
        <div class="switch-row" id="btn-toggle-custom-ide" role="switch" aria-checked="${draft.customIde.enabled ? 'true' : 'false'}">
          <div class="switch-meta">
            <span class="setting-label">自定义 IDE 命令模板</span>
            <span class="hint">支持 Cursor / Windsurf / Sublime / Neovide 等</span>
          </div>
          <span class="toggle-switch ${draft.customIde.enabled ? 'on' : ''}"></span>
        </div>
        ${draft.customIde.enabled ? `<div class="custom-ide-body">
          <div class="preset-row">
            <span class="hint">快速套用：</span>
            <button class="preset-chip" data-preset-ide="cursor">Cursor</button>
            <button class="preset-chip" data-preset-ide="windsurf">Windsurf</button>
            <button class="preset-chip" data-preset-ide="sublime">Sublime</button>
            <button class="preset-chip" data-preset-ide="neovide">Neovide</button>
          </div>
          <div class="field">
            <label>显示名称</label>
            <input class="text-input" data-draft-custom="name" value="${esc(draft.customIde.name)}" placeholder="自定义 IDE" />
          </div>
          <div class="field">
            <label>跳转命令模板</label>
            <input class="text-input" data-draft-custom="jumpCmd" value="${esc(draft.customIde.jumpCmd)}" placeholder='cursor --goto "{{filename}}:{{line}}:{{column}}"' />
          </div>
          <div class="field">
            <label>原生对比模板（可选）</label>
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
        <button class="btn btn-ghost" id="btn-reset-settings">恢复默认</button>
        <div class="row">
          <button class="btn btn-ghost" id="btn-cancel-settings">取消</button>
          <button class="btn btn-primary" id="btn-save-settings">保存设置</button>
        </div>
      </div>
    </div>`;
  }

  function renderCommentBox() {
    const t = state.commentTarget;
    return `<div class="comment-composer">
      <div class="hint">批注目标：<strong>${esc(t.label)}</strong>（将挂到你的下一条 Agy 消息）</div>
      <textarea id="comment-textarea" placeholder="写下修改意见，例如：这里边界条件需要处理、或拆成独立函数…"></textarea>
      <div class="row-between">
        <span class="hint">${IS_MAC_UI ? '⌘+Enter' : 'Ctrl+Enter'} 提交 · Esc 取消</span>
        <div class="row">
          <button class="btn btn-ghost" id="btn-comment-cancel">取消</button>
          <button class="btn btn-primary" id="btn-comment-send">附加到 Agy</button>
        </div>
      </div>
    </div>`;
  }

  function renderSymbolInline(sym, className, f) {
    const symIcon = sym.kind === 'constructor' ? 'ⓒ' : (sym.kind === 'class' ? '◇' : 'ƒ');
    const shortLabel = sym.displayClass ? `${sym.displayClass}.${sym.name}` : sym.name;
    const paramsStr = sym.kind !== 'class' ? `(${sym.params || ''})` : '';
    const fullTip = `${sym.fullName || shortLabel}${paramsStr} · L${sym.jumpLine}，点击直跳 IDE`;
    return `<div class="${className}" ${f.isDeleted ? '' : `data-jump-file="${esc(f.absPath)}" data-jump-line="${sym.jumpLine}" data-jump-label="${esc(shortLabel)}()"`} title="${esc(fullTip)}">
      <span class="hunk-sym-left">
        <span class="method-sym">${symIcon}</span>
        ${sym.displayClass ? `<span class="hunk-cls">${esc(sym.displayClass)}.</span>` : ''}<span class="hunk-fn">${esc(sym.name)}</span>${paramsStr ? `<span class="hunk-params">${esc(paramsStr)}</span>` : ''}
      </span>
      <span class="hunk-meta">L${sym.jumpLine} <span class="jump-hint">↗</span></span>
    </div>`;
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
      return `<div class="diff-box" data-diff-card="${esc(f.path)}"><div class="diff-loading">加载代码 Diff 中…</div></div>`;
    }
    if (cached.error && !cached.hunks?.length) {
      return `<div class="diff-box" data-diff-card="${esc(f.path)}"><div class="diff-loading" style="color:var(--jp-del-fg)">加载失败: ${esc(cached.error)}</div></div>`;
    }
    if (cached.reason) {
      return `<div class="diff-box" data-diff-card="${esc(f.path)}"><div class="diff-loading">${esc(cached.reason)}</div></div>`;
    }
    if (!cached.hunks?.length) {
      return `<div class="diff-box" data-diff-card="${esc(f.path)}"><div class="diff-loading">无文本差异内容</div></div>`;
    }

    const hunksHtml = cached.hunks.map((h, hunkIdx) => {
      const hunkHeadHtml = h.symbol
        ? renderSymbolInline(h.symbol, 'hunk-head', f)
        : `<div class="hunk-head" ${f.isDeleted ? '' : `data-jump-file="${esc(f.absPath)}" data-jump-line="${h.newStart}" data-jump-label="${esc(fileName)}:L${h.newStart}"`} title="${esc(h.header || '')}">
            <span class="hunk-range">${esc(formatHunkFallback(h))}</span>
            <span class="hunk-meta"><span class="jump-hint">↗</span></span>
          </div>`;

      const linesHtml = (h.lines || []).map((l, lineIdx) => {
        const dividerHtml = l.methodDivider
          ? renderSymbolInline(l.methodDivider, 'method-divider', f)
          : '';
        const targetLine = l.newLine ?? l.anchorNewLine ?? h.newStart;
        const sign = l.type === 'add' ? '+' : (l.type === 'del' ? '-' : ' ');
        const lineLabel = `${fileName}:L${targetLine}`;
        const rowKey = `diff:${f.absPath}:${hunkIdx}:${lineIdx}`;
        const isCommenting = state.commentTarget && state.commentTarget.rowKey === rowKey;
        const codeHtml = l.html !== undefined ? l.html : esc(l.text);
        return `${dividerHtml}<div class="diff-line ${l.type}" ${f.isDeleted ? '' : `data-jump-file="${esc(f.absPath)}" data-jump-line="${targetLine}" data-jump-label="${esc(lineLabel)}"`} title="${f.isDeleted ? '已删除文件' : `点击跳到第 ${targetLine} 行`}">
          <span class="diff-gutter">
            <button class="gutter-comment" data-comment-row="${esc(rowKey)}" data-comment-file="${esc(f.absPath)}" data-comment-rel="${esc(f.path)}" data-comment-line="${targetLine}" data-comment-label="${esc(lineLabel)}" data-comment-code="${esc(l.text)}" title="对此行添加批注到 Agy">+</button>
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
          <span>还有 ${cached.omittedLines} 行未展开（共 ${cached.totalLines} 行）</span>
          <div class="row">
            <button class="btn" data-load-full="${esc(f.path)}" data-load-old="${esc(f.oldPath || '')}" ${cached.loadingFull ? 'disabled' : ''}>${cached.loadingFull ? '展开中…' : '展开剩余'}</button>
            ${selectedIdeObj?.supportsNativeDiff ? `<button class="btn btn-primary" data-ide-diff-rel="${esc(f.path)}" data-ide-diff-old="${esc(f.oldPath || '')}">在 ${esc(selectedIdeObj.shortName)} 看完整 Diff</button>` : ''}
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
        return `<div class="method-row" data-jump-file="${esc(f.absPath)}" data-jump-line="${m.jumpLine}" data-jump-label="${esc(shortLabel)}" title="${esc(fullLabel)} · 变更行 L${m.jumpLine}">
          <div class="method-main">
            <span class="method-sym">${m.kind === 'constructor' ? 'ⓒ' : 'ƒ'}</span>
            ${m.displayClass ? `<span class="method-cls">${esc(m.displayClass)}.</span>` : ''}<span class="method-name">${esc(m.name)}</span><span class="method-params">(${esc(m.params || '')})</span>
          </div>
          <div class="method-right">
            <span class="add">+${m.added}</span>
            ${m.removed ? `<span class="del">-${m.removed}</span>` : ''}
            <span>L${m.jumpLine}</span>
            <button class="comment-trigger" data-comment-row="${esc(rowKey)}" data-comment-file="${esc(f.absPath)}" data-comment-rel="${esc(f.path)}" data-comment-line="${m.jumpLine}" data-comment-label="${esc(shortLabel)}" title="对此函数/方法添加批注到 Agy">💬</button>
            <span class="jump-hint">↗</span>
          </div>
        </div>
        ${isCommenting ? renderCommentBox() : ''}`;
      }).join('')}
    </div>`;
  }

  function ensureShellMounted() {
    const rootEl = document.getElementById('root');
    if (!rootEl) return null;
    if (!mounted) {
      rootEl.innerHTML = `<div class="shell">
        <div id="chrome-host"></div>
        <div class="filter-bar">
          <input class="filter-input" id="filter-input" placeholder="过滤文件 / 函数 / 方法…" />
          <div id="filter-chips-host" style="display:flex;align-items:center;gap:5px;flex-shrink:0"></div>
        </div>
        <div id="files-host"></div>
      </div>`;
      mounted = true;
      bindDelegatedEvents(rootEl);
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
      <button class="chip ${state.viewMode === 'diff' ? 'active' : ''}" id="btn-view-mode" title="切换默认展开代码 Diff 或仅看文件/函数大纲">${state.viewMode === 'diff' ? '代码视图' : '大纲视图'}</button>
      ${scopeInfo.scope === 'git' && scopeInfo.hiddenNoiseCount > 0 ? `<button class="chip ${state.hideNoise ? 'active' : ''}" id="btn-hide-noise" title="隐藏 lockfiles / 生成文件 / 已删除文件">仅代码</button>` : ''}
    `;
  }

  function renderFiles() {
    ensureShellMounted();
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
      ? '<div class="empty">正在扫描仓库与变更…</div>'
      : files.length === 0
        ? `<div class="empty">${
            scopeInfo.allFiles.length > 0
              ? '没有符合当前筛选条件的文件或符号。'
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
            ? `<button class="outline-link ${isOutlineOpen ? 'active' : ''}" data-toggle-outline="${esc(f.path)}" title="展开/收起本文件 ${f.methods.length} 个变更函数大纲"><span class="outline-fn">ƒ</span>${f.methods.length}</button>`
            : '';

          const restRightHtml = f.isDeleted
            ? `<span class="muted-badge">已删除</span>
               <div class="file-stats">${f.removed ? `<span class="del">-${f.removed}</span>` : ''}</div>`
            : `<div class="file-stats">
                 ${f.added ? `<span class="add">+${f.added}</span>` : ''}
                 ${f.removed ? `<span class="del">-${f.removed}</span>` : ''}
               </div>
               <button class="quick-jump-icon" data-jump-file="${esc(f.absPath)}" data-jump-line="${f.firstChangedLine}" data-jump-label="${esc(name)}:L${f.firstChangedLine}" title="在 ${esc(selectedIdeObj?.name || 'IDE')} 中打开">↗</button>`;

          const deletedHasHover = Boolean(selectedIdeObj?.supportsNativeDiff);
          const noHoverActions = f.isDeleted && !deletedHasHover;

          const hoverActionsHtml = f.isDeleted
            ? (deletedHasHover
                ? `<span class="muted-badge">已删除</span>
                   <button class="action-ghost" data-ide-diff-rel="${esc(f.path)}" data-ide-diff-old="${esc(f.oldPath || '')}" title="在 ${esc(selectedIdeObj.name)} 中查看被删除的内容">Diff</button>`
                : '')
            : `${outlineBtnHtml}
               <button class="action-ghost" data-agy-file="${esc(f.absPath)}" title="在 Agy 侧边栏打开内置文件预览">预览</button>
               ${selectedIdeObj?.supportsNativeDiff ? `<button class="action-ghost" data-ide-diff-rel="${esc(f.path)}" data-ide-diff-old="${esc(f.oldPath || '')}" title="在 ${esc(selectedIdeObj.name)} 中打开原生左右对比">Diff</button>` : ''}
               <button class="action-primary" data-jump-file="${esc(f.absPath)}" data-jump-line="${f.firstChangedLine}" data-jump-label="${esc(name)}:L${f.firstChangedLine}" title="在 ${esc(selectedIdeObj?.name || 'IDE')} 中打开并定位到首个变更行">打开 ↗</button>`;

          return `<div class="file-card ${f.isDeleted ? 'is-deleted' : ''} ${hasBody ? '' : 'is-collapsed'} ${isOutlineOpen ? 'has-outline-open' : ''} ${noHoverActions ? 'no-hover-actions' : ''}">
            <div class="file-head" data-toggle-file="${esc(f.path)}" title="${esc(f.path)}（点击展开/收起内联 Diff）">
              <div class="file-title-group">
                <span class="chevron">${isOpen ? '▾' : '▸'}</span>
                <span class="status-letter ${badge.cls}" title="${badge.tip}">${badge.letter}</span>
                <span class="file-name">${esc(name)}</span>
                ${shortDir ? `<span class="file-dir-inline" title="${esc(dir)}">${esc(shortDir)}</span>` : ''}
                ${scopeInfo.scope === 'git' && f.touchedByAgent ? '<span class="agent-tag" title="由 Agent 修改">AI</span>' : ''}
                ${f.isGenerated ? '<span class="muted-badge">生成</span>' : ''}
              </div>
              <div class="file-rest-right">${restRightHtml}</div>
              ${hoverActionsHtml ? `<div class="file-hover-actions">${hoverActionsHtml}</div>` : ''}
            </div>
            ${renderMethodsBlock(scopeInfo.scope, f)}
            ${isOpen ? renderExpandedDiff(scopeInfo.scope, f, name, selectedIdeObj) : ''}
          </div>`;
        }).join('');

    const isFiltered = state.filterQuery.trim().length > 0;
    const shownAdded = isFiltered ? files.reduce((s, f) => s + (f.added || 0), 0) : scopeInfo.totalAdded;
    const shownRemoved = isFiltered ? files.reduce((s, f) => s + (f.removed || 0), 0) : scopeInfo.totalRemoved;
    const largeBanner = scopeInfo.scope === 'git' && state.data?.diff?.diffTooLarge
      ? '<div class="hint" style="padding:4px 6px;margin-bottom:6px;border-radius:6px;background:var(--jp-bg-2);border:1px solid var(--jp-border)">仓库变更超过 12 MB，已切换按文件懒加载模式（点击任意文件查看 Diff）。</div>'
      : '';

    filesHost.innerHTML = `
      ${largeBanner}
      <div class="summary-bar" style="margin-bottom:8px">
        <span>${files.length}${files.length !== scopeInfo.allFiles.length ? ` / ${scopeInfo.allFiles.length}` : ''} 个文件 · 悬停文件栏可预览/Diff</span>
        <span><span class="add">+${shownAdded}</span> <span class="del">-${shownRemoved}</span></span>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px">${filesHtml}</div>
    `;

    restoreHorizontalScrolls(filesHost, hScrolls);
    if (savedScrollY > 0) window.scrollTo(0, savedScrollY);
  }

  function renderChrome() {
    ensureShellMounted();
    const chromeHost = document.getElementById('chrome-host');
    if (!chromeHost) return;

    const ides = state.data?.ides || [];
    const diff = state.data?.diff || null;
    const turnView = state.data?.turnView || null;
    const sessionView = state.data?.sessionView || null;
    const scopeInfo = getActiveScopeInfo();
    const recentWorkspaces = state.data?.recentWorkspaces || [];
    const selectedIdeObj = ides.find((i) => i.id === state.selectedIde);
    const repoName = state.workspace ? state.workspace.split(/[\\/]/).filter(Boolean).pop() : '未选择仓库';

    const selectedDotCls = selectedIdeObj?.running ? 'running' : (selectedIdeObj?.installed ? 'installed' : '');
    const ideOptionsHtml = ides.length
      ? ides.map((ide) => {
          const suffix = ide.running ? ' · 运行中' : (ide.installed ? '' : ' (未装)');
          return `<option value="${esc(ide.id)}" ${state.selectedIde === ide.id ? 'selected' : ''} ${ide.installed ? '' : 'disabled'}>${esc(ide.shortName || ide.name)}${suffix}</option>`;
        }).join('')
      : '<option value="">检测 IDE 中…</option>';

    const turnCount = turnView?.totalFiles || 0;
    const sessionCount = sessionView?.totalFiles || 0;
    const gitCount = diff?.codeFilesCount ?? diff?.totalFiles ?? 0;

    const turnSelectorHtml = scopeInfo.scope === 'turn' && turnView?.turnsMeta?.length > 0
      ? `<div class="turn-bar">
          <select class="turn-select" id="sel-turn" title="切换查看本次对话中不同轮次的 Agent 改动">
            ${[...turnView.turnsMeta].reverse().map((t, idx) => {
              const isSelected = turnView.selectedTurn?.turnNumber === t.turnNumber;
              const prefix = idx === 0 ? '最新一轮' : `第 ${t.turnNumber} 轮`;
              return `<option value="${t.turnNumber}" ${isSelected ? 'selected' : ''}>${prefix} · ${esc(t.prompt)} (${t.fileCount} 文件)</option>`;
            }).join('')}
          </select>
        </div>`
      : '';

    chromeHost.innerHTML = `<div style="display:flex;flex-direction:column;gap:8px">
      <div class="topbar">
        <div class="topbar-left">
          <div class="ide-picker" title="${esc(selectedIdeObj ? `${selectedIdeObj.name} · ${selectedIdeObj.cliPath || selectedIdeObj.appPath || ''}` : '选择外部 IDE')}">
            <span class="status-dot ${selectedDotCls}"></span>
            <select class="ide-select" id="sel-ide" aria-label="选择目标 IDE">${ideOptionsHtml}</select>
          </div>
          <span class="branch-pill" title="${esc(state.workspace)}">${esc(repoName)}${diff?.branch ? ` · ${esc(diff.branch)}` : ''}</span>
        </div>
        <div class="topbar-actions">
          <button class="icon-btn ${state.autoRefresh ? 'active' : ''}" id="btn-auto" title="${state.autoRefresh ? '自动轮询变更中（点击暂停）' : '自动轮询已暂停（点击开启）'}">
            <span class="live-dot ${state.autoRefresh ? 'on' : ''}"></span>
          </button>
          <button class="icon-btn ${state.showWsEditor ? 'active' : ''}" id="btn-toggle-ws" title="切换仓库路径">📁</button>
          <button class="icon-btn ${state.showSettings ? 'active' : ''}" id="btn-toggle-settings" title="偏好设置与 IDE 模板">⚙</button>
          <button class="icon-btn" id="btn-refresh" ${state.loading ? 'disabled' : ''} title="立即刷新">↻</button>
        </div>
      </div>

      ${state.showWsEditor ? `<div class="card">
        <div class="ws-bar">
          <input class="ws-input" id="ws-input" value="${esc(state.workspace)}" placeholder="/path/to/your/repo" list="ws-datalist" />
          <datalist id="ws-datalist">${recentWorkspaces.map((w) => `<option value="${esc(w)}"></option>`).join('')}</datalist>
          <button class="btn btn-primary" id="btn-ws-apply">切换</button>
        </div>
      </div>` : ''}

      <div class="scope-tabs">
        <button class="scope-tab ${scopeInfo.scope === 'turn' ? 'active' : ''}" data-scope="turn" title="仅看本轮对话 Agent 刚改的代码">
          <span>本轮改动</span>
          <span class="scope-count">${turnCount}</span>
        </button>
        <button class="scope-tab ${scopeInfo.scope === 'session' ? 'active' : ''}" data-scope="session" title="查看本次对话中 Agent 修改过的所有文件">
          <span>本次对话</span>
          <span class="scope-count">${sessionCount}</span>
        </button>
        <button class="scope-tab ${scopeInfo.scope === 'git' ? 'active' : ''}" data-scope="git" title="查看整个仓库当前的 Git 未提交 Diff">
          <span>Git 变更</span>
          <span class="scope-count">${gitCount}</span>
        </button>
      </div>

      ${turnSelectorHtml}
      ${state.showSettings ? renderSettingsPanel() : ''}
    </div>`;

    const filterInput = document.getElementById('filter-input');
    if (filterInput && !imeComposing && filterInput.value !== state.filterQuery) {
      filterInput.value = state.filterQuery;
    }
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

    // Keep settingsDraft synced live on text inputs without re-rendering
    rootEl.addEventListener('input', (e) => {
      const target = e.target;
      if (!(target instanceof Element) || !state.settingsDraft) return;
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

    // Delegated change handler (IDE selector & Turn selector)
    rootEl.addEventListener('change', (e) => {
      const target = e.target;
      if (!target) return;
      if (target.id === 'sel-ide' && target.value) {
        selectIde(target.value);
      } else if (target.id === 'sel-turn') {
        state.selectedTurn = Number(target.value) || null;
        state.commentTarget = null;
        state.etag = '';
        loadDiff({ force: true });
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
          loadDiff({ workspaceOverride: val, force: true });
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

      const btn = target.closest('button, [role="switch"], [data-toggle-file], [data-jump-file]');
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
        if (state.showWsEditor) document.getElementById('ws-input')?.focus();
        return;
      }
      if (btn.id === 'btn-toggle-settings') {
        if (state.showSettings) {
          state.showSettings = false;
          state.settingsDraft = null;
          renderChrome();
        } else {
          openSettingsDrawer();
        }
        return;
      }
      if (btn.id === 'btn-close-settings' || btn.id === 'btn-cancel-settings') {
        state.showSettings = false;
        state.settingsDraft = null;
        renderChrome();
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
      if (btn.id === 'btn-reset-settings' && state.settingsDraft) {
        const clearedCli = {};
        for (const k of Object.keys(state.settingsDraft.customCliPaths || {})) clearedCli[k] = '';
        for (const k of Object.keys(state.data?.prefs?.customCliPaths || {})) clearedCli[k] = '';
        state.settingsDraft = {
          defaultMode: 'cli',
          jetbrainsProjectArg: 'auto',
          customCliPaths: clearedCli,
          customIde: { enabled: false, name: '自定义 IDE', jumpCmd: '', diffCmd: '' },
        };
        renderChrome();
        showToast({ ok: true, text: '已重置为默认配置，点击「保存设置」生效', cmd: '' }, { autoHideMs: 3000 });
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
          customCliPaths,
          customIde: {
            enabled: Boolean(draft.customIde.enabled),
            name: (draft.customIde.name || '').trim() || '自定义 IDE',
            jumpCmd: (draft.customIde.jumpCmd || '').trim(),
            diffCmd: (draft.customIde.diffCmd || '').trim(),
          },
        };
        try {
          const res = await apiPost('/api/prefs', payload);
          state.mode = payload.defaultMode;
          state.jetbrainsProjectArg = payload.jetbrainsProjectArg;
          state.showSettings = false;
          state.settingsDraft = null;
          if (state.data && res.ides) {
            state.data.ides = res.ides;
            state.data.prefs = res.prefs;
            ensureValidSelectedIde(res.ides, state.data.recommendedIde);
          }
          if (res.invalidCliPaths?.length) {
            showToast(
              { ok: false, text: `设置已保存，但以下 CLI 路径不存在或不可执行: ${res.invalidCliPaths.join(', ')}`, cmd: '' },
              { autoHideMs: 5500 },
            );
          } else {
            showToast({ ok: true, text: '设置已保存并立即生效', cmd: '' }, { autoHideMs: 3000 });
          }
          render();
          loadDiff({ force: true });
        } catch (err) {
          showToast({ ok: false, text: `保存失败: ${err?.message || err}`, cmd: '' });
        }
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
          loadDiff({ workspaceOverride: val, force: true });
        }
        return;
      }
      if (btn.id === 'btn-view-mode') {
        state.viewMode = state.viewMode === 'diff' ? 'outline' : 'diff';
        state.collapsedByUser.clear();
        state.expandedByUser.clear();
        state.openOutlines.clear();
        state.commentTarget = null;
        renderFiles();
        return;
      }
      if (btn.id === 'btn-hide-noise') {
        state.hideNoise = !state.hideNoise;
        renderFiles();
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

      const scopeAttr = btn.getAttribute('data-scope');
      if (scopeAttr) {
        state.scope = scopeAttr;
        state.commentTarget = null;
        render();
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

      const ideDiffRel = btn.getAttribute('data-ide-diff-rel');
      if (ideDiffRel) {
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
        if (btn.classList.contains('diff-line') && hasActiveSelection()) return;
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
      const nextWs = Array.isArray(uris) && uris[0] ? uriToPath(uris[0]) : '';
      if (nextWs && nextWs !== state.clientWorkspace) {
        state.clientWorkspace = nextWs;
        state.selectedTurn = null;
        state.etag = '';
        loadDiff({ workspaceOverride: nextWs, force: true });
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
        if (Array.isArray(uris) && uris[0]) {
          state.clientWorkspace = uriToPath(uris[0]);
        }
      }
    } catch {
      // ignore
    }
    await loadDiff({ workspaceOverride: state.clientWorkspace || undefined, force: true });
    schedulePoll();
  })();
})();
