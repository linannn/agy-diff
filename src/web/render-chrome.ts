import type { JetBrainsProjectArg, SessionTarget } from '../shared/types.ts';
import {
  ALL_EDITOR_DEFS,
  activeLang,
  esc,
  formatBytes,
  formatStackLabel,
  getActiveIdeMismatch,
  getActiveScopeInfo,
  makeMismatchKey,
  runtime,
  state,
  syncDocLang,
  t,
  type EditorDef,
} from './state.ts';

export function syncStickyDock({ fromScroll = false }: { fromScroll?: boolean } = {}): void {
  const shell = document.querySelector('.shell');
  const dock = document.getElementById('chrome-dock');
  const spacer = document.getElementById('chrome-spacer');
  if (!shell || !dock || !spacer) return;

  const isTurnRewindConfirm = Boolean(state.rewindConfirm && !state.rewindConfirm.relPath);
  const lockedOpen = Boolean(state.showSettings || state.showWsEditor || isTurnRewindConfirm);
  const y = window.scrollY || 0;
  const isDocked = dock.classList.contains('is-docked');

  if (lockedOpen || y <= 18) {
    clearTimeout(runtime.dockHideTimer);
    dock.classList.remove('is-docked', 'is-revealed');
    shell.classList.remove('has-dock');
    spacer.style.height = '';
    runtime.dockLastScrollY = y;
    return;
  }

  if (!isDocked && y > 48) {
    const h = dock.offsetHeight;
    if (h > 0) spacer.style.height = `${h}px`;
    dock.classList.add('is-docked');
    dock.classList.remove('is-revealed');
    shell.classList.add('has-dock');
    runtime.dockLastScrollY = y;
    return;
  }

  if (fromScroll && isDocked && dock.classList.contains('is-revealed') && !runtime.dockFocused && !runtime.imeComposing) {
    if (Math.abs(y - runtime.dockLastScrollY) > 18) {
      clearTimeout(runtime.dockHideTimer);
      dock.classList.remove('is-revealed');
    }
  }
  runtime.dockLastScrollY = y;
}

export function revealStickyDock(): void {
  const dock = document.getElementById('chrome-dock');
  if (!dock || !dock.classList.contains('is-docked')) return;
  clearTimeout(runtime.dockHideTimer);
  runtime.dockLastScrollY = window.scrollY || 0;
  dock.classList.add('is-revealed');
}

export function scheduleHideStickyDock(delayMs = 240): void {
  clearTimeout(runtime.dockHideTimer);
  runtime.dockHideTimer = setTimeout(() => {
    const dock = document.getElementById('chrome-dock');
    if (!dock || !dock.classList.contains('is-docked')) return;
    if (runtime.dockHovered || runtime.dockFocused || runtime.imeComposing || state.showSettings || state.showWsEditor || (state.rewindConfirm && !state.rewindConfirm.relPath)) return;
    dock.classList.remove('is-revealed');
  }, delayMs);
}

export function renderToastView({ onDismissed }: { onDismissed?: () => void } = {}): void {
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
  const toneCls = state.toast.tone || (state.toast.ok ? 'ok' : 'err');
  host.innerHTML = `<div class="toast ${toneCls}">
    <div class="toast-body">
      <div>${esc(state.toast.text)}</div>
      ${cmdHtml}
      ${actionsHtml}
    </div>
    <button class="toast-close" id="btn-toast-close" title="${esc(t('closeTip'))}">×</button>
  </div>`;
  host.querySelector('#btn-toast-close')?.addEventListener('click', () => {
    clearTimeout(runtime.toastTimer);
    state.toast = null;
    renderToastView({ onDismissed });
    if (state.data?.rewindInfo?.lastUndo && typeof onDismissed === 'function') onDismissed();
  });
  host.querySelectorAll('[data-toast-action]').forEach((btnEl) => {
    btnEl.addEventListener('click', () => {
      const idx = Number(btnEl.getAttribute('data-toast-action'));
      const action = actions[idx];
      if (action && typeof action.onClick === 'function') action.onClick();
    });
  });
}

