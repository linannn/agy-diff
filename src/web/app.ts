import type {
  ApiDiffResponse,
  DiffFileCard,
  DiffScope,
  JumpResult,
  OpenAllDiffResult,
  OpenDiffResult,
  RewindResult,
  SingleFileDiffResult,
  StorageCleanupResult,
  StorageStats,
  UndoRewindResult,
} from '../shared/types.ts';
import { shouldApplyHideNoise } from '../shared/web-pure.ts';
import { bindDelegatedEvents, type LoadDiffOptions } from './events.ts';
import {
  renderChromeView,
  renderToastView,
  revealStickyDock,
  scheduleHideStickyDock,
  syncStickyDock,
} from './render-chrome.ts';
import { renderFilesView } from './render-files.ts';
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
  formatStackLabel,
  getActiveIdeMismatch,
  getActiveScopeInfo,
  getCachedDiff,
  getErrorMessage,
  initThemeSync,
  isFileExpanded,
  joinWorkspacePath,
  makeMismatchKey,
  pathToFileUri,
  runtime,
  state,
  t,
  uriToPath,
  type ToastState,
} from './state.ts';

(() => {
  initThemeSync();

  function renderToast(): void {
    renderToastView({ onDismissed: () => renderFiles() });
  }

  function showToast(toast: ToastState, { autoHideMs = 0 }: { autoHideMs?: number } = {}): void {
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

  function showFatalOrToast(prefix: string, errLike: unknown): void {
    const msg = getErrorMessage(errLike) || 'Unknown error';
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

  function ensureShellMounted(): HTMLElement | null {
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
        refetchExpandedFiles,
        toggleFileDiff,
        triggerJump,
        triggerIdeDiff,
        triggerOpenAllDiff,
        openInAgy,
        submitReviewComment,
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

  function renderChrome(): void {
    ensureShellMounted();
    renderChromeView();
  }

  function renderFiles(): void {
    ensureShellMounted();
    renderFilesView();
  }

  function render(): void {
    renderChrome();
    renderFiles();
    renderToast();
  }

  function openSettingsDrawer(): void {
    const prefs = state.data?.prefs;
    const cliPaths = { ...(prefs?.customCliPaths || {}) };
    state.settingsDraft = {
      defaultMode: prefs?.defaultMode || state.mode || 'cli',
      jetbrainsProjectArg: prefs?.jetbrainsProjectArg || state.jetbrainsProjectArg || 'auto',
      uiLang: prefs?.uiLang || state.uiLang || 'auto',
      maxStorageMb: Number(prefs?.maxStorageMb) || 64,
      customCliPaths: cliPaths,
      customIde: {
        enabled: Boolean(prefs?.customIde?.enabled),
        name: prefs?.customIde?.name || t('customIdeDefaultName'),
        jumpCmd: prefs?.customIde?.jumpCmd || '',
        diffCmd: prefs?.customIde?.diffCmd || '',
      },
    };
    state.showCliOverrides = Object.values(cliPaths).some((v) => Boolean(String(v || '').trim()));
    state.commentTarget = null;
    state.showSettings = true;
    renderChrome();
    fetchStorageStats();
  }

  async function fetchStorageStats(): Promise<void> {
    if (state.storageLoading) return;
    state.storageLoading = true;
    try {
      const res = await apiGet<StorageStats>('/api/storage');
      if (res && res.ok) state.storageStats = res;
    } catch {
      // ignore
    } finally {
      state.storageLoading = false;
      if (state.showSettings) {
        const usageEl = document.querySelector<HTMLElement>('#chrome-host .storage-usage');
        if (usageEl) {
          if (state.storageStats) {
            const capMb = Number(state.settingsDraft?.maxStorageMb) || 64;
            usageEl.textContent = `${formatBytes(state.storageStats.totalBytes)} / ${capMb} MB`;
          } else {
            usageEl.textContent = t('loadFailed');
          }
        } else {
          renderChrome();
        }
      }
    }
  }

  async function triggerStorageClean(): Promise<void> {
    if (state.storageCleaning) return;
    state.storageCleaning = true;
    renderChrome();
    try {
      const res = await apiPost<StorageCleanupResult>('/api/storage-clean', {});
      state.storageCleaning = false;
      if (res && res.ok) {
        if (res.stats) state.storageStats = res.stats;
        if (res.skippedLocked) {
          showToast({ ok: false, text: t('toastStorageCleanBusy'), cmd: '' }, { autoHideMs: 4500 });
        } else {
          const msg = res.freedBytes > 0
            ? t('toastStorageCleaned', { freed: formatBytes(res.freedBytes) })
            : t('toastStorageCleanEmpty', { after: formatBytes(res.afterBytes || 0) });
          showToast({ ok: true, text: msg, cmd: '' }, { autoHideMs: 4000 });
        }
        state.etag = '';
        await loadDiff({ force: true });
      } else {
        if (res?.stats) state.storageStats = res.stats;
        showToast({ ok: false, text: t('toastStorageCleanErr', { err: res?.error || t('unknownErr') }), cmd: '' });
        renderChrome();
      }
    } catch (err) {
      state.storageCleaning = false;
      showToast({ ok: false, text: t('toastStorageCleanErr', { err: getErrorMessage(err) }), cmd: '' });
      renderChrome();
    }
  }

  const queuedOrFetchingDiffKeys = new Set<string>();
  const fileDiffSeqByKey = new Map<string, number>();

  async function fetchSingleFileDiff(
    scope: DiffScope,
    relPath: string,
    { full = false, oldPath = '' }: { full?: boolean; oldPath?: string } = {},
  ): Promise<void> {
    if (!state.workspace || !relPath) return;
    const reqWorkspace = state.workspace;
    const reqGen = runtime.cacheGen;
    const turnNum = scope === 'turn' ? activeTurnNumber() : null;
    const key = `${scope}:${scope === 'turn' ? String(turnNum || 'latest') : '0'}:${relPath}`;
    const reqSeq = (fileDiffSeqByKey.get(key) || 0) + 1;
    fileDiffSeqByKey.set(key, reqSeq);
    queuedOrFetchingDiffKeys.add(key);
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
      const anchor = state.anchorWorkspace || state.clientWorkspace || '';
      const qs = new URLSearchParams({
        workspace: reqWorkspace,
        path: relPath,
        scope,
        ...(anchor ? { anchor } : {}),
        ...(oldPath ? { oldPath } : {}),
        ...(convId ? { conversationId: convId } : {}),
        ...(turnNum ? { turn: String(turnNum) } : {}),
        ...(full ? { full: '1' } : {}),
      });
      const res = await apiGet<SingleFileDiffResult>(`/api/file-diff?${qs.toString()}`);
      if (state.workspace !== reqWorkspace || reqGen !== runtime.cacheGen || fileDiffSeqByKey.get(key) !== reqSeq) return;
      state.fileDiffCache.set(key, {
        loading: false,
        loadingFull: false,
        error: res.ok ? '' : (res.error || t('loadFailed')),
        hunks: res.hunks || [],
        truncated: Boolean(res.truncated),
        reachedLimit: Boolean(res.reachedLimit),
        sourceTruncated: Boolean(res.sourceTruncated),
        omittedLines: res.omittedLines || 0,
        totalLines: res.totalLines || 0,
        reason: res.reason || '',
        ...(res.reasonCode ? { reasonCode: res.reasonCode } : {}),
      });
    } catch (err) {
      if (state.workspace !== reqWorkspace || reqGen !== runtime.cacheGen || fileDiffSeqByKey.get(key) !== reqSeq) return;
      state.fileDiffCache.set(key, {
        ...(prevEntry || {}),
        loading: false,
        loadingFull: false,
        error: getErrorMessage(err) || t('loadFailed'),
        hunks: prevEntry?.hunks || [],
      });
    } finally {
      if (reqGen === runtime.cacheGen && fileDiffSeqByKey.get(key) === reqSeq) {
        queuedOrFetchingDiffKeys.delete(key);
      }
    }
    renderFiles();
  }

  function refetchExpandedFiles(scope: DiffScope, candidateFiles?: DiffFileCard[]): void {
    const scopeInfo = getActiveScopeInfo();
    const list = candidateFiles || (scopeInfo.scope === scope ? scopeInfo.allFiles : []);
    const reqTurn = scope === 'turn' ? activeTurnNumber() : null;
    const toFetch: Array<{ item: DiffFileCard; key: string }> = [];
    for (const f of list) {
      if (!isFileExpanded(scope, f) || getCachedDiff(scope, f)) continue;
      const key = cardKey(scope, f.path);
      if (queuedOrFetchingDiffKeys.has(key)) continue;
      queuedOrFetchingDiffKeys.add(key);
      toFetch.push({ item: f, key });
    }
    if (toFetch.length === 0) return;
    const reqGen = runtime.cacheGen;
    const reqWorkspace = state.workspace;
    let cursor = 0;
    const runWorker = async (): Promise<void> => {
      while (cursor < toFetch.length) {
        if (reqGen !== runtime.cacheGen || state.workspace !== reqWorkspace) {
          // Newer generation already cleared and repopulated queuedOrFetchingDiffKeys; do NOT delete its keys
          break;
        }
        const entry = toFetch[cursor++];
        if (scope === 'turn' && activeTurnNumber() !== reqTurn) {
          queuedOrFetchingDiffKeys.delete(entry.key);
          continue;
        }
        await fetchSingleFileDiff(scope, entry.item.path, { full: false, oldPath: entry.item.oldPath || '' });
      }
    };
    const workers = Math.min(4, toFetch.length);
    for (let i = 0; i < workers; i++) {
      void runWorker();
    }
  }

  async function toggleFileDiff(scope: DiffScope, f: DiffFileCard): Promise<void> {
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
    const cached = getCachedDiff(scope, f);
    if (!cached || (cached.error && !cached.hunks?.length)) {
      await fetchSingleFileDiff(scope, f.path, { full: false, oldPath: f.oldPath || '' });
    } else {
      renderFiles();
    }
  }

  async function loadDiff({ targetOverride, anchorOverride, force = false }: LoadDiffOptions = {}): Promise<void> {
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
      if (state.toast) {
        clearTimeout(runtime.toastTimer);
        state.toast = null;
      }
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
      if (state.toast) {
        clearTimeout(runtime.toastTimer);
        state.toast = null;
      }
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
      const res = await apiGet<ApiDiffResponse>(`/api/diff?${qs.toString()}`);
      if (seq !== runtime.loadSeq) return;

      const wasLoading = state.loading;
      state.loading = false;
      if (res.unchanged) {
        state.etag = res.etag || state.etag;
        if (force || wasLoading) render();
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
      if (manualTarget) {
        if (targetOverride && res.workspace && (res.diff?.ok !== false || (res.targets || []).some((tgt) => tgt.root === res.workspace))) {
          state.manualTargetByConv.set(cKey, res.workspace);
        } else if (res.workspace !== manualTarget && !(res.targets || []).some((tgt) => tgt.root === manualTarget) && res.diff?.ok !== false) {
          state.manualTargetByConv.delete(cKey);
        }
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
        || prevDiffEtag !== (res.diff?.etag || '')
        || prevTurnEtag !== (res.turnView?.etag || '');

      if (needCacheReset) {
        runtime.cacheGen++;
        state.fileDiffCache.clear();
        queuedOrFetchingDiffKeys.clear();
        state.rewindConfirm = null;
        state.openMenuPath = null;
        if (prevWorkspace !== state.workspace) {
          state.selectedTurn = null;
          state.collapsedByUser.clear();
          state.expandedByUser.clear();
          state.collapsedSections.clear();
          state.commentTarget = null;
          if (prevWorkspace && state.toast) {
            clearTimeout(runtime.toastTimer);
            state.toast = null;
          }
        }
      } else if (force) {
        for (const [k, v] of state.fileDiffCache.entries()) {
          if (v.error && !v.hunks?.length) {
            state.fileDiffCache.delete(k);
            queuedOrFetchingDiffKeys.delete(k);
          }
        }
      }
      render();

      // Re-fetch ALL user-expanded uncached files (covers ETag reset, turn switch, and non-Git rewind/undo)
      if (state.workspace) {
        const active = getActiveScopeInfo();
        refetchExpandedFiles(active.scope, active.allFiles);
      }
    } catch (err) {
      if (seq !== runtime.loadSeq) return;
      state.loading = false;
      showToast({ ok: false, text: t('toastRefreshFailed', { err: getErrorMessage(err) }), cmd: '' });
      render();
    }
  }

  async function selectIde(ideId: string): Promise<void> {
    state.selectedIde = ideId;
    state.savedIde = ideId;
    if (state.toast?.tone === 'warn') {
      clearTimeout(runtime.toastTimer);
      state.toast = null;
    }
    render();
    if (state.workspace) {
      try {
        await apiPost('/api/prefs', { workspaceIde: { [state.workspace]: ideId } });
      } catch {
        // ignore save error
      }
    }
  }

  function guardIdeMismatch(
    targetFilePath: string,
    runWithIde: (ideId: string) => Promise<void>,
  ): boolean {
    const ide = state.selectedIde || 'vscode';
    const mismatch = getActiveIdeMismatch(targetFilePath);
    if (!mismatch) return false;
    const key = makeMismatchKey(state.workspace, ide);
    if (state.allowedMismatchKeys.has(key)) return false;

    const actions: NonNullable<ToastState['actions']> = [];
    if (mismatch.suggestedIdeId) {
      actions.push({
        label: t('ideMismatchSwitchAndOpen', { ide: mismatch.suggestedIdeName }),
        primary: true,
        onClick: () => {
          clearTimeout(runtime.toastTimer);
          state.toast = null;
          renderToast();
          void (async () => {
            await selectIde(mismatch.suggestedIdeId);
            await runWithIde(mismatch.suggestedIdeId);
          })();
        },
      });
    }
    actions.push({
      label: t('ideMismatchProceed', { ide: mismatch.ideName }),
      primary: !mismatch.suggestedIdeId,
      onClick: () => {
        state.allowedMismatchKeys.add(key);
        clearTimeout(runtime.toastTimer);
        state.toast = null;
        renderChrome();
        renderToast();
        void runWithIde(ide);
      },
    });

    showToast({
      ok: false,
      tone: 'warn',
      text: t('ideMismatchGuardText', {
        stack: formatStackLabel(mismatch.primaryStack),
        ide: mismatch.ideName,
      }),
      cmd: '',
      actions,
    });
    return true;
  }

  async function executeJump(ide: string, file: string, line: number): Promise<void> {
    try {
      const res = await apiPost<JumpResult>('/api/jump', {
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
      showToast({ ok: false, text: t('toastJumpErr', { err: getErrorMessage(err) }), cmd: '' });
    }
  }

  async function triggerJump(file: string, line: number): Promise<void> {
    const ide = state.selectedIde || 'vscode';
    if (guardIdeMismatch(file, (chosenIde) => executeJump(chosenIde, file, line))) return;
    await executeJump(ide, file, line);
  }

  async function executeIdeDiff(ide: string, relPath: string, oldPath = ''): Promise<void> {
    const scopeInfo = getActiveScopeInfo();
    const convId = activeConvId();
    const turnNum = scopeInfo.scope === 'turn'
      ? (state.data?.turnView?.selectedTurn?.turnNumber || state.selectedTurn || null)
      : null;
    try {
      const res = await apiPost<OpenDiffResult>('/api/open-diff', {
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
      showToast({ ok: false, text: t('toastCallErr', { err: getErrorMessage(err) }), cmd: '' });
    }
  }

  async function triggerIdeDiff(relPath: string, oldPath = ''): Promise<void> {
    const ide = state.selectedIde || 'vscode';
    if (guardIdeMismatch(relPath, (chosenIde) => executeIdeDiff(chosenIde, relPath, oldPath))) return;
    await executeIdeDiff(ide, relPath, oldPath);
  }

  async function executeOpenAllDiff(ide: string): Promise<void> {
    const scopeInfo = getActiveScopeInfo();
    const convId = activeConvId();
    const turnNum = scopeInfo.scope === 'turn'
      ? (state.data?.turnView?.selectedTurn?.turnNumber || state.selectedTurn || null)
      : null;
    const filterQuery = state.filterQuery.trim();
    const visiblePaths = filterQuery ? [...runtime.renderCtx.fileByPath.keys()] : [];
    try {
      const res = await apiPost<OpenAllDiffResult>('/api/open-all-diff', {
        ide,
        workspace: state.workspace,
        anchor: state.anchorWorkspace || state.clientWorkspace || '',
        scope: scopeInfo.scope,
        ...(convId ? { conversationId: convId } : {}),
        ...(turnNum ? { turnNumber: turnNum } : {}),
        ...(visiblePaths.length > 0 ? { includePaths: visiblePaths } : {}),
        hideNoise: shouldApplyHideNoise({
          scope: scopeInfo.scope,
          filterQuery: state.filterQuery,
          hideNoise: state.hideNoise,
          codeFilesCount: state.data?.diff?.codeFilesCount || 0,
        }) && scopeInfo.hiddenNoiseCount > 0,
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
      showToast({ ok: false, text: t('toastCallErr', { err: getErrorMessage(err) }), cmd: '' });
    }
  }

  async function triggerOpenAllDiff(): Promise<void> {
    const ide = state.selectedIde || 'vscode';
    if (guardIdeMismatch('', (chosenIde) => executeOpenAllDiff(chosenIde))) return;
    await executeOpenAllDiff(ide);
  }

  function openInAgy(absPath: string): void {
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

  let commentSending = false;

  async function submitReviewComment(text: string): Promise<void> {
    const target = state.commentTarget;
    const trimmed = text.trim();
    if (!target || !trimmed || commentSending) return;
    target.draft = text;
    const lineRef = target.lineRef || `L${target.line}`;
    const isDeletedRef = lineRef.startsWith('-');
    const selection = target.codeLine
      ? `${target.relPath}:${lineRef} (${target.label})\n${target.codeLine}`
      : `${target.relPath}:${lineRef} (${target.label})`;

    if (window.sidecar?.ui?.addArtifactComment) {
      commentSending = true;
      try {
        await Promise.resolve(window.sidecar.ui.addArtifactComment({
          uri: pathToFileUri(target.absPath),
          comment: trimmed,
          selection,
          pageTitle: `${target.relPath}:${lineRef}`,
        }));
      } catch (err) {
        showToast({ ok: false, text: t('toastCallErr', { err: getErrorMessage(err) }), cmd: '' });
        return;
      } finally {
        commentSending = false;
      }
      showToast(
        {
          ok: true,
          text: t('toastCommentAttached', { path: target.relPath, line: lineRef }),
          cmd: trimmed,
        },
        { autoHideMs: 4500 },
      );
      if (state.commentTarget === target) {
        state.commentTarget = null;
        renderFiles();
      }
    } else if (window.sidecar?.agent?.sendMessage) {
      commentSending = true;
      try {
        await Promise.resolve(window.sidecar.agent.sendMessage(t('promptCommentFallback', {
          path: target.relPath,
          line: isDeletedRef ? lineRef : target.line,
          label: target.label,
          text: trimmed,
        })));
      } catch (err) {
        showToast({ ok: false, text: t('toastCallErr', { err: getErrorMessage(err) }), cmd: '' });
        return;
      } finally {
        commentSending = false;
      }
      showToast({ ok: true, text: t('toastCommentSent'), cmd: '' }, { autoHideMs: 3500 });
      if (state.commentTarget === target) {
        state.commentTarget = null;
        renderFiles();
      }
    } else {
      showToast({ ok: false, text: t('toastCommentUnavail'), cmd: '' });
    }
  }

  let rewindNotifying = false;

  async function notifyAgyAboutRewind(
    label: string,
    filesList: string[],
    targetWorkspace = state.workspace,
  ): Promise<void> {
    if (rewindNotifying) return;
    const sep = activeLang() === 'zh' ? '、' : ', ';
    const paths = (filesList || []).slice(0, 8).map((p) => `\`${p}\``).join(sep);
    const msg = t('promptRewindMsg', {
      label,
      filesPart: paths ? t('promptRewindFilesPart', { paths }) : '',
    });
    const ws = targetWorkspace || state.workspace;
    const firstAbs = filesList?.[0] ? joinWorkspacePath(ws, filesList[0]) : ws;
    if (window.sidecar?.ui?.addArtifactComment && firstAbs) {
      rewindNotifying = true;
      try {
        await Promise.resolve(window.sidecar.ui.addArtifactComment({
          uri: pathToFileUri(firstAbs),
          comment: msg,
          selection: `Rewind: ${label}`,
          pageTitle: `Rewind: ${label}`,
        }));
      } catch (err) {
        showToast({ ok: false, text: t('toastCallErr', { err: getErrorMessage(err) }), cmd: '' });
        return;
      } finally {
        rewindNotifying = false;
      }
      showToast({ ok: true, text: t('toastRewindNoteAttached'), cmd: '' }, { autoHideMs: 4000 });
    } else if (window.sidecar?.agent?.sendMessage) {
      rewindNotifying = true;
      try {
        await Promise.resolve(window.sidecar.agent.sendMessage(msg));
      } catch (err) {
        showToast({ ok: false, text: t('toastCallErr', { err: getErrorMessage(err) }), cmd: '' });
        return;
      } finally {
        rewindNotifying = false;
      }
      showToast({ ok: true, text: t('toastRewindNoteSent'), cmd: '' }, { autoHideMs: 3500 });
    } else {
      showToast({ ok: false, text: t('toastRewindNoteUnavail'), cmd: '' }, { autoHideMs: 3500 });
    }
  }

  async function executeRewindConfirm(): Promise<void> {
    const cfg = state.rewindConfirm;
    if (!cfg || state.rewindBusy) return;
    const rewindWorkspace = state.workspace;
    state.rewindBusy = true;
    render();
    try {
      const convId = activeConvId();
      const res = await apiPost<RewindResult>('/api/rewind', {
        workspace: rewindWorkspace,
        anchor: state.anchorWorkspace || state.clientWorkspace || '',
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
      const skippedFiles = res.skippedFiles || [];
      const skippedSummary = skippedFiles.slice(0, 2).map((s) => `${s.path} (${s.reason})`).join('; ');
      const skippedHint = skippedFiles.length ? `${t('skippedPrefix')}${skippedSummary}` : '';
      const rewindText = skippedFiles.length > 0
        ? t('toastRewindPartial', {
            count: affectedPaths.length,
            skipped: skippedFiles.length,
            files: skippedSummary,
          })
        : (activeLang() === 'zh' ? (res.summary || t('toastRewindOk')) : `${t('toastRewindOk')} (${affectedPaths.length})`);
      const undoId = res.undoId;
      showToast(
        {
          ok: true,
          text: rewindText,
          cmd: `${affectedPaths.slice(0, 4).join(', ')}${skippedHint}`,
          actions: [
            ...(undoId ? [{
              label: t('undoRewindBtn'),
              primary: true,
              onClick: () => { void triggerUndoRewind(undoId, rewindWorkspace); },
            }] : []),
            {
              label: t('tellAgyBtn'),
              onClick: () => { void notifyAgyAboutRewind(res.label || cfg.fileName || t('thisTurnTag'), affectedPaths, rewindWorkspace); },
            },
          ],
        },
        { autoHideMs: 12000 },
      );
      runtime.cacheGen++;
      state.fileDiffCache.clear();
      queuedOrFetchingDiffKeys.clear();
      state.etag = '';
      await loadDiff({ force: true });
    } catch (err) {
      state.rewindBusy = false;
      state.rewindConfirm = null;
      showToast({ ok: false, text: t('toastRewindErr', { err: getErrorMessage(err) }), cmd: '' });
      render();
    }
  }

  async function triggerUndoRewind(undoId: string, targetWorkspace = state.workspace): Promise<void> {
    if (!undoId || state.rewindBusy) return;
    state.rewindBusy = true;
    render();
    try {
      const res = await apiPost<UndoRewindResult>('/api/rewind-undo', {
        workspace: targetWorkspace || state.workspace,
        undoId,
      });
      state.rewindBusy = false;
      if (!res.ok) {
        showToast({ ok: false, text: t('toastUndoFailed', { err: res.error || t('unknownReason') }), cmd: '' });
        render();
        return;
      }
      const undoRestoredCount = (res.restoredFiles || []).length + (res.deletedFiles || []).length;
      const failedFiles = res.failedFiles || [];
      const failedSummary = failedFiles.slice(0, 2).map((f) => `${f.path} (${f.reason})`).join('; ');
      const undoText = failedFiles.length > 0
        ? t('toastUndoPartial', {
            count: undoRestoredCount,
            failed: failedFiles.length,
            files: failedSummary,
          })
        : (activeLang() === 'zh' ? (res.summary || t('toastUndoOk')) : t('toastUndoOk'));
      showToast({ ok: true, text: undoText, cmd: '' }, { autoHideMs: failedFiles.length > 0 ? 9000 : 4500 });
      runtime.cacheGen++;
      state.fileDiffCache.clear();
      queuedOrFetchingDiffKeys.clear();
      state.etag = '';
      await loadDiff({ force: true });
    } catch (err) {
      state.rewindBusy = false;
      showToast({ ok: false, text: t('toastUndoErr', { err: getErrorMessage(err) }), cmd: '' });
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

  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  function schedulePoll(): void {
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
          new Promise<string[]>((r) => setTimeout(() => r([]), 500)),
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
