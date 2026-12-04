import type {
  DetectedIde,
  DiffFileCard,
  DiffHunk,
  DiffLine,
  DiffScope,
  DisplaySymbol,
} from '../shared/types.ts';
import {
  IS_MAC_UI,
  cardKey,
  compactDir,
  esc,
  formatStatusBadge,
  getActiveScopeInfo,
  getCachedDiff,
  getFilteredFiles,
  isFileExpanded,
  runtime,
  splitPathParts,
  state,
  syncDocLang,
  t,
  type ActiveScopeInfo,
} from './state.ts';

const ICON_FILE = '<svg class="ui-ico file-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2Z"/><path d="M9.5 2v3.5H13"/></svg>';
const ICON_OPEN = '<svg class="ui-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 3.5H4A1.5 1.5 0 0 0 2.5 5v7A1.5 1.5 0 0 0 4 13.5h7A1.5 1.5 0 0 0 12.5 12V9.5"/><path d="M9.5 2.5h4v4"/><path d="M13.5 2.5 7.5 8.5"/></svg>';
const ICON_DIFF = '<svg class="ui-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M8 2.5v11"/><path d="M4.2 8h1.6"/><path d="M10.2 8h1.6"/><path d="M11 7.2v1.6"/></svg>';
const ICON_PREVIEW = '<svg class="ui-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.8 8s2.3-4 6.2-4 6.2 4 6.2 4-2.3 4-6.2 4-6.2-4-6.2-4Z"/><circle cx="8" cy="8" r="1.8"/></svg>';
const ICON_REVERT = '<svg class="ui-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 6.5H10a3.5 3.5 0 1 1 0 7H6.5"/><path d="M6 4 3.5 6.5 6 9"/></svg>';
const ICON_MORE = '<svg class="ui-ico" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.5" cy="8" r="1.25"/></svg>';

function renderCommentBox(): string {
  const target = state.commentTarget;
  if (!target) return '';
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

function formatHunkFallback(h: DiffHunk): string {
  const lines = h.lines || [];
  const newLines = lines.map((l) => l.newLine).filter((n): n is number => typeof n === 'number');
  const start = newLines.length ? newLines[0] : (h.newStart || 1);
  const end = newLines.length ? newLines[newLines.length - 1] : start;
  const range = end > start ? `L${start}–${end}` : `L${start}`;
  const ctx = String(h.header || '').replace(/^@@[^@]*@@\s*/, '').trim();
  return ctx ? `${range} · ${ctx}` : range;
}

interface DiffSection {
  secKey: string;
  kind: 'symbol' | 'divider' | 'range';
  symbol: DisplaySymbol | null;
  rangeLabel: string;
  jumpLine: number;
  lines: Array<{ line: DiffLine; lineIdx: number }>;
  added: number;
  removed: number;
}

function splitHunkIntoSections(scope: DiffScope, f: DiffFileCard, h: DiffHunk, hunkIdx: number): DiffSection[] {
  const baseKey = cardKey(scope, f.path);
  const sections: DiffSection[] = [];
  const rawLines = h.lines || [];

  let current: DiffSection = {
    secKey: `${baseKey}::${hunkIdx}:0`,
    kind: h.symbol ? 'symbol' : 'range',
    symbol: h.symbol || null,
    rangeLabel: formatHunkFallback(h),
    jumpLine: h.symbol ? h.symbol.jumpLine : (h.newStart || 1),
    lines: [],
    added: 0,
    removed: 0,
  };

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const l = rawLines[lineIdx];
    if (l.methodDivider) {
      if (current.lines.length > 0) sections.push(current);
      const nextIdx = sections.length + 1;
      current = {
        secKey: `${baseKey}::${hunkIdx}:${nextIdx}`,
        kind: 'divider',
        symbol: l.methodDivider,
        rangeLabel: '',
        jumpLine: l.methodDivider.jumpLine,
        lines: [],
        added: 0,
        removed: 0,
      };
    }
    current.lines.push({ line: l, lineIdx });
    if (l.type === 'add') current.added++;
    else if (l.type === 'del') current.removed++;
  }
  if (current.lines.length > 0 || sections.length === 0) {
    sections.push(current);
  }
  return sections;
}

