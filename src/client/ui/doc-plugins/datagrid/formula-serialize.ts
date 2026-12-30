import { colIndexToLetter } from './helpers';
import { childNodes, mapFormulaNodes } from './formula-refs';
import type { CellRef, CellRefPart, FormulaAST, RangeRef } from './formula-ast';

// ─── Serializer (internal format) ────────────────────────────────────────────

function serializePart(part: CellRefPart): string {
  return part.relative ? `[${part.id}]` : `{${part.id}}`;
}

function serializeRef(node: CellRef | RangeRef): string {
  if (node.type === 'range') return serializeRef(node.from) + ':' + serializeRef(node.to);
  const s = node.sheet ? `S{${node.sheet.id}}` : '';
  const rPart = node.row.id === '*' ? '' : `R${serializePart(node.row)}`;
  const cPart = node.col.id === '*' ? '' : `C${serializePart(node.col)}`;
  return `{${rPart}${cPart}${s}}`;
}

/**
 * Write a formula out again with its references rendered by `ref`.
 *
 * Everything else is copied from the source, so a formula keeps the spacing and
 * line breaks it was typed with. Only function names and booleans are changed,
 * to upper case, and not the call of a name the formula itself uses as a name:
 * `col(9)` after `LET(col, LAMBDA(…), …)` stays as typed.
 *
 * `compact` leaves out the whitespace between tokens, for HyperFormula.
 */
function renderFormula(ast: FormulaAST, ref: (node: CellRef | RangeRef) => string, compact = false): string {
  const names = new Set<string>();
  mapFormulaNodes<void>(ast.body, (node, map) => {
    if (node.type === 'name') names.add(node.name.toLowerCase());
    else childNodes(node).forEach(map);
  });

  let out = '';
  let at = 0;
  const copyTo = (end: number) => {
    const text = ast.source.slice(at, end);
    out += compact ? text.replace(/[ \t\r\n]+/g, '') : text;
    at = end;
  };
  const put = (start: number, end: number, text: string) => {
    copyTo(start);
    out += text;
    at = end;
  };

  // Children come in source order, so the pieces do too.
  mapFormulaNodes<void>(ast.body, (node, map) => {
    switch (node.type) {
      case 'cellRef':
      case 'range': put(node.start, node.end, ref(node)); break;
      case 'error': put(node.start, node.end, node.errorType); break;
      case 'boolean': put(node.start, node.end, node.value ? 'TRUE' : 'FALSE'); break;
      // Whitespace inside a string is part of it.
      case 'string': put(node.start, node.end, node.raw); break;
      case 'function': {
        const end = node.start + node.name.length;
        if (!names.has(node.name.toLowerCase())) put(node.start, end, node.name);
        node.args.forEach(map);
        break;
      }
      default: childNodes(node).forEach(map);
    }
  });
  copyTo(ast.source.length);
  return out;
}

/** Serialize an AST to internal format: {R{id}C{id}} / {R[id]C[id]}. */
export function serialize(ast: FormulaAST): string {
  return renderFormula(ast, serializeRef);
}

// ─── Serialize to A1 format ──────────────────────────────────────────────────

