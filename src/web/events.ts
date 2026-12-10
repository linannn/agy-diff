import type {
  DiffFileCard,
  DiffScope,
  SavePrefsResult,
  ScopeSelection,
} from '../shared/types.ts';
import { canRewindFileCard } from '../shared/web-pure.ts';
import {
  CUSTOM_IDE_PRESETS,
  apiPost,
  cardKey,
  effectiveScope,
  ensureValidSelectedIde,
  getCachedDiff,
  getErrorMessage,
  hasActiveSelection,
  isFileExpanded,
  runtime,
  splitPathParts,
  state,
  t,
  type CustomIdePresetKey,
  type ToastState,
} from './state.ts';

export interface LoadDiffOptions {
  targetOverride?: string;
  anchorOverride?: string;
  force?: boolean;
}

export interface DelegatedEventActions {
  render: () => void;
  renderChrome: () => void;
  renderFiles: () => void;
  showToast: (toast: ToastState, opts?: { autoHideMs?: number }) => void;
  loadDiff: (opts?: LoadDiffOptions) => Promise<void>;
  selectIde: (ideId: string) => Promise<void>;
  openSettingsDrawer: () => void;
  triggerStorageClean: () => Promise<void>;
  fetchSingleFileDiff: (scope: DiffScope, relPath: string, opts?: { full?: boolean; oldPath?: string }) => Promise<void>;
  refetchExpandedFiles: (scope: DiffScope, candidateFiles?: DiffFileCard[]) => void;
  toggleFileDiff: (scope: DiffScope, f: DiffFileCard) => Promise<void>;
  triggerJump: (file: string, line: number) => Promise<void>;
  triggerIdeDiff: (relPath: string, oldPath?: string) => Promise<void>;
  triggerOpenAllDiff: () => Promise<void>;
  openInAgy: (absPath: string) => void;
  submitReviewComment: (text: string) => void | Promise<void>;
  executeRewindConfirm: () => Promise<void>;
  triggerUndoRewind: (undoId: string) => Promise<void>;
}

function isCustomIdePresetKey(key: string): key is CustomIdePresetKey {
  return Object.prototype.hasOwnProperty.call(CUSTOM_IDE_PRESETS, key);
}

function isScopeSelection(val: string): val is ScopeSelection {
  return val === 'auto' || val === 'turn' || val === 'session' || val === 'git';
}

