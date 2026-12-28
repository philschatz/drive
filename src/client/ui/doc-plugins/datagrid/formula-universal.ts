import { letterToColIndex } from './helpers';
import { parseInternal } from './formula-parse';
import type { FormulaAST } from './formula-ast';

// ─── parseFormula (universal parser) ─────────────────────────────────────────

type IdLookup = (index: number) => string;

/**
 * What the text of a formula is written in.
 *
 * `'auto'` is text someone typed: A1, with R1C1 and stored references accepted
 * where they cannot be mistaken for A1.
 *
 * `'r1c1'` is text known to be R1C1: a formula on its way through fill or
 * paste. It matters for whole columns and rows, which R1C1 writes `C1` and
 * `R1`, and those are also the A1 cells C1 and R1. Read as A1, `=SUM($A:$A)`
 * filled down came back as `=SUM(C1:C1)`.
 */
export type FormulaNotation = 'auto' | 'r1c1';

type Converted = { result: string; consumed: number };

const A1_CELL = /^(\$?)([A-Za-z]{1,3})(\$?)(\d+)(?![A-Za-z0-9_(])/;
const A1_COLUMN = /^(\$?)([A-Za-z]{1,3})(?![A-Za-z0-9(])/;
const A1_COLUMN_THEN_CELL = /^(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})(\$?)(\d+)(?![A-Za-z0-9_(])/;
const A1_COLUMNS = /^(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})(?![A-Za-z0-9(])/;
const A1_ROWS = /^(\$?)(\d+):(\$?)(\d+)(?![A-Za-z_.(])/;
const R1C1_CELL = /^R(\d+|\[-?\d+\])?C(\d+|\[-?\d+\])?(?![A-Za-z])/;
// A whole row or column. Never a name: `C1(`, `C2024!A1` (a sheet), `R2D2`.
const R1C1_LINE = /^([RC])(\d+|\[-?\d+\])(?![A-Za-z0-9_(\[!])/;

/**
 * Parse a formula in A1, R1C1, or canonical format, always producing
 * a canonical AST with CellRef nodes using CellRefPart { id, relative }.
 *
 * Pre-processes the formula to convert A1 and R1C1 refs to canonical syntax,
 * then calls parseInternal().
 *
 * When `lookupSheetId` is provided, `SheetName!A1` and `'Sheet Name'!A1`
 * prefixes are converted to `S{sheetId}` in the canonical form.
 *
 * A range may leave out a line. `B:B` is the whole column (`{C}:{C}`), `1:1`
 * the whole row (`{R}:{R}`) and `B2:B` runs from B2 to the end of the column
 * (`{RC}:{C}`). None of them names the sheet's last row: that is filled in
 * each time the formula is evaluated, so a row added later is included.
 */
export function parseFormula(
  formula: string,
  cellRow: number, cellCol: number,
  lookupRowId: IdLookup, lookupColId: IdLookup,
  lookupSheetId?: (name: string) => string | undefined,
  /** For cross-sheet refs: given a sheetId, return row/col lookups for that sheet. */
  lookupSheetRowColIds?: (sheetId: string) => { rowId: IdLookup; colId: IdLookup } | undefined,
  notation: FormulaNotation = 'auto',
): FormulaAST {
  let result = '';
  let i = 0;
  const len = formula.length;

  /** Try to consume a sheet prefix at position i. Returns [sheetId, newI] or null. */
  function tryParseSheetPrefix(): [string, number] | null {
    if (!lookupSheetId) return null;
    let j = i;
    let sheetName: string;

    if (j < len && formula[j] === "'") {
      // Quoted sheet name: 'Sheet Name'!
      j++; // skip opening quote
      let name = '';
      while (j < len) {
        if (formula[j] === "'") {
          if (j + 1 < len && formula[j + 1] === "'") {
            name += "'";
            j += 2;
          } else {
            j++; // skip closing quote
            break;
          }
        } else {
          name += formula[j];
          j++;
        }
      }
      if (j >= len || formula[j] !== '!') return null;
      j++; // skip '!'
      sheetName = name;
    } else {
      // Unquoted sheet name: letters/digits/underscores followed by !
      const rest = formula.slice(j);
      const m = rest.match(/^([A-Za-z0-9_]+)!/);
      if (!m) return null;
      sheetName = m[1];
      j += m[0].length;
    }

    const sheetId = lookupSheetId(sheetName);
    if (sheetId === undefined) return null;
    return [sheetId, j];
  }

  /** Where the reference after a missing sheet's `Name!` ends, so the whole of it becomes #REF!. */
  function skipRefAfterBang(j: number): number {
    const rest = formula.slice(j);
    const m = rest.match(/^(\$?[A-Za-z]+\$?\d+:\$?[A-Za-z]+\$?\d+)/) ||
              rest.match(/^(\$?[A-Za-z]+\$?\d+)/) ||
              rest.match(/^(\$?[A-Za-z]+:\$?[A-Za-z]+)/) ||
              rest.match(/^(\$?\d+:\$?\d+)/);
    return m ? j + m[0].length : j;
  }

  /** Whether position j is inside a word (a name, a number), where no reference can start. */
  function midWord(j: number): boolean {
    return j > 0 && /[A-Za-z0-9_.]/.test(formula[j - 1]);
  }

  /** The row and column id lookups of the sheet a reference is on. */
  function linesOf(targetSheetId?: string): { rowId: IdLookup; colId: IdLookup } {
    const sheetLookups = targetSheetId && lookupSheetRowColIds ? lookupSheetRowColIds(targetSheetId) : undefined;
    return { rowId: sheetLookups?.rowId ?? lookupRowId, colId: sheetLookups?.colId ?? lookupColId };
  }

  /** Convert a column-only ref (e.g. B or $B) to canonical format — omits R part. */
  function convertColOnly(dollarCol: string, colLetters: string, sheetSuffix: string, targetSheetId?: string): string {
    const colIdx = letterToColIndex(colLetters.toUpperCase());
    const colAbsolute = dollarCol === '$';
    const colId = linesOf(targetSheetId).colId(colIdx);
    const colStr = colAbsolute ? `{${colId}}` : `[${colId}]`;
    return `{C${colStr}${sheetSuffix}}`;
  }

  /** Convert a row-only ref (e.g. 1 or $1) to canonical format — omits C part. */
  function convertRowOnly(dollarRow: string, rowDigits: string, sheetSuffix: string, targetSheetId?: string): string {
    const rowIdx = parseInt(rowDigits, 10) - 1;
    const rowAbsolute = dollarRow === '$';
    const rowId = linesOf(targetSheetId).rowId(rowIdx);
    const rowStr = rowAbsolute ? `{${rowId}}` : `[${rowId}]`;
    return `{R${rowStr}${sheetSuffix}}`;
  }

  /** Convert an A1 cell ref to canonical format with optional sheet suffix. */
  function convertA1(dollarCol: string, colLetters: string, dollarRow: string, rowDigits: string, sheetSuffix: string, targetSheetId?: string): string {
    const colIdx = letterToColIndex(colLetters.toUpperCase());
    const rowIdx = parseInt(rowDigits, 10) - 1;
    const colAbsolute = dollarCol === '$';
    const rowAbsolute = dollarRow === '$';
    // For cross-sheet refs, use the target sheet's row/col lookups
    const lines = linesOf(targetSheetId);
    const rowId = lines.rowId(rowIdx);
    const colId = lines.colId(colIdx);
    const rowStr = rowAbsolute ? `{${rowId}}` : `[${rowId}]`;
    const colStr = colAbsolute ? `{${colId}}` : `[${colId}]`;
    return `{R${rowStr}C${colStr}${sheetSuffix}}`;
  }

  /**
   * One R1C1 reference at the start of `rest`: a cell (`R2C3`, `R[-1]C`, `RC`), a
   * whole column (`C3`, `C[-1]`) or a whole row (`R2`, `R[1]`).
   *
   * `C3` and `R2` are also A1 cells, so those two are read as lines only when
   * `absoluteLines` is set. `C[-1]` and `R[1]` hold a bracket, which no A1
   * reference does, and are read always.
   */
  function matchR1C1(
    rest: string, sheetSuffix: string, targetSheetId: string | undefined, absoluteLines: boolean,
  ): { text: string; length: number; line: boolean } | null {
    const lines = linesOf(targetSheetId);
    // `[n]` is an offset from this cell, a bare number a 1-based position.
    const rowPart = (part: string) => part[0] === '['
      ? `[${lines.rowId(cellRow + parseInt(part.slice(1, -1), 10))}]`
      : `{${lines.rowId(parseInt(part, 10) - 1)}}`;
    const colPart = (part: string) => part[0] === '['
      ? `[${lines.colId(cellCol + parseInt(part.slice(1, -1), 10))}]`
      : `{${lines.colId(parseInt(part, 10) - 1)}}`;

    const cell = rest.match(R1C1_CELL);
    if (cell) {
      // A missing part is this cell's own row or column: RC[-1], R[-1]C, RC.
      return { text: `{R${rowPart(cell[1] ?? '[0]')}C${colPart(cell[2] ?? '[0]')}${sheetSuffix}}`, length: cell[0].length, line: false };
    }
    const line = rest.match(R1C1_LINE);
    if (line && (absoluteLines || line[2][0] === '[')) {
      const part = line[1] === 'R' ? rowPart(line[2]) : colPart(line[2]);
      return { text: `{${line[1]}${part}${sheetSuffix}}`, length: line[0].length, line: true };
    }
    return null;
  }

  /** Try to match and convert an R1C1 ref, or a range of two, at the given position. Returns null if no match. */
  function tryConvertR1C1(rest: string, sheetSuffix = '', targetSheetId?: string): Converted | null {
    const first = matchR1C1(rest, sheetSuffix, targetSheetId, notation === 'r1c1');
    if (!first) return null;
    // A range: R2C3:R1642C3, C[-2]:C[-2]. Its first end was R1C1, so the second is
    // too, whatever the notation: in `R2C1:C1` the `C1` is a column.
    if (rest[first.length] === ':') {
      const second = matchR1C1(rest.slice(first.length + 1), sheetSuffix, targetSheetId, true);
      if (second) return { result: first.text + ':' + second.text, consumed: first.length + 1 + second.length };
    }
    // R1C1 may write a whole column once (`C1`). Stored, it is always a range.
    return { result: first.line ? first.text + ':' + first.text : first.text, consumed: first.length };
  }

  /**
   * The reference at the start of `rest` in canonical form, or null if there is
   * none. `sheetSuffix` and `targetSheetId` are set when a `Sheet!` prefix came
   * just before it; both ends of a range are then on that sheet.
   */
  function convertReference(rest: string, sheetSuffix: string, targetSheetId?: string): Converted | null {
    // Text known to be R1C1 is read as R1C1 first: there `C1:C1` is column 1.
    if (notation === 'r1c1') {
      const r1c1 = tryConvertR1C1(rest, sheetSuffix, targetSheetId);
      if (r1c1) return r1c1;
    }

    const cell = rest.match(A1_CELL);
    if (cell) {
      const from = convertA1(cell[1], cell[2], cell[3], cell[4], sheetSuffix, targetSheetId);
      if (rest[cell[0].length] === ':') {
        const after = rest.slice(cell[0].length + 1);
        const to = after.match(A1_CELL);
        if (to) {
          // A1:B2
          return {
            result: from + ':' + convertA1(to[1], to[2], to[3], to[4], sheetSuffix, targetSheetId),
            consumed: cell[0].length + 1 + to[0].length,
          };
        }
        // B2:B — open-ended. The end is the column itself, not the row that is
        // last today, so a row added below is part of the range.
        const column = after.match(A1_COLUMN);
        if (column) {
          return {
            result: from + ':' + convertColOnly(column[1], column[2], sheetSuffix, targetSheetId),
            consumed: cell[0].length + 1 + column[0].length,
          };
        }
      }
      return { result: from, consumed: cell[0].length };
    }

    // R2C3, RC[-1], and the forms of a whole row or column that hold a bracket.
    if (notation !== 'r1c1') {
      const r1c1 = tryConvertR1C1(rest, sheetSuffix, targetSheetId);
      if (r1c1) return r1c1;
    }

    // B:B5 — a column-only start is row 1
    const columnThenCell = rest.match(A1_COLUMN_THEN_CELL);
    if (columnThenCell) {
      const m = columnThenCell;
      return {
        result: convertA1(m[1], m[2], '', '1', sheetSuffix, targetSheetId) + ':' + convertA1(m[3], m[4], m[5], m[6], sheetSuffix, targetSheetId),
        consumed: m[0].length,
      };
    }

    // Whole columns: B:B, $A:$C, A:Z
    const columns = rest.match(A1_COLUMNS);
    if (columns) {
      return {
        result: convertColOnly(columns[1], columns[2], sheetSuffix, targetSheetId) + ':' + convertColOnly(columns[3], columns[4], sheetSuffix, targetSheetId),
        consumed: columns[0].length,
      };
    }

    // Whole rows: 1:1, $1:$5
    const rows = rest.match(A1_ROWS);
    if (rows) {
      return {
        result: convertRowOnly(rows[1], rows[2], sheetSuffix, targetSheetId) + ':' + convertRowOnly(rows[3], rows[4], sheetSuffix, targetSheetId),
        consumed: rows[0].length,
      };
    }

    return null;
  }

  while (i < len) {
    const ch = formula[i];

    // Pass through string literals unchanged
    if (ch === '"') {
      result += ch;
      i++;
      while (i < len) {
        if (formula[i] === '"') {
          result += '"';
          if (i + 1 < len && formula[i + 1] === '"') {
            result += '"';
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          result += formula[i];
          i++;
        }
      }
      continue;
    }

    // Canonical refs: pass through unchanged. `{C{id}}` (a whole column) as well
    // as `{R…}`: read letter by letter, the id inside it was taken for a cell.
    if (ch === '{' && /^\{[RC][{\[]/.test(formula.slice(i, i + 3))) {
      // Find closing }
      let j = i + 2;
      let depth = 1;
      while (j < len && depth > 0) {
        if (formula[j] === '{') depth++;
        else if (formula[j] === '}') depth--;
        j++;
      }
      result += formula.slice(i, j);
      i = j;
      continue;
    }

    // Quoted sheet prefix: 'Sheet Name'!A1
    if (ch === "'" && lookupSheetId) {
      const sheetResult = tryParseSheetPrefix();
      if (sheetResult) {
        const [sheetId, afterBang] = sheetResult;
        const converted = convertReference(formula.slice(afterBang), `S{${sheetId}}`, sheetId);
        if (converted) {
          result += converted.result;
          i = afterBang + converted.consumed;
          continue;
        }
        // Not a valid ref after the sheet name — it becomes #REF! below
      }
      // Sheet not found — consume 'Name'! syntax and emit #REF! for the ref
      {
        let j = i + 1; // skip opening '
        while (j < len) {
          if (formula[j] === "'") {
            if (j + 1 < len && formula[j + 1] === "'") j += 2;
            else { j++; break; }
          } else j++;
        }
        if (j < len && formula[j] === '!') {
          result += '#REF!';
          i = skipRefAfterBang(j + 1);
          continue;
        }
      }
      result += ch;
      i++;
      continue;
    }

    // R1C1 format: R followed by digit or [ (but not followed by letter making it a cell ref like R1 in A1 mode)
    // R1C1 absolute: R<digits>C<digits> (1-based)
    // R1C1 relative: R[<offset>]C[<offset>]
    // Mixed combinations, and a whole row or column: R[1], C[-2] (R1 and C3 only in R1C1 text)
    if ((ch === 'R' || ch === 'C') && i + 1 < len && !midWord(i)) {
      const converted = tryConvertR1C1(formula.slice(i));
      if (converted) {
        result += converted.result;
        i += converted.consumed;
        continue;
      }
    }

    // A whole row written without `$`: 1:1, 2:5. Nothing else in a formula is
    // digits, a colon, digits.
    if (ch >= '0' && ch <= '9' && !midWord(i)) {
      const rows = formula.slice(i).match(A1_ROWS);
      if (rows) {
        result += convertRowOnly(rows[1], rows[2], '') + ':' + convertRowOnly(rows[3], rows[4], '');
        i += rows[0].length;
        continue;
      }
    }

    // A1 format: possibly preceded by SheetName! (unquoted)
    // Never from inside a word: in `Total2024` or `PARC2`, `al2024` and `RC2` are
    // not references. The word passes through whole and fails to parse.
    if ((ch === '$' || (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) && !midWord(i)) {
      // Try unquoted sheet prefix first: SheetName!A1
      let sheetSuffix = '';
      let targetSheetId: string | undefined;
      const saved = i;
      if (lookupSheetId) {
        const sheetResult = tryParseSheetPrefix();
        if (sheetResult) {
          const [sheetId, afterBang] = sheetResult;
          sheetSuffix = `S{${sheetId}}`;
          targetSheetId = sheetId;
          i = afterBang;
        } else {
          // A sheet that doesn't exist: read as a column, `PastMonth2` would be
          // column PASTMONTH (3,355,378,084,975), which the importer creates.
          const missing = formula.slice(i).match(/^[A-Za-z0-9_]+!/);
          if (missing) {
            result += '#REF!';
            i = skipRefAfterBang(i + missing[0].length);
            continue;
          }
        }
      }

      const converted = convertReference(formula.slice(i), sheetSuffix, targetSheetId);
      if (converted) {
        result += converted.result;
        i += converted.consumed;
        continue;
      }

      // If we consumed a sheet prefix but no reference followed, backtrack
      if (sheetSuffix) {
        i = saved;
      }

      // Check for function name / boolean (original logic)
      const rest2 = formula.slice(i);
      const nameMatch = rest2.match(/^[A-Za-z]+/);
      if (nameMatch) {
        const name = nameMatch[0].toUpperCase();
        if (name === 'TRUE' || name === 'FALSE') {
          // Let the tokenizer handle it
          result += formula.slice(i, i + nameMatch[0].length);
          i += nameMatch[0].length;
          continue;
        }
        // Check if followed by '(' → function name, pass through
        let peek = i + nameMatch[0].length;
        while (peek < len && (formula[peek] === ' ' || formula[peek] === '\t')) peek++;
        if (peek < len && formula[peek] === '(') {
          result += formula.slice(i, i + nameMatch[0].length);
          i += nameMatch[0].length;
          continue;
        }
      }

      // Lone character — pass through
      result += ch;
      i++;
      continue;
    }

    result += ch;
    i++;
  }

  return parseInternal(result);
}
