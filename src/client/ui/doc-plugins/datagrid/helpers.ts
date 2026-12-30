import type { FormulaNode, CellRef, ErrorLiteral, FormulaNotation } from './formula-parser';
import { parseInternal, serialize, serializeA1, serializeR1C1, parseFormula, mapFormulaNodes, FormulaParseError } from './formula-parser';

/** Sort map entries by their float index. */
export function sortedEntries<T extends { index: number }>(map: Record<string, T>): [string, T][] {
  return Object.entries(map).sort((a, b) => a[1].index - b[1].index);
}

/** Convert a column index (0-based) to a spreadsheet letter (A, B, ... Z, AA, AB, ...) */
export function colIndexToLetter(i: number): string {
  let s = '';
  let n = i;
  while (n >= 0) {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  }
  return s;
}

/** Convert column letters (A, B, ..., Z, AA, AB, ...) to a 0-based index. */
export function letterToColIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

/**
 * Convert A1-style formula to canonical internal format.
 * Uses parseFormula to parse A1 refs, then serialize to canonical {R...C...} format.
 *
 * Pass `notation: 'r1c1'` when the text is known to be R1C1 — it came from
 * `internalToR1C1` or from a clipboard's `data-sheets-formula`. A whole column
 * there is `C1`, which typed text means as the cell C1.
 */
export function a1ToInternal(
  formula: string,
  cellRow: number,
  cellCol: number,
  sortedRowIds: string[],
  sortedColIds: string[],
  lookupSheetId?: (name: string) => string | undefined,
  /** For cross-sheet refs: given a sheetId, return row/col ID arrays and optional missing-ID callbacks. */
  lookupSheetRowColIds?: (sheetId: string) => {
    rowIds: string[]; colIds: string[];
    onMissingRow?: (idx: number) => string;
    onMissingCol?: (idx: number) => string;
  } | undefined,
  onMissingRow?: (idx: number) => string,
  onMissingCol?: (idx: number) => string,
  notation: FormulaNotation = 'auto',
): string {
  const ast = parseFormula(
    formula, cellRow, cellCol,
    (idx) => sortedRowIds[idx] ?? onMissingRow?.(idx) ?? `?row${idx}`,
    (idx) => sortedColIds[idx] ?? onMissingCol?.(idx) ?? `?col${idx}`,
    lookupSheetId,
    lookupSheetRowColIds
      ? (sheetId) => {
          const ids = lookupSheetRowColIds(sheetId);
          if (!ids) return undefined;
          return {
            rowId: (idx) => ids.rowIds[idx] ?? ids.onMissingRow?.(idx) ?? `?row${idx}`,
            colId: (idx) => ids.colIds[idx] ?? ids.onMissingCol?.(idx) ?? `?col${idx}`,
          };
        }
      : undefined,
    notation,
  );
  return serialize(ast);
}

/**
 * `a1ToInternal`, for text nobody is there to correct (a paste, a fill): a
 * formula that can't be read is kept as it is, and its cell shows `#ERROR!`.
 */
export function a1ToInternalOrText(...args: Parameters<typeof a1ToInternal>): string {
  try {
    return a1ToInternal(...args);
  } catch (err) {
    if (err instanceof FormulaParseError) return args[0];
    throw err;
  }
}

/**
 * Convert canonical internal format back to A1-style formula.
 * Parses canonical {R...C...} refs, then serializes to A1.
 *
 * With `expandWholeRefs` the result is for HyperFormula, not for display, and
 * differs in two ways: a whole column or row gets concrete bounds (`B:B` →
 * `B$1:B$5`), and a formula that is nothing but a range (`=Data!A:A`) is
 * wrapped as an array (`={Data!A$1:A$5}`). HyperFormula answers `#VALUE!` to a
 * bare range, and to `ARRAYFORMULA` of one; the array spills it, as Sheets does.
 */
