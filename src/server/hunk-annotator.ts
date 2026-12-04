import type { AstSymbol, DiffHunk, DisplaySymbol } from '../shared/types.ts';

/**
 * Annotates Diff hunks & lines with enclosing AST symbols so the UI can render
 * crisp method/function headers right inline above their corresponding diff lines
 * (instead of dumping a noisy pill wall at the top of the file).
 */
export function annotateHunksWithSymbols(
  hunks: DiffHunk[],
  symbols: AstSymbol[] | null | undefined,
  fileStem = '',
): DiffHunk[] {
  if (!Array.isArray(hunks) || hunks.length === 0) return hunks || [];
  const callables = (symbols || []).filter((s) => s.kind !== 'class');
  const classes = (symbols || []).filter((s) => s.kind === 'class');

  const toDisplaySym = (sym: AstSymbol, jumpLineOverride?: number): DisplaySymbol => {
    const displayClass = sym.className && sym.className !== fileStem
      ? (sym.className.startsWith(`${fileStem}.`) ? sym.className.slice(fileStem.length + 1) : sym.className)
      : '';
    return {
      kind: sym.kind,
      name: sym.name,
      className: sym.className || '',
      displayClass,
      fullName: sym.fullName || sym.name,
      params: sym.params || '',
      startLine: sym.startLine,
      nameLine: sym.nameLine || sym.startLine,
      jumpLine: jumpLineOverride || sym.nameLine || sym.startLine,
    };
  };

  const lineInSym = (
    lineNum: number | null | undefined,
    sym: AstSymbol,
    isDeletion: boolean,
    addedLines: Set<number> | null,
  ): boolean => {
    if (lineNum == null || !Number.isFinite(lineNum)) return false;
    if (isDeletion) {
      // Allow deletion at sym.startLine when sym.startLine itself was replaced (signature or 1-line edit);
      // pure deletion of a preceding method right above untouched sym has no add at sym.startLine.
      if (lineNum === sym.startLine) return Boolean(addedLines && addedLines.has(sym.startLine));
      return lineNum > sym.startLine && lineNum <= sym.endLine;
    }
    return lineNum >= sym.startLine && lineNum <= sym.endLine;
  };

  const findEnclosing = (
    lineNum: number | null | undefined,
    list: AstSymbol[],
    { isDeletion = false, addedLines = null }: { isDeletion?: boolean; addedLines?: Set<number> | null } = {},
  ): AstSymbol | null => {
    if (lineNum == null || !Number.isFinite(lineNum)) return null;
    let best: AstSymbol | null = null;
    for (const s of list) {
      if (lineInSym(lineNum, s, isDeletion, addedLines)) {
        if (!best || (s.endLine - s.startLine) < (best.endLine - best.startLine)) {
          best = s;
        }
      }
    }
    return best;
  };

  return hunks.map((h) => {
    const lines = Array.isArray(h.lines) ? h.lines : [];
    const addedLines = new Set<number>();
    for (const l of lines) {
      if (l.type === 'add' && l.newLine != null) addedLines.add(l.newLine);
    }

    const firstChanged = lines.find((l) => l.type !== 'ctx');
    const isDelFirst = firstChanged?.type === 'del';
    const firstLineNum = firstChanged?.newLine ?? firstChanged?.anchorNewLine ?? h.newStart;

    const startSym = findEnclosing(firstLineNum, callables, { isDeletion: isDelFirst, addedLines })
      || findEnclosing(firstLineNum, classes, { isDeletion: isDelFirst, addedLines });

    const announced = new Set<string>();
    let hunkSymbol: DisplaySymbol | null = null;
    if (startSym && startSym.startLine <= firstLineNum) {
      hunkSymbol = toDisplaySym(startSym, firstLineNum);
      announced.add(`${startSym.fullName}:${startSym.startLine}`);
    }

    const annotatedLines = lines.map((l) => {
      if (l.newLine == null) return l;
      const startingHere = callables.find(
        (s) => (s.startLine === l.newLine || s.nameLine === l.newLine)
          && !announced.has(`${s.fullName}:${s.startLine}`),
      );
      if (startingHere) {
        const firstSymChange = lines.find((other) => {
          if (other.type === 'ctx') return false;
          const oln = other.newLine ?? other.anchorNewLine;
          return lineInSym(oln, startingHere, other.type === 'del', addedLines);
        });
        if (firstSymChange) {
          announced.add(`${startingHere.fullName}:${startingHere.startLine}`);
          const jLine = firstSymChange.newLine ?? firstSymChange.anchorNewLine ?? startingHere.nameLine;
          return {
            ...l,
            methodDivider: toDisplaySym(startingHere, jLine),
          };
        }
      }
      return l;
    });

    return {
      ...h,
      symbol: hunkSymbol,
      lines: annotatedLines,
    };
  });
}