function renderSectionHeader(sec: DiffSection, f: DiffFileCard, fileName: string, isCollapsed: boolean): string {
  const foldedStatsHtml = isCollapsed
    ? `<span class="sec-folded-stats">${sec.added ? `<span class="add">+${sec.added}</span>` : ''}${sec.removed ? `<span class="del">-${sec.removed}</span>` : ''}${!sec.added && !sec.removed ? `<span>${esc(t('sectionCollapsedLines', { n: sec.lines.length }))}</span>` : ''}</span>`
    : '';

  if (sec.symbol) {
    const sym = sec.symbol;
    const symIcon = sym.kind === 'constructor' ? 'ⓒ' : (sym.kind === 'class' ? '◇' : 'ƒ');
    const symKindCls = sym.kind === 'constructor' ? 'sym-ctor' : (sym.kind === 'class' ? 'sym-cls' : 'sym-fn');
    const shortLabel = sym.displayClass ? `${sym.displayClass}.${sym.name}` : sym.name;
    const paramsStr = sym.kind !== 'class' ? `(${sym.params || ''})` : '';
    const headCls = sec.kind === 'divider' ? 'method-divider is-symbol' : 'hunk-head is-symbol';
    const jumpBtnHtml = f.isDeleted
      ? `<span class="line-jump-pill is-static">L${sym.jumpLine}</span>`
      : `<button class="line-jump-btn" data-jump-file="${esc(f.absPath)}" data-jump-line="${sym.jumpLine}" data-jump-label="${esc(shortLabel)}()" title="${esc(t('clickJumpLine', { line: sym.jumpLine }))}"><span>L${sym.jumpLine}</span><span class="line-jump-arrow" aria-hidden="true">→</span></button>`;

    return `<div class="${headCls} ${isCollapsed ? 'is-collapsed' : ''}" data-toggle-section="${esc(sec.secKey)}" title="${esc(t('toggleSectionTitle'))}">
      <span class="hunk-sym-left">
        <span class="sec-chevron" aria-hidden="true">${isCollapsed ? '▸' : '▾'}</span>
        <span class="sym-badge ${symKindCls}" aria-hidden="true">${symIcon}</span>
        ${sym.displayClass ? `<span class="hunk-cls">${esc(sym.displayClass)}.</span>` : ''}<span class="hunk-fn">${esc(sym.name)}</span>${paramsStr ? `<span class="hunk-params">${esc(paramsStr)}</span>` : ''}
      </span>
      <span class="hunk-meta">
        ${foldedStatsHtml}
        ${jumpBtnHtml}
      </span>
    </div>`;
  }

  const rangeJumpBtn = f.isDeleted
    ? ''
    : `<button class="line-jump-btn is-subtle" data-jump-file="${esc(f.absPath)}" data-jump-line="${sec.jumpLine}" data-jump-label="${esc(fileName)}:L${sec.jumpLine}" title="${esc(t('clickJumpLine', { line: sec.jumpLine }))}"><span>L${sec.jumpLine}</span><span class="line-jump-arrow" aria-hidden="true">→</span></button>`;

  return `<div class="hunk-head is-range ${isCollapsed ? 'is-collapsed' : ''}" data-toggle-section="${esc(sec.secKey)}" title="${esc(t('toggleSectionTitle'))}">
    <span class="hunk-range-wrap">
      <span class="sec-chevron" aria-hidden="true">${isCollapsed ? '▸' : '▾'}</span>
      <span class="hunk-range-icon" aria-hidden="true">@@</span>
      <span class="hunk-range">${esc(sec.rangeLabel)}</span>
    </span>
    <span class="hunk-meta">
      ${foldedStatsHtml}
      ${rangeJumpBtn}
    </span>
  </div>`;
}