export function internalToA1(
  formula: string,
  cellRow: number,
  cellCol: number,
  sortedRowIds: string[],
  sortedColIds: string[],
  sheetNameLookup?: (sheetId: string) => string | undefined,
  /** For cross-sheet refs: given a sheetId, return row/col ID arrays for that sheet. */
  sheetRowColLookup?: (sheetId: string) => { rowIds: string[]; colIds: string[] } | undefined,
  /** When true, expand whole-column/row refs to concrete cell refs (needed for HyperFormula). */
  expandWholeRefs?: boolean,
): string {
  try {
    const ast = parseInternal(formula);
    const a1 = serializeA1(
      ast, cellRow, cellCol,
      (id) => { const idx = sortedRowIds.indexOf(id); return idx === -1 ? undefined : idx; },
      (id) => { const idx = sortedColIds.indexOf(id); return idx === -1 ? undefined : idx; },
      sheetNameLookup,
      sheetRowColLookup
        ? (sheetId) => {
            const ids = sheetRowColLookup(sheetId);
            if (!ids) return undefined;
            return {
              idToRowIndex: (id) => { const idx = ids.rowIds.indexOf(id); return idx === -1 ? undefined : idx; },
              idToColIndex: (id) => { const idx = ids.colIds.indexOf(id); return idx === -1 ? undefined : idx; },
              ...(expandWholeRefs ? { totalRows: ids.rowIds.length, totalCols: ids.colIds.length } : {}),
            };
          }
        : undefined,
      expandWholeRefs ? sortedRowIds.length : undefined,
      expandWholeRefs ? sortedColIds.length : undefined,
    );
    // A range that lost an end (a deleted line, an unknown sheet) is `#REF!` and stays bare.
    if (expandWholeRefs && ast.body.type === 'range' && !a1.includes('#REF!')) return `={${a1.slice(1)}}`;
    return a1;
  } catch {
    return formula;
  }
}

/**
 * Convert canonical internal format to R1C1 format.
 * Parses canonical {R...C...} refs, then serializes to R1C1.
 */
export function internalToR1C1(
  formula: string,
  cellRow: number,
  cellCol: number,
  sortedRowIds: string[],
  sortedColIds: string[],
  sheetNameLookup?: (sheetId: string) => string | undefined,
  sheetRowColLookup?: (sheetId: string) => { rowIds: string[]; colIds: string[] } | undefined,
): string {
  try {
    const ast = parseInternal(formula);
    return serializeR1C1(
      ast, cellRow, cellCol,
      (id) => { const idx = sortedRowIds.indexOf(id); return idx === -1 ? undefined : idx; },
      (id) => { const idx = sortedColIds.indexOf(id); return idx === -1 ? undefined : idx; },
      sheetNameLookup,
      sheetRowColLookup
        ? (sheetId) => {
            const ids = sheetRowColLookup(sheetId);
            if (!ids) return undefined;
            return {
              idToRowIndex: (id) => { const idx = ids.rowIds.indexOf(id); return idx === -1 ? undefined : idx; },
              idToColIndex: (id) => { const idx = ids.colIds.indexOf(id); return idx === -1 ? undefined : idx; },
            };
          }
        : undefined,
    );
  } catch {
    return formula;
  }
}

/** Convert a single cell's raw string value to a HyperFormula-compatible value. */
export function cellToHfValue(
  rawValue: string | undefined,
  rowIdx: number,
  colIdx: number,
  sortedRowIds: string[],
  sortedColIds: string[],
  sheetNameLookup?: (sheetId: string) => string | undefined,
  sheetRowColLookup?: (sheetId: string) => { rowIds: string[]; colIds: string[] } | undefined,
): string | number | boolean | null {
  if (!rawValue || rawValue === '') return null;
  if (rawValue.startsWith('=')) {
    return internalToA1(rawValue, rowIdx, colIdx, sortedRowIds, sortedColIds, sheetNameLookup, sheetRowColLookup, true);
  }
  const num = Number(rawValue);
  if (!isNaN(num) && rawValue.trim() !== '') return num;
  if (rawValue === 'true') return true;
  if (rawValue === 'false') return false;
  return rawValue;
}