function quoteSheetName(name: string): string {
  return /[\s!':]/.test(name) ? `'${name.replace(/'/g, "''")}'` : name;
}

// ─── Shared serialization machinery ──────────────────────────────────────────

type SheetRowColLookup = (sheetId: string) => {
  idToRowIndex: (id: string) => number | undefined;
  idToColIndex: (id: string) => number | undefined;
  totalRows?: number;
  totalCols?: number;
} | undefined;

type ResolvedRef = {
  rowIdx: number | undefined;
  colIdx: number | undefined;
  isWholeCol: boolean;
  isWholeRow: boolean;
  sheetPrefix: string;
  totalRows?: number;
  totalCols?: number;
};

/**
 * Resolve a cellRef to target indices. Cross-sheet refs use the target sheet's
 * lookups (and its totals for whole-col/whole-row expansion); '#REF!' if unresolvable.
 *
 * A reference that names a sheet resolves on that sheet or not at all: with no
 * lookup for it, it is '#REF!', never looked up among the current sheet's ids.
 * Imported sheets all have an `r1` and a `c1`, so those ids would be found
 * there — and the reference would quietly point at the wrong sheet's cell.
 */
function resolveRef(
  node: CellRef,
  idToRowIndex: (id: string) => number | undefined,
  idToColIndex: (id: string) => number | undefined,
  sheetNameLookup?: (sheetId: string) => string | undefined,
  sheetRowColLookup?: SheetRowColLookup,
  totalRows?: number,
  totalCols?: number,
): ResolvedRef | '#REF!' {
  const targetLookups = node.sheet && sheetRowColLookup ? sheetRowColLookup(node.sheet.id) : undefined;
  if (node.sheet && !targetLookups) return '#REF!';
  const rowLookup = targetLookups?.idToRowIndex ?? idToRowIndex;
  const colLookup = targetLookups?.idToColIndex ?? idToColIndex;
  const effectiveTotalRows = targetLookups?.totalRows ?? totalRows;
  const effectiveTotalCols = targetLookups?.totalCols ?? totalCols;
  const isWholeCol = node.row.id === '*';
  const isWholeRow = node.col.id === '*';
  const rowIdx = isWholeCol ? undefined : rowLookup(node.row.id);
  const colIdx = isWholeRow ? undefined : colLookup(node.col.id);
  if (!isWholeCol && rowIdx === undefined) return '#REF!';
  if (!isWholeRow && colIdx === undefined) return '#REF!';
  let sheetPrefix = '';
  if (node.sheet && sheetNameLookup) {
    const name = sheetNameLookup(node.sheet.id);
    if (name === undefined) return '#REF!';
    sheetPrefix = quoteSheetName(name) + '!';
  }
  return { rowIdx, colIdx, isWholeCol, isWholeRow, sheetPrefix, totalRows: effectiveTotalRows, totalCols: effectiveTotalCols };
}

// ─── Serialize to A1 format ──────────────────────────────────────────────────

/**
 * Serialize an AST to A1 format. Relative refs become A1, absolute become $A$1.
 *
 * Without totals this is the text shown to the user, where a whole column is
 * `B:B` and an open-ended range `B2:B`. With `totalRows`/`totalCols` (the size
 * of the sheet, or of the sheet a reference names) it is the text for
 * HyperFormula, which needs a concrete rectangle: a whole column runs from row
 * 1 to the last row, a whole row from column A to the last column. Which of
 * the two an endpoint gets depends on which end of the range it is, so `B:B`
 * is `B$1:B$5` — given the last row at both ends it was the single cell
 * `B$5:B$5`, and `SUM(B:B)` added up one row.
 */
export function serializeA1(
  ast: FormulaAST,
  cellRow: number, cellCol: number,
  idToRowIndex: (id: string) => number | undefined,
  idToColIndex: (id: string) => number | undefined,
  sheetNameLookup?: (sheetId: string) => string | undefined,
  sheetRowColLookup?: SheetRowColLookup,
  totalRows?: number,
  totalCols?: number,
): string {
  const ref = (node: CellRef, r: ResolvedRef, end: 'from' | 'to'): string => {
    let cellA1: string;
    if (r.isWholeCol) {
      const colStr = (node.col.relative ? '' : '$') + colIndexToLetter(r.colIdx!);
      // HyperFormula has no `B2:B`, so a column-only endpoint gets a concrete row.
      cellA1 = r.totalRows !== undefined ? colStr + '$' + (end === 'from' ? 1 : r.totalRows) : colStr;
    } else if (r.isWholeRow) {
      const rowStr = (node.row.relative ? '' : '$') + (r.rowIdx! + 1);
      cellA1 = r.totalCols !== undefined ? '$' + colIndexToLetter(end === 'from' ? 0 : r.totalCols - 1) + rowStr : rowStr;
    } else {
      const colStr = (node.col.relative ? '' : '$') + colIndexToLetter(r.colIdx!);
      const rowStr = (node.row.relative ? '' : '$') + (r.rowIdx! + 1);
      cellA1 = colStr + rowStr;
    }
    return r.sheetPrefix + cellA1;
  };

  /** One end of a range, resolved on the current sheet or on the sheet the range names. */
  const endpoint = (node: CellRef, end: 'from' | 'to', target?: ReturnType<SheetRowColLookup>): string => {
    const resolved = resolveRef(
      node,
      target?.idToRowIndex ?? idToRowIndex, target?.idToColIndex ?? idToColIndex,
      sheetNameLookup, sheetRowColLookup,
      target?.totalRows ?? totalRows, target?.totalCols ?? totalCols,
    );
    return resolved === '#REF!' ? '#REF!' : ref(node, resolved, end);
  };

  const range = (node: RangeRef): string => {
    if (node.from.sheet) {
      // Cross-sheet range: sheet name only on 'from' (e.g., Sheet!A1:B2), and the
      // 'to' endpoint resolves against the target sheet's lookups.
      const fromStr = endpoint(node.from, 'from');
      if (fromStr === '#REF!') return '#REF!';
      const target = sheetRowColLookup ? sheetRowColLookup(node.from.sheet.id) : undefined;
      const toStr = endpoint({ ...node.to, sheet: undefined }, 'to', target);
      if (toStr === '#REF!') return fromStr;
      return fromStr + ':' + toStr;
    }
    const fromStr = endpoint(node.from, 'from');
    const toStr = endpoint(node.to, 'to');
    if (fromStr === '#REF!' || toStr === '#REF!') return '#REF!';
    return fromStr + ':' + toStr;
  };

  // A reference that is not in a range is a single cell: which end it is does not matter.
  return renderFormula(
    ast, node => node.type === 'range' ? range(node) : endpoint(node, 'to'),
    totalRows !== undefined || totalCols !== undefined,
  );
}

// ─── Serialize to R1C1 format ────────────────────────────────────────────────

/** Serialize an AST to R1C1 format. Absolute = R1C1 (1-based), relative = R[offset]C[offset]. */
export function serializeR1C1(
  ast: FormulaAST,
  cellRow: number, cellCol: number,
  idToRowIndex: (id: string) => number | undefined,
  idToColIndex: (id: string) => number | undefined,
  sheetNameLookup?: (sheetId: string) => string | undefined,
  sheetRowColLookup?: SheetRowColLookup,
): string {
  const ref = (node: CellRef, r: ResolvedRef): string => {
    let r1c1: string;
    if (r.isWholeCol) {
      const colPart = node.col.relative ? `[${r.colIdx! - cellCol}]` : `${r.colIdx! + 1}`;
      r1c1 = `C${colPart}`;
    } else if (r.isWholeRow) {
      const rowPart = node.row.relative ? `[${r.rowIdx! - cellRow}]` : `${r.rowIdx! + 1}`;
      r1c1 = `R${rowPart}`;
    } else {
      const rowOffset = r.rowIdx! - cellRow;
      const colOffset = r.colIdx! - cellCol;
      const rowPart = node.row.relative ? (rowOffset === 0 ? '' : `[${rowOffset}]`) : `${r.rowIdx! + 1}`;
      const colPart = node.col.relative ? (colOffset === 0 ? '' : `[${colOffset}]`) : `${r.colIdx! + 1}`;
      r1c1 = `R${rowPart}C${colPart}`;
    }
    return r.sheetPrefix + r1c1;
  };

  const render = (node: CellRef | RangeRef): string => {
    if (node.type === 'cellRef') {
      const resolved = resolveRef(node, idToRowIndex, idToColIndex, sheetNameLookup, sheetRowColLookup);
      return resolved === '#REF!' ? '#REF!' : ref(node, resolved);
    }
    const from = render(node.from);
    const to = render(node.to);
    // The sheet is written once: Sheet!A1:B2, not Sheet!A1:Sheet!B2
    return from + ':' + (node.from.sheet && to !== '#REF!' ? to.slice(to.indexOf('!') + 1) : to);
  };

  return renderFormula(ast, render);
}