function renderExpandedDiff(scope: DiffScope, f: DiffFileCard, fileName: string, selectedIdeObj?: DetectedIde): string {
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
    const sections = splitHunkIntoSections(scope, f, h, hunkIdx);
    return sections.map((sec) => {
      const isSecCollapsed = state.collapsedSections.has(sec.secKey);
      const headerHtml = renderSectionHeader(sec, f, fileName, isSecCollapsed);
      if (isSecCollapsed) return headerHtml;

      const linesHtml = sec.lines.map(({ line: l, lineIdx }) => {
        const targetLine = l.newLine ?? l.anchorNewLine ?? h.newStart;
        const sign = l.type === 'add' ? '+' : (l.type === 'del' ? '-' : ' ');
        const lineLabel = `${fileName}:L${targetLine}`;
        const rowKey = `diff:${f.absPath}:${hunkIdx}:${lineIdx}`;
        const isCommenting = Boolean(state.commentTarget && state.commentTarget.rowKey === rowKey);
        const codeHtml = l.html !== undefined ? l.html : esc(l.text);
        const delOpensDiff = l.type === 'del' && Boolean(selectedIdeObj?.supportsNativeDiff);
        const lineClickAttr = delOpensDiff
          ? `data-ide-diff-rel="${esc(f.path)}" data-ide-diff-old="${esc(f.oldPath || '')}"`
          : (f.isDeleted ? '' : `data-jump-file="${esc(f.absPath)}" data-jump-line="${targetLine}" data-jump-label="${esc(lineLabel)}"`);
        const lineTip = delOpensDiff && selectedIdeObj
          ? t('clickDelDiffTip', { ide: selectedIdeObj.shortName || selectedIdeObj.name })
          : (f.isDeleted ? t('deletedFileTip') : t('clickJumpLine', { line: targetLine }));
        return `<div class="diff-line ${l.type}" ${lineClickAttr} title="${esc(lineTip)}">
          <span class="diff-gutter">
            <button class="gutter-comment" data-comment-row="${esc(rowKey)}" data-comment-file="${esc(f.absPath)}" data-comment-rel="${esc(f.path)}" data-comment-line="${targetLine}" data-comment-label="${esc(lineLabel)}" data-comment-code="${esc(l.text)}" title="${esc(t('addLineCommentTip'))}">+</button>
            <span class="ln">${l.newLine ?? ''}</span>
            <span class="sign">${sign}</span>
          </span>
          <span class="code-text">${codeHtml}</span>
        </div>
        ${isCommenting ? renderCommentBox() : ''}`;
      }).join('');

      return `${headerHtml}${linesHtml}`;
    }).join('');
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

function captureHorizontalScrolls(container: HTMLElement | null): Map<string, number> {
  const map = new Map<string, number>();
  if (!container) return map;
  container.querySelectorAll<HTMLElement>('.diff-box[data-diff-card]').forEach((el) => {
    const key = el.getAttribute('data-diff-card');
    if (key && el.scrollLeft > 0) {
      map.set(key, el.scrollLeft);
    }
  });
  return map;
}

function restoreHorizontalScrolls(container: HTMLElement | null, map: Map<string, number>): void {
  if (!container || map.size === 0) return;
  container.querySelectorAll<HTMLElement>('.diff-box[data-diff-card]').forEach((el) => {
    const key = el.getAttribute('data-diff-card');
    const saved = key ? map.get(key) : undefined;
    if (saved) el.scrollLeft = saved;
  });
}

function renderDiffView(scopeInfo: ActiveScopeInfo, files: DiffFileCard[], selectedIdeObj?: DetectedIde): string {
  const filesHtml = files.map((f) => {
    const isOpen = isFileExpanded(scopeInfo.scope, f);
    const { dir, name } = splitPathParts(f.path);
    const shortDir = compactDir(dir);
    const badge = formatStatusBadge(f.status);

    const statusStr = String(f.status || 'M').trim();
    const isNewForGitRewind = statusStr === '??' || statusStr === 'A' || statusStr.startsWith('A');
    const isRenamedForGitRewind = statusStr.includes('R');
    const rewindTip = scopeInfo.scope === 'turn'
      ? t('rewindFileTipTurn')
      : (isNewForGitRewind
          ? t('rewindFileTipNew')
          : (isRenamedForGitRewind ? t('rewindFileTipRename') : t('rewindFileTipHead')));
    const isRewindConfirming = Boolean(state.rewindConfirm && state.rewindConfirm.relPath === f.path);
    const isMenuOpen = state.openMenuPath === f.path;

    const openFileBtnHtml = !f.isDeleted
      ? `<button class="file-btn primary" data-jump-file="${esc(f.absPath)}" data-jump-line="${f.firstChangedLine}" data-jump-label="${esc(name)}:L${f.firstChangedLine}" title="${esc(t('openBtnTitle', { ide: selectedIdeObj?.name || 'IDE' }))}">${ICON_OPEN}<span>${esc(t('openBtn'))}</span></button>`
      : '';

    const diffFileBtnHtml = selectedIdeObj?.supportsNativeDiff
      ? `<button class="file-btn" data-ide-diff-rel="${esc(f.path)}" data-ide-diff-old="${esc(f.oldPath || '')}" title="${esc(f.isDeleted ? t('ideDiffDeletedTitle', { ide: selectedIdeObj.name }) : t('ideDiffBtnTitle', { ide: selectedIdeObj.name }))}">${ICON_DIFF}<span>Diff</span></button>`
      : '';

    const menuHtml = `<div class="file-menu-wrap">
      <button class="file-btn file-btn-more ${isMenuOpen ? 'active' : ''}" data-file-menu="${esc(f.path)}" aria-expanded="${isMenuOpen ? 'true' : 'false'}" title="${esc(t('moreActionsTitle'))}">${ICON_MORE}</button>
      ${isMenuOpen ? `<div class="file-menu-popover">
        ${!f.isDeleted ? `<button class="file-menu-item" data-agy-file="${esc(f.absPath)}" title="${esc(t('previewBtnTitle'))}">${ICON_PREVIEW}<span>${esc(t('menuPreviewAgy'))}</span></button>` : ''}
        <button class="file-menu-item warn" data-rewind-file="${esc(f.path)}" title="${esc(rewindTip)}">${ICON_REVERT}<span>${esc(f.isDeleted ? t('menuRestoreFile') : t('menuRevertFile'))}</span></button>
      </div>` : ''}
    </div>`;

    const headRightHtml = f.isDeleted
      ? `<span class="muted-badge">${esc(t('deletedBadge'))}</span>
         <div class="file-stats">${f.removed ? `<span class="del">-${f.removed}</span>` : ''}</div>
         ${diffFileBtnHtml}
         ${menuHtml}`
      : `<div class="file-stats">
           ${f.added ? `<span class="add">+${f.added}</span>` : ''}
           ${f.removed ? `<span class="del">-${f.removed}</span>` : ''}
         </div>
         ${diffFileBtnHtml}
         ${openFileBtnHtml}
         ${menuHtml}`;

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

    return `<div class="file-card file-${badge.cls} ${f.isDeleted ? 'is-deleted' : ''} ${isOpen || isRewindConfirming ? '' : 'is-collapsed'} ${isMenuOpen ? 'has-menu-open' : ''}">
      <div class="file-head" data-toggle-file="${esc(f.path)}" title="${esc(t('fileHeadTitle', { path: f.path }))}">
        <div class="file-title-group">
          <span class="chevron">${isOpen ? '▾' : '▸'}</span>
          ${ICON_FILE}
          <span class="status-badge ${badge.cls}" title="${esc(badge.tip)}">${badge.letter}</span>
          <span class="file-name">${esc(name)}</span>
          ${shortDir ? `<span class="file-dir-inline" title="${esc(dir)}">${esc(shortDir)}</span>` : ''}
          ${scopeInfo.scope === 'git' && f.touchedByAgent ? `<span class="agent-tag" title="${esc(t('agentTagTitle'))}">AI</span>` : ''}
          ${f.isGenerated ? `<span class="muted-badge">${esc(t('generatedBadge'))}</span>` : ''}
        </div>
        <div class="file-head-right">${headRightHtml}</div>
      </div>
      ${fileRewindConfirmHtml}
      ${isOpen ? renderExpandedDiff(scopeInfo.scope, f, name, selectedIdeObj) : ''}
    </div>`;
  }).join('');

  const isFiltered = state.filterQuery.trim().length > 0;
  const shownAdded = isFiltered ? files.reduce((s, f) => s + (f.added || 0), 0) : scopeInfo.totalAdded;
  const shownRemoved = isFiltered ? files.reduce((s, f) => s + (f.removed || 0), 0) : scopeInfo.totalRemoved;
  const largeBanner = scopeInfo.scope === 'git' && state.data?.diff?.diffTooLarge
    ? `<div class="hint" style="padding:4px 6px;margin-bottom:6px;border-radius:6px;background:var(--jp-bg-2);border:1px solid var(--jp-border)">${esc(t('largeBanner'))}</div>`
    : '';

  const noiseToggleHtml = scopeInfo.scope === 'git' && scopeInfo.hiddenNoiseCount > 0 && !isFiltered
    ? `<button class="noise-link" id="btn-hide-noise" title="${esc(t('noiseToggleTitle'))}">${esc(state.hideNoise ? t('noiseHiddenText', { n: scopeInfo.hiddenNoiseCount }) : t('noiseShownText', { n: scopeInfo.hiddenNoiseCount }))}</button>`
    : '';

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

  return `${largeBanner}
    <div class="summary-bar" style="margin-bottom:8px">
      <span class="summary-left">
        <span>${esc(t('summaryFiles', { shown: files.length, totalPart: files.length !== scopeInfo.allFiles.length ? ` / ${scopeInfo.allFiles.length}` : '' }))}</span>
        <span class="add">+${shownAdded}</span> <span class="del">-${shownRemoved}</span>
        ${noiseToggleHtml}
      </span>
      <span class="summary-right">
        ${undoPillHtml}
        ${toggleAllBtnHtml}
        ${openAllDiffBtnHtml}
      </span>
    </div>
    <div class="files-list">${filesHtml}</div>`;
}

export function renderFilesView(): void {
  syncDocLang();
  const filesHost = document.getElementById('files-host');
  if (!filesHost) return;

  const savedScrollY = window.scrollY;
  const hScrolls = captureHorizontalScrolls(filesHost);

  const ides = state.data?.ides || [];
  const selectedIdeObj = ides.find((i) => i.id === state.selectedIde);
  const scopeInfo = getActiveScopeInfo();
  const files = getFilteredFiles(scopeInfo);
  runtime.renderCtx = {
    scopeInfo,
    fileByPath: new Map(files.map((f) => [f.path, f])),
  };

  if (state.rewindConfirm?.relPath && !files.some((f) => f.path === state.rewindConfirm?.relPath)) {
    state.rewindConfirm = null;
  }
  if (state.openMenuPath && !files.some((f) => f.path === state.openMenuPath)) {
    state.openMenuPath = null;
  }

  if (!state.data) {
    filesHost.innerHTML = `<div class="empty">${esc(t('scanning'))}</div>`;
  } else if (files.length === 0) {
    filesHost.innerHTML = `<div class="empty">${
      scopeInfo.allFiles.length > 0
        ? esc(t('noFilterMatch'))
        : esc(scopeInfo.emptyText)
    }</div>`;
  } else {
    filesHost.innerHTML = renderDiffView(scopeInfo, files, selectedIdeObj);
  }

  restoreHorizontalScrolls(filesHost, hScrolls);
  if (savedScrollY > 0) window.scrollTo(0, savedScrollY);
}