/** Build a HyperFormula-compatible 2D array from a sheet's cells. */
export function buildSheetData(
  cells: Record<string, { value: string }>,
  sortedRowIds: string[],
  sortedColIds: string[],
  sheetNameLookup?: (sheetId: string) => string | undefined,
  sheetRowColLookup?: (sheetId: string) => { rowIds: string[]; colIds: string[] } | undefined,
): (string | number | boolean | null)[][] {
  return sortedRowIds.map((rowId, rowIdx) =>
    sortedColIds.map((colId, colIdx) => {
      const cell = cells[`${rowId}:${colId}`];
      return cellToHfValue(cell?.value, rowIdx, colIdx, sortedRowIds, sortedColIds, sheetNameLookup, sheetRowColLookup);
    })
  );
}

/**
 * Get computed display value for a cell.
 * Looks up pre-computed formula results from the provided map (keyed by "sheetId:rowId:colId").
 * Falls back to rawValue for non-formula cells.
 */
export function getDisplayValue(computedValues: Map<string, string | number> | null, rawValue: string, sheetId: string, rowId: string, colId: string): string {
  const key = `${sheetId}:${rowId}:${colId}`;
  if (rawValue.startsWith('=') && computedValues) {
    const computed = computedValues.get(key);
    if (computed == null) return '';
    return String(computed);
  }
  // Spill target: cell has no raw value but has a computed (spilled) value
  if (!rawValue && computedValues?.has(key)) {
    return String(computedValues.get(key));
  }
  return rawValue || '';
}