export function renderSettingsPanel(): string {
  const draft = state.settingsDraft;
  if (!draft) return '';
  const ides = state.data?.ides || [];
  const builtInIdes = ides.filter((i) => i.id !== 'custom');
  const installedCount = builtInIdes.filter((i) => i.installed).length;
  const hasJetBrains = builtInIdes.some((i) => i.family === 'jetbrains' && i.installed);
  const byId = new Map(builtInIdes.map((i) => [i.id, i]));

  const modeHint = draft.defaultMode === 'cli' ? t('modeHintCli') : t('modeHintUrl');

  const jbHintMap: Record<JetBrainsProjectArg, string> = {
    auto: t('jbHintAuto'),
    always: t('jbHintAlways'),
    never: t('jbHintNever'),
  };

  // Show detected editors first, then all remaining supported editors (collapsed by default inside accordion!)
  const overrideMap = new Map<string, EditorDef>();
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
        <span class="version-tag">v${esc(typeof __AGY_DIFF_VERSION__ === 'string' && __AGY_DIFF_VERSION__ ? __AGY_DIFF_VERSION__ : '2.2.3')}</span>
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

export function renderChromeView(): void {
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
  const repoName = (state.workspace ? state.workspace.split(/[\\/]/).filter(Boolean).pop() : '') || t('noRepo');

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
  const gitCodeCount = diff?.codeFilesCount || 0;
  const gitCount = (gitCodeCount > 0 && state.hideNoise)
    ? gitCodeCount
    : (diff?.totalFiles ?? 0);

  const selectedTurnNum = turnView?.selectedTurn?.turnNumber || null;
  const turnSnapMeta = selectedTurnNum ? state.data?.rewindInfo?.turnSnapshots?.[selectedTurnNum] : null;
  const isTurnRewindConfirming = Boolean(state.rewindConfirm && !state.rewindConfirm.relPath && state.rewindConfirm.scope === 'turn');

  const snapHintText = turnSnapMeta?.hasExactSnapshot
    ? t('snapExact')
    : (turnSnapMeta?.hasPartialSnapshot
        ? t('snapPartial', { a: turnSnapMeta.snapshotFiles, b: turnSnapMeta.totalFiles })
        : t('snapReverse'));
  const overlapWarning = (turnSnapMeta?.laterOverlapCount || 0) > 0
    ? t('overlapWarn', { n: turnSnapMeta?.laterOverlapCount || 0 })
    : '';

  const turnSelectorHtml = scopeInfo.scope === 'turn' && turnView && turnView.turnsMeta.length > 0
    ? `<div class="turn-bar">
        <select class="turn-select" id="sel-turn" title="${esc(t('turnSelectTitle'))}">
          ${[...turnView.turnsMeta].reverse().map((tm, idx) => {
            const isSelected = turnView.selectedTurn?.turnNumber === tm.turnNumber;
            const prefix = idx === 0 ? t('turnLatest') : t('turnNth', { n: tm.turnNumber });
            const optVal = idx === 0 ? '' : String(tm.turnNumber);
            const tSnap = state.data?.rewindInfo?.turnSnapshots?.[tm.turnNumber];
            const snapTag = tSnap?.hasExactSnapshot ? ' · ⏱' : (tSnap?.hasPartialSnapshot ? ' · ◷' : '');
            return `<option value="${optVal}" ${isSelected ? 'selected' : ''}>${esc(prefix)} · ${esc(tm.prompt)} (${esc(t('turnFilesUnit', { n: tm.fileCount }))}${snapTag})</option>`;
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

  const formatTargetOption = (tgt: SessionTarget): string => {
    const count = scopeInfo.scope === 'git'
      ? (tgt.dirtyCount || 0)
      : (tgt.sessionCount || tgt.dirtyCount || 0);
    const countSuffix = count > 0 ? ` (${count})` : '';
    if (tgt.kind === 'worktree') {
      const branchPart = tgt.branch && tgt.branch !== tgt.worktreeName ? ` · ${tgt.branch}` : '';
      const repoSuffix = showRepoInTarget ? ` · ${tgt.repoName}` : '';
      return `⎇ ${tgt.worktreeName || ''}${branchPart}${repoSuffix}${countSuffix}`;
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

  const activeMismatch = getActiveIdeMismatch();
  const activeMismatchKey = makeMismatchKey(state.workspace, state.selectedIde);
  const mismatchBannerHtml = activeMismatch
    && !state.dismissedMismatchKeys.has(activeMismatchKey)
    && !state.allowedMismatchKeys.has(activeMismatchKey)
    ? `<div class="mismatch-banner" id="ide-mismatch-banner">
        <span class="mismatch-banner-text">${esc(t('ideMismatchBanner', { stack: formatStackLabel(activeMismatch.primaryStack), ide: activeMismatch.ideName }))}</span>
        <div class="mismatch-banner-actions">
          ${activeMismatch.suggestedIdeId ? `<button class="mismatch-switch-btn" data-mismatch-switch="${esc(activeMismatch.suggestedIdeId)}">${esc(t('ideMismatchSwitchBtn', { ide: activeMismatch.suggestedIdeName }))}</button>` : ''}
          <button class="mismatch-ignore-btn" data-mismatch-ignore="${esc(activeMismatchKey)}">${esc(t('ideMismatchIgnoreBtn'))}</button>
        </div>
      </div>`
    : '';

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

    ${mismatchBannerHtml}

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
  if (filterInput instanceof HTMLInputElement && !runtime.imeComposing && filterInput.value !== state.filterQuery) {
    filterInput.value = state.filterQuery;
  }
  syncStickyDock();
}
