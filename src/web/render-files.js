import { renderFilterChips } from './render-chrome.js';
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
  makeImpactKey,
  runtime,
  splitPathParts,
  state,
  syncDocLang,
  t,
} from './state.js';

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

export function renderFilesView() {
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