export function shortId(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** Format a cell value with distribution uncertainty. */
export function formatDistValue(mean: number, stdev: number): string {
  const fmt = (v: number) => {
    if (Number.isInteger(v) && Math.abs(v) < 1e6) return String(v);
    return Math.abs(v) >= 1e6 || Math.abs(v) < 0.01 ? v.toExponential(2) : v.toFixed(2);
  };
  return `${fmt(mean)} ±${fmt(stdev)}`;
}

// --- Autofill ---

/** Detect if values form a numeric pattern (constant or arithmetic sequence). */
export function detectNumericPattern(
  values: string[],
): { type: 'constant' | 'arithmetic'; start: number; step: number } | null {
  if (values.length === 0) return null;
  const nums = values.map(v => Number(v));
  if (nums.some(n => isNaN(n)) || values.some(v => v.trim() === '')) return null;

  if (nums.length === 1) {
    return { type: 'constant', start: nums[0], step: 0 };
  }

  const step = nums[1] - nums[0];
  for (let i = 2; i < nums.length; i++) {
    if (Math.abs((nums[i] - nums[i - 1]) - step) > 1e-10) return null;
  }

  return { type: step === 0 ? 'constant' : 'arithmetic', start: nums[0], step };
}

/** Cycle through source values to produce fill values. */
export function cycleFill(
  values: string[],
  count: number,
  direction: 'forward' | 'backward',
): string[] {
  const len = values.length;
  if (len === 0 || count <= 0) return [];
  const results: string[] = [];
  for (let i = 0; i < count; i++) {
    if (direction === 'forward') {
      results.push(values[i % len]);
    } else {
      results.push(values[len - 1 - (i % len)]);
    }
  }
  if (direction === 'backward') results.reverse();
  return results;
}

/** Generate autofill values from source cell values. */
export function generateAutofillValues(
  sourceValues: string[],
  fillCount: number,
  direction: 'forward' | 'backward',
): string[] {
  if (sourceValues.length === 0 || fillCount <= 0) return [];

  if (sourceValues.every(v => v === '')) return Array(fillCount).fill('');

  // Formulas: cycle verbatim (relative offsets auto-adjust per cell position)
  if (sourceValues.every(v => v.startsWith('='))) {
    return cycleFill(sourceValues, fillCount, direction);
  }

  // Numeric pattern
  const pattern = detectNumericPattern(sourceValues);
  if (pattern) {
    const { start, step } = pattern;
    const lastVal = start + step * (sourceValues.length - 1);
    const results: string[] = [];
    for (let i = 1; i <= fillCount; i++) {
      if (direction === 'forward') {
        results.push(String(lastVal + step * i));
      } else {
        results.push(String(start - step * i));
      }
    }
    if (direction === 'backward') results.reverse();
    return results;
  }

  // Text/mixed: cycle
  return cycleFill(sourceValues, fillCount, direction);
}

/** Extract source values as strips for autofill. */
export function getAutofillSourceValues(
  cells: Record<string, { value: string }>,
  sortedRowIds: string[],
  sortedColIds: string[],
  sourceRange: { minCol: number; maxCol: number; minRow: number; maxRow: number },
  axis: 'row' | 'col',
): string[][] {
  if (axis === 'row') {
    // Vertical fill: one strip per column
    const strips: string[][] = [];
    for (let c = sourceRange.minCol; c <= sourceRange.maxCol; c++) {
      const strip: string[] = [];
      for (let r = sourceRange.minRow; r <= sourceRange.maxRow; r++) {
        const key = `${sortedRowIds[r]}:${sortedColIds[c]}`;
        strip.push(cells[key]?.value || '');
      }
      strips.push(strip);
    }
    return strips;
  } else {
    // Horizontal fill: one strip per row
    const strips: string[][] = [];
    for (let r = sourceRange.minRow; r <= sourceRange.maxRow; r++) {
      const strip: string[] = [];
      for (let c = sourceRange.minCol; c <= sourceRange.maxCol; c++) {
        const key = `${sortedRowIds[r]}:${sortedColIds[c]}`;
        strip.push(cells[key]?.value || '');
      }
      strips.push(strip);
    }
    return strips;
  }
}

// --- Formula rewriting on deletion ---

/**
 * Find the nearest surviving ID when `deletedId` has been removed.
 * Prefers scanning in `preferDirection` first (inward toward the other range endpoint),
 * then falls back to scanning the opposite direction.
 */
function findSurvivor(
  deletedId: string,
  sortedIds: readonly string[],
  deletedSet: ReadonlySet<string>,
  preferDirection: 'before' | 'after',
): string | null {
  const idx = sortedIds.indexOf(deletedId);
  if (idx === -1) return null;

  const scanBefore = () => {
    for (let i = idx - 1; i >= 0; i--) {
      if (!deletedSet.has(sortedIds[i])) return sortedIds[i];
    }
    return null;
  };
  const scanAfter = () => {
    for (let i = idx + 1; i < sortedIds.length; i++) {
      if (!deletedSet.has(sortedIds[i])) return sortedIds[i];
    }
    return null;
  };

  if (preferDirection === 'after') {
    return scanAfter() ?? scanBefore();
  }
  return scanBefore() ?? scanAfter();
}

/**
 * Rewrite a single internal-format formula, replacing refs to deleted IDs.
 * - Single cell ref with deleted row or col → #REF!
 * - Range endpoint with deleted row/col → shrink to nearest surviving neighbor
 * - If no survivor exists → #REF!
 * Returns the rewritten formula string, or null if unchanged.
 *
 * `sheetId` is the sheet losing the lines, where the formula also lives. A
 * reference that names another sheet is left as it is: imported sheets share
 * their line ids (`r1`, `c1`, …), so a deleted id may well be one it names.
 */
export function rewriteFormulaForDeletion(
  formula: string,
  deletedRowIds: ReadonlySet<string>,
  deletedColIds: ReadonlySet<string>,
  sortedRowIds: readonly string[],
  sortedColIds: readonly string[],
  sheetId?: string,
): string | null {
  let changed = false;

  const ast = parseInternal(formula);
  const onThisSheet = (ref: CellRef) => !ref.sheet || ref.sheet.id === sheetId;

  function makeError(start: number, end: number): ErrorLiteral {
    changed = true;
    return { type: 'error', errorType: '#REF!', start, end };
  }

  function rewriteRangeEndpoint(
    endpoint: CellRef,
    which: 'from' | 'to',
  ): CellRef | ErrorLiteral {
    let rowId = endpoint.row.id;
    let colId = endpoint.col.id;
    let endpointChanged = false;

    if (deletedRowIds.has(rowId)) {
      const prefer = which === 'from' ? 'after' : 'before';
      const survivor = findSurvivor(rowId, sortedRowIds, deletedRowIds, prefer);
      if (!survivor) return makeError(endpoint.start, endpoint.end);
      rowId = survivor;
      endpointChanged = true;
    }
    if (deletedColIds.has(colId)) {
      const prefer = which === 'from' ? 'after' : 'before';
      const survivor = findSurvivor(colId, sortedColIds, deletedColIds, prefer);
      if (!survivor) return makeError(endpoint.start, endpoint.end);
      colId = survivor;
      endpointChanged = true;
    }

    if (!endpointChanged) return endpoint;
    changed = true;
    return {
      ...endpoint,
      row: { ...endpoint.row, id: rowId },
      col: { ...endpoint.col, id: colId },
    };
  }

  function rewriteNode(node: FormulaNode): FormulaNode {
    return mapFormulaNodes(node, (n, map) => {
      switch (n.type) {
        case 'cellRef': {
          if (!onThisSheet(n)) return n;
          if (deletedRowIds.has(n.row.id) || deletedColIds.has(n.col.id)) {
            return makeError(n.start, n.end);
          }
          return n;
        }
        case 'range': {
          if (!onThisSheet(n.from)) return n;
          const from = rewriteRangeEndpoint(n.from, 'from');
          const to = rewriteRangeEndpoint(n.to, 'to');
          if (from.type === 'error' || to.type === 'error') {
            return makeError(n.start, n.end);
          }
          if (from === n.from && to === n.to) return n;
          return { ...n, from, to };
        }
        case 'binary': {
          const left = map(n.left);
          const right = map(n.right);
          if (left === n.left && right === n.right) return n;
          return { ...n, left, right };
        }
        case 'unary': {
          const operand = map(n.operand);
          if (operand === n.operand) return n;
          return { ...n, operand };
        }
        case 'function': {
          const args = n.args.map(map);
          if (args.every((a, i) => a === n.args[i])) return n;
          return { ...n, args };
        }
        case 'array': {
          const rows = n.rows.map(row => row.map(map));
          if (rows.every((row, r) => row.every((item, c) => item === n.rows[r][c]))) return n;
          return { ...n, rows };
        }
        case 'paren': {
          const expr = map(n.expr);
          if (expr === n.expr) return n;
          return { ...n, expr };
        }
        default:
          return n;
      }
    });
  }

  const newBody = rewriteNode(ast.body);
  if (!changed) return null;
  return serialize({ ...ast, body: newBody });
}

/**
 * Rewrite all formulas in a cells record that reference deleted row/col IDs.
 * Returns a map of cellKey → newValue for only the cells that changed.
 */
export function updateFormulasForDeletion(
  cells: Record<string, { value: string }>,
  deletedRowIds: ReadonlySet<string>,
  deletedColIds: ReadonlySet<string>,
  sortedRowIds: readonly string[],
  sortedColIds: readonly string[],
  /** The sheet the cells are on and the lines are deleted from. */
  sheetId?: string,
): Record<string, string> {
  const rewrites: Record<string, string> = {};
  for (const [key, cell] of Object.entries(cells)) {
    if (!cell.value.startsWith('=')) continue;
    // Skip cells that belong to deleted rows/cols (they'll be removed anyway)
    const [rowId, colId] = key.split(':');
    if (deletedRowIds.has(rowId) || deletedColIds.has(colId)) continue;
    try {
      const result = rewriteFormulaForDeletion(
        cell.value, deletedRowIds, deletedColIds, sortedRowIds, sortedColIds, sheetId,
      );
      if (result !== null) rewrites[key] = result;
    } catch {
      // If parsing fails, leave the formula as-is
    }
  }
  return rewrites;
}
