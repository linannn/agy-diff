import type { DiffFileCard, DiffHunk, DiffLine, DiffScope, DisplaySymbol } from './types.ts';

export interface DiffSection {
  secKey: string;
  kind: 'symbol' | 'divider' | 'range';
  symbol: DisplaySymbol | null;
  rangeLabel: string;
  jumpLine: number;
  lines: Array<{ line: DiffLine; lineIdx: number }>;
  added: number;
  removed: number;
}

export function uriToPath(uri: unknown): string {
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

export function pathToFileUri(absPath: string): string {
  const posix = String(absPath || '').replace(/\\/g, '/');
  // Handle Windows UNC paths (`//server/share/...` -> `file://server/share/...`) cleanly
  if (posix.startsWith('//') && !posix.startsWith('///')) {
    const encodedUnc = encodeURIComponent(posix.slice(2)).replace(/%2F/g, '/');
    return `file://${encodedUnc}`;
  }
  const prefixed = /^[A-Za-z]:\//.test(posix) ? `/${posix}` : posix;
  const encoded = encodeURIComponent(prefixed)
    .replace(/%2F/g, '/')
    .replace(/^\/([A-Za-z])%3A\//i, '/$1:/');
  return `file://${encoded}`;
}

export function computeActiveTurnNumber(
  loadedTurnNumber: number | null | undefined,
  selectedTurn: number | null | undefined,
): number | null {
  return loadedTurnNumber || selectedTurn || null;
}

export function makeCardKey(scope: DiffScope, relPath: string, activeTurn: number | null): string {
  const turnTag = scope === 'turn' ? String(activeTurn || 'latest') : '0';
  return `${scope}:${turnTag}:${relPath}`;
}

export function shouldApplyHideNoise({
  scope,
  filterQuery = '',
  hideNoise = true,
  codeFilesCount = 0,
}: {
  scope: DiffScope;
  filterQuery?: string;
  hideNoise?: boolean;
  codeFilesCount?: number;
}): boolean {
  return scope === 'git' && hideNoise && !filterQuery.trim() && codeFilesCount > 0;
}

export function filterFileCards(
  files: DiffFileCard[],
  {
    scope,
    filterQuery = '',
    hideNoise = true,
    codeFilesCount = 0,
  }: {
    scope: DiffScope;
    filterQuery?: string;
    hideNoise?: boolean;
    codeFilesCount?: number;
  },
): DiffFileCard[] {
  const q = filterQuery.trim().toLowerCase();
  const applyHideNoise = shouldApplyHideNoise({ scope, filterQuery: q, hideNoise, codeFilesCount });
  return files.filter((f) => {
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

export function formatHunkFallback(h: DiffHunk): string {
  const lines = h.lines || [];
  const newLines = lines.map((l) => l.newLine).filter((n): n is number => typeof n === 'number');
  const start = newLines.length ? newLines[0] : (h.newStart || 1);
  const end = newLines.length ? newLines[newLines.length - 1] : start;
  const range = end > start ? `L${start}–${end}` : `L${start}`;
  const ctx = String(h.header || '').replace(/^@@[^@]*@@\s*/, '').trim();
  return ctx ? `${range} · ${ctx}` : range;
}

export function splitHunkIntoSections(
  baseKey: string,
  h: DiffHunk,
  hunkIdx: number,
): DiffSection[] {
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

export interface CommentLineMeta {
  commentLine: number;
  lineRef: string;
  label: string;
  isDeletedLine: boolean;
}

export function resolveCommentLineMeta(
  fileName: string,
  line: Pick<DiffLine, 'type' | 'oldLine' | 'newLine' | 'anchorNewLine'>,
  fallbackLine: number,
): CommentLineMeta {
  const isDeletedLine = line.type === 'del' && line.oldLine != null;
  const commentLine = isDeletedLine
    ? line.oldLine!
    : (line.newLine ?? line.anchorNewLine ?? fallbackLine);
  const lineRef = isDeletedLine ? `-L${commentLine}` : `L${commentLine}`;
  return {
    commentLine,
    lineRef,
    label: `${fileName}:${lineRef}`,
    isDeletedLine,
  };
}

export function canRewindFileCard(
  scope: DiffScope,
  file: Pick<DiffFileCard, 'committedFallback'>,
): boolean {
  return !(scope === 'session' && Boolean(file.committedFallback));
}
