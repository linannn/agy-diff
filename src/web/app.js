import { bindDelegatedEvents } from './events.js';
import {
  renderChromeView,
  renderToastView,
  revealStickyDock,
  scheduleHideStickyDock,
  syncStickyDock,
} from './render-chrome.js';
import { renderFilesView } from './render-files.js';
import {
  POLL_ACTIVE_MS,
  POLL_HIDDEN_MS,
  activeConvId,
  activeLang,
  activeTurnNumber,
  apiGet,
  apiPost,
  canBackgroundRefresh,
  cardKey,
  ensureValidSelectedIde,
  esc,
  formatBytes,
  getActiveScopeInfo,
  getCachedDiff,
  initThemeSync,
  isFileExpanded,
  joinWorkspacePath,
  makeImpactKey,
  pathToFileUri,
  runtime,
  state,
  t,
  uriToPath,
} from './state.js';

(() => {
  initThemeSync();

  function renderToast() {
    renderToastView({ onDismissed: () => renderFiles() });
  }

  function showToast(toast, { autoHideMs = 0 } = {}) {
    clearTimeout(runtime.toastTimer);
    state.toast = toast;
    renderToast();
    if (autoHideMs > 0) {
      runtime.toastTimer = setTimeout(() => {
        state.toast = null;
        renderToast();
        if (state.data?.rewindInfo?.lastUndo) renderFiles();
      }, autoHideMs);
    }
  }

  function showFatalOrToast(prefix, errLike) {
    const msg = errLike && errLike.message ? errLike.message : String(errLike || 'Unknown error');
    if (!runtime.mounted) {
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

  function ensureShellMounted() {
    const rootEl = document.getElementById('root');
    if (!rootEl) return null;
    if (!runtime.mounted) {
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
      runtime.mounted = true;
      bindDelegatedEvents(rootEl, {
        render,
        renderChrome,
        renderFiles,
        showToast,
        loadDiff,
        selectIde,
        openSettingsDrawer,
        triggerStorageClean,
        fetchSingleFileDiff,
        toggleFileDiff,
        triggerJump,
        triggerIdeDiff,
        triggerOpenAllDiff,
        openInAgy,
        submitReviewComment,
        toggleImpactDrawer,
        sendImpactToAgy,
        executeRewindConfirm,
        triggerUndoRewind,
      });

      const dock = rootEl.querySelector('#chrome-dock');
      if (dock) {
        dock.addEventListener('mouseenter', () => {
          runtime.dockHovered = true;
          revealStickyDock();
        });
        dock.addEventListener('mouseleave', () => {
          runtime.dockHovered = false;
          scheduleHideStickyDock(240);
        });
        dock.addEventListener('focusin', () => {
          runtime.dockFocused = true;
          revealStickyDock();
        });
        dock.addEventListener('focusout', () => {
          setTimeout(() => {
            runtime.dockFocused = Boolean(dock.contains(document.activeElement));
            if (!runtime.dockFocused && !runtime.dockHovered) scheduleHideStickyDock(180);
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

  function renderChrome() {
    ensureShellMounted();
    renderChromeView();
  }

  function renderFiles() {
    ensureShellMounted();
    renderFilesView();
  }

  function render() {
    renderChrome();
    renderFiles();
    renderToast();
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

  async function fetchSingleFileDiff(scope, relPath, { full = false, oldPath = '' } = {}) {
    if (!state.workspace || !relPath) return;
    const reqWorkspace = state.workspace;
    const reqGen = runtime.cacheGen;
    const turnNum = scope === 'turn' ? activeTurnNumber() : null;
    const key = `${scope}:${scope === 'turn' ? String(turnNum || 'latest') : '0'}:${relPath}`;
    const convId = activeConvId();

    const prevEntry = state.fileDiffCache.get(key)
      || runtime.renderCtx.fileByPath.get(relPath)?.previewDiff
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
      if (state.workspace !== reqWorkspace || reqGen !== runtime.cacheGen) return;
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
      if (state.workspace !== reqWorkspace || reqGen !== runtime.cacheGen) return;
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
    const seq = ++runtime.loadSeq;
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
      if (seq !== runtime.loadSeq) return;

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
      if (manualTarget && res.workspace !== manualTarget && !(res.targets || []).some((tgt) => tgt.root === manualTarget) && res.diff?.ok !== false) {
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
        runtime.cacheGen++;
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
      if (seq !== runtime.loadSeq) return;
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

  async function triggerJump(file, line) {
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
    const reqGen = runtime.cacheGen;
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
      if (state.workspace !== reqWs || reqGen !== runtime.cacheGen) return;
      if (!res.ok) {
        state.impactCache.set(key, { loading: false, error: res.error || t('loadFailed'), data: null, showImports: false, ts: Date.now() });
      } else {
        state.impactCache.set(key, { loading: false, error: '', data: res, showImports: false, ts: Date.now() });
      }
    } catch (err) {
      if (state.workspace !== reqWs || reqGen !== runtime.cacheGen) return;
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
      const convId = activeConvId();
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
      runtime.cacheGen++;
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
      runtime.cacheGen++;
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