export function bindDelegatedEvents(rootEl: HTMLElement, actions: DelegatedEventActions): void {
  const {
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
  } = actions;

  // Persistent filter input with full CJK/Pinyin IME composition support
  const filterInput = rootEl.querySelector<HTMLInputElement>('#filter-input');
  if (filterInput) {
    filterInput.addEventListener('compositionstart', () => {
      runtime.imeComposing = true;
    });
    filterInput.addEventListener('compositionend', (e) => {
      runtime.imeComposing = false;
      clearTimeout(runtime.filterDebounceTimer);
      if (e.target instanceof HTMLInputElement) {
        state.filterQuery = e.target.value;
      }
      renderFiles();
    });
    filterInput.addEventListener('input', (e) => {
      if ((e instanceof InputEvent && e.isComposing) || runtime.imeComposing) return;
      if (e.target instanceof HTMLInputElement) {
        state.filterQuery = e.target.value;
      }
      clearTimeout(runtime.filterDebounceTimer);
      runtime.filterDebounceTimer = setTimeout(() => renderFiles(), 90);
    });
  }

  // Keep settingsDraft & comment draft synced live on text inputs without losing work on async redraws
  rootEl.addEventListener('input', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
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
    if (customKey === 'name' || customKey === 'jumpCmd' || customKey === 'diffCmd') {
      state.settingsDraft.customIde[customKey] = target.value;
    }
  });

  // Delegated change handler (IDE selector, Target switcher & Turn selector)
  rootEl.addEventListener('change', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLSelectElement)) return;
    if (target.id === 'sel-ide' && target.value) {
      selectIde(target.value);
      target.blur();
    } else if (target.id === 'sel-target' && target.value) {
      state.commentTarget = null;
      state.rewindConfirm = null;
      loadDiff({ targetOverride: target.value, force: true });
      target.blur();
    } else if (target.id === 'sel-turn') {
      state.selectedTurn = Number(target.value) || null;
      state.commentTarget = null;
      state.rewindConfirm = null;
      state.etag = '';
      loadDiff({ force: true });
      target.blur();
    }
  });

  // Delegated keydown handler
  rootEl.addEventListener('keydown', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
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

  const closeOpenFileMenuInPlace = (): void => {
    state.openMenuPath = null;
    rootEl.querySelectorAll('.file-menu-popover').forEach((el) => el.remove());
    rootEl.querySelectorAll('.file-card.has-menu-open').forEach((el) => el.classList.remove('has-menu-open'));
    rootEl.querySelectorAll('.file-btn-more.active').forEach((el) => {
      el.classList.remove('active');
      el.setAttribute('aria-expanded', 'false');
    });
  };

  // Close open file action popover on Escape or any click outside `.file-menu-wrap` (including blank viewport / toasts)
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.openMenuPath) {
      closeOpenFileMenuInPlace();
    }
  });
  document.addEventListener(
    'click',
    (e) => {
      if (!state.openMenuPath) return;
      const target = e.target;
      const el = target instanceof Element ? target : (target instanceof Node ? target.parentElement : null);
      if (el?.closest('.file-menu-wrap')) return;
      closeOpenFileMenuInPlace();
    },
    true,
  );

  // Single delegated click handler for all buttons, switches, cards, hunks, and diff lines
  rootEl.addEventListener('click', async (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;

    const btn = target.closest(
      'button, [role="switch"], [data-toggle-file], [data-toggle-section], [data-ide-diff-rel], [data-jump-file]',
    );
    if (!btn) {
      return;
    }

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
      const clearedCli: Record<string, string> = {};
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
      const customCliPaths: Record<string, string> = {};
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
        const res = await apiPost<SavePrefsResult>('/api/prefs', payload);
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
        showToast({ ok: false, text: t('toastSaveFailed', { err: getErrorMessage(err) }), cmd: '' });
      }
      return;
    }

    const setLang = btn.getAttribute('data-set-lang');
    if ((setLang === 'auto' || setLang === 'zh' || setLang === 'en') && state.settingsDraft) {
      state.settingsDraft.uiLang = setLang;
      render();
      return;
    }

    const setMode = btn.getAttribute('data-set-mode');
    if ((setMode === 'cli' || setMode === 'url') && state.settingsDraft) {
      state.settingsDraft.defaultMode = setMode;
      renderChrome();
      return;
    }
    const setJb = btn.getAttribute('data-set-jb');
    if ((setJb === 'auto' || setJb === 'always' || setJb === 'never') && state.settingsDraft) {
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
    if (presetKey && isCustomIdePresetKey(presetKey) && state.settingsDraft) {
      state.settingsDraft.customIde = {
        ...state.settingsDraft.customIde,
        enabled: true,
        ...CUSTOM_IDE_PRESETS[presetKey],
      };
      renderChrome();
      return;
    }

    if (btn.id === 'btn-ws-apply') {
      const wsEl = document.getElementById('ws-input');
      const val = wsEl instanceof HTMLInputElement ? wsEl.value.trim() : '';
      if (val) {
        state.showWsEditor = false;
        loadDiff({ anchorOverride: val, targetOverride: val, force: true });
      }
      return;
    }
    if (btn.id === 'btn-hide-noise') {
      state.hideNoise = !state.hideNoise;
      state.rewindConfirm = null;
      render();
      return;
    }
    if (btn.id === 'btn-comment-cancel') {
      state.commentTarget = null;
      renderFiles();
      return;
    }
    if (btn.id === 'btn-comment-send') {
      const commentEl = document.getElementById('comment-textarea');
      submitReviewComment(commentEl instanceof HTMLTextAreaElement ? commentEl.value : '');
      return;
    }

    const mismatchSwitchIde = btn.getAttribute('data-mismatch-switch');
    if (mismatchSwitchIde) {
      selectIde(mismatchSwitchIde);
      return;
    }

    const mismatchIgnoreKey = btn.getAttribute('data-mismatch-ignore');
    if (mismatchIgnoreKey) {
      state.dismissedMismatchKeys.add(mismatchIgnoreKey);
      renderChrome();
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
    if (scopeAttr && isScopeSelection(scopeAttr)) {
      state.scope = scopeAttr;
      state.commentTarget = null;
      state.rewindConfirm = null;
      state.openMenuPath = null;
      render();
      refetchExpandedFiles(effectiveScope());
      return;
    }

    if (btn.id === 'btn-rewind-turn') {
      if (state.loading) return;
      const tv = state.data?.turnView;
      const turnNum = tv?.selectedTurn?.turnNumber;
      if (!turnNum || !tv) return;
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
        window.scrollTo({ top: 0 });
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

    const fileMenuPath = btn.getAttribute('data-file-menu');
    if (fileMenuPath) {
      e.stopPropagation();
      state.openMenuPath = state.openMenuPath === fileMenuPath ? null : fileMenuPath;
      renderFiles();
      return;
    }

    const rewindFilePath = btn.getAttribute('data-rewind-file');
    if (rewindFilePath && runtime.renderCtx.scopeInfo) {
      e.stopPropagation();
      closeOpenFileMenuInPlace();
      if (state.loading) return;
      const f = runtime.renderCtx.fileByPath.get(rewindFilePath);
      if (!f || !canRewindFileCard(runtime.renderCtx.scopeInfo.scope, f)) return;
      if (state.rewindConfirm && state.rewindConfirm.relPath === rewindFilePath) {
        state.rewindConfirm = null;
      } else {
        const { name } = splitPathParts(f.path);
        // Bind to the ACTUALLY RENDERED turnNumber (never state.selectedTurn while a turn-switch load is in flight!)
        const renderedTurnNum = state.data?.turnView?.selectedTurn?.turnNumber || null;
        state.rewindConfirm = {
          scope: runtime.renderCtx.scopeInfo.scope,
          turnNumber: runtime.renderCtx.scopeInfo.scope === 'turn' ? renderedTurnNum : null,
          relPath: f.path,
          fileName: name,
          absPath: f.absPath,
          fileCount: 1,
        };
      }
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
        lineRef: btn.getAttribute('data-comment-line-ref') || '',
        label: btn.getAttribute('data-comment-label') || '',
        codeLine: btn.getAttribute('data-comment-code') || '',
      };
      renderFiles();
      document.getElementById('comment-textarea')?.focus();
      return;
    }

    const toggleSecKey = btn.getAttribute('data-toggle-section');
    if (toggleSecKey) {
      e.stopPropagation();
      if (state.collapsedSections.has(toggleSecKey)) state.collapsedSections.delete(toggleSecKey);
      else state.collapsedSections.add(toggleSecKey);
      renderFiles();
      return;
    }

    const loadFullPath = btn.getAttribute('data-load-full');
    if (loadFullPath && runtime.renderCtx.scopeInfo) {
      e.stopPropagation();
      fetchSingleFileDiff(runtime.renderCtx.scopeInfo.scope, loadFullPath, {
        full: true,
        oldPath: btn.getAttribute('data-load-old') || '',
      });
      return;
    }

    if (btn.id === 'btn-toggle-all-files' && runtime.renderCtx.scopeInfo) {
      const scope = runtime.renderCtx.scopeInfo.scope;
      const list = [...runtime.renderCtx.fileByPath.values()];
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
        for (const f of list) {
          const k = cardKey(scope, f.path);
          state.collapsedByUser.delete(k);
          state.expandedByUser.add(k);
        }
        renderFiles();
        refetchExpandedFiles(scope, list);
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
      state.openMenuPath = null;
      renderFiles();
      openInAgy(agyFile);
      return;
    }

    const togglePath = btn.getAttribute('data-toggle-file');
    if (togglePath && runtime.renderCtx.scopeInfo) {
      const f = runtime.renderCtx.fileByPath.get(togglePath);
      if (f) toggleFileDiff(runtime.renderCtx.scopeInfo.scope, f);
      return;
    }

    const jumpFile = btn.getAttribute('data-jump-file');
    if (jumpFile) {
      if (btn.classList.contains('diff-line') && hasActiveSelection()) return;
      e.stopPropagation();
      triggerJump(
        jumpFile,
        Number(btn.getAttribute('data-jump-line')) || 1,
      );
    }
  });
}
