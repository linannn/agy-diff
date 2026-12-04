import type { AstSymbol, DiffLine } from './types.ts';

export function splitTextLines(content: string): string[] {
  const s = String(content ?? '');
  if (!s) return [];
  const trimmed = s.endsWith('\r\n') ? s.slice(0, -2) : (s.endsWith('\n') ? s.slice(0, -1) : s);
  return trimmed.split(/\r?\n/);
}

export function fileStemOf(relPath: string): string {
  const norm = String(relPath || '').replace(/\\/g, '/');
  const slash = norm.lastIndexOf('/');
  const base = slash >= 0 ? norm.slice(slash + 1) : norm;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

export function lineMatchesSymbol(l: DiffLine, sym: AstSymbol, addedLinesSet: Set<number> | null): boolean {
  const ln = l.newLine ?? l.anchorNewLine;
  if (ln == null || !Number.isFinite(ln)) return false;
  if (l.type === 'del') {
    // Allow deletion anchored at sym.startLine ONLY if sym.startLine itself was also replaced (signature/1-line edit);
    // pure deletions of a preceding method above untouched sym have no add at sym.startLine.
    if (ln === sym.startLine) return Boolean(addedLinesSet && addedLinesSet.has(sym.startLine));
    return ln > sym.startLine && ln <= sym.endLine;
  }
  return ln >= sym.startLine && ln <= sym.endLine;
}
