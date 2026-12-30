import { internalToR1C1, getDisplayValue } from './helpers';
import type { DataGridCell, DataGridCellFormat } from '../../../../shared/schemas/datagrid';
import { formatToCss } from './formatting';
import { createLogger } from '../../../../shared/logger';

const log = createLogger('datagrid');

// ============================================================
// Shared types
// ============================================================

export type CellRange = { minRow: number; maxRow: number; minCol: number; maxCol: number };

export type ClipboardEntry = {
  values: string[][];
  formats: (DataGridCellFormat | undefined)[][];
  mode: 'copy' | 'cut';
  range: CellRange;
};

// ============================================================
// Pure utility functions
// ============================================================

export function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Parse LibreOffice / Google Sheets HTML clipboard into a 2-D array of values.
 * Prefers data-sheets-formula (R1C1) when present, falls back to text content.
 *
 * `r1c1` says, cell by cell, which of the two it was. A formula from the
 * attribute is R1C1, where `C1` is a whole column; a cell that merely shows
 * text starting with `=` is whatever its author typed, and is read as A1.
 */
export function parseHtmlClipboardCells(html: string): { rows: string[][]; r1c1: boolean[][] } | null {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const table = doc.querySelector('table');
  if (!table) return null;
  const rows: string[][] = [];
  const r1c1: boolean[][] = [];
  for (const tr of table.querySelectorAll('tr')) {
    const cells: string[] = [];
    const flags: boolean[] = [];
    for (const td of tr.querySelectorAll('td, th')) {
      const formula = td.getAttribute('data-sheets-formula');
      cells.push(formula ?? td.textContent ?? '');
      flags.push(formula != null);
    }
    if (cells.length > 0) { rows.push(cells); r1c1.push(flags); }
  }
  return rows.length > 0 ? { rows, r1c1 } : null;
}

/** The values of `parseHtmlClipboardCells`, without which of them are R1C1. */
export function parseHtmlClipboard(html: string): string[][] | null {
  return parseHtmlClipboardCells(html)?.rows ?? null;
}

/**
 * Pasted plain text as rows of cells: a line is a row, a tab starts the next cell.
 *
 * One formula written over several lines is one cell. It differs from a column
 * of formulas in that its first line leaves a bracket or a quote open.
 */
export function parseTextClipboard(text: string): string[][] {
  text = text.replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  if (lines.length > 1 && lines[0].startsWith('=') && leavesOpen(lines[0])) return [[text.trimEnd()]];
  return lines.map(line => line.split('\t'));
}

function leavesOpen(formula: string): boolean {
  let depth = 0;
  let inString = false;
  for (const ch of formula) {
    if (ch === '"') inString = !inString; // `""` inside a string toggles twice
    else if (!inString && (ch === '(' || ch === '{')) depth++;
    else if (!inString && (ch === ')' || ch === '}')) depth--;
  }
  return inString || depth > 0;
}

/** Derive the selection range from selectedCell and selectionAnchor. */
export function getEffectiveRange(
  selectedCell: [number, number] | null,
  selectionAnchor: [number, number] | null,
): CellRange | null {
  if (!selectedCell) return null;
  if (selectionAnchor) {
    return {
      minCol: Math.min(selectedCell[0], selectionAnchor[0]),
      maxCol: Math.max(selectedCell[0], selectionAnchor[0]),
      minRow: Math.min(selectedCell[1], selectionAnchor[1]),
      maxRow: Math.max(selectedCell[1], selectionAnchor[1]),
    };
  }
  return { minRow: selectedCell[1], maxRow: selectedCell[1], minCol: selectedCell[0], maxCol: selectedCell[0] };
}

/**
 * Build clipboard payload from a sheet's cells. Returns values (R1C1 formulas), formats, TSV text, and HTML.
 *
 * `gridRowIds`/`gridColIds` index the range in the space the range is expressed in
 * (VISIBLE space, when the selection can span hidden rows/cols) and are used for
 * the cell KEY. `refRowIds`/`refColIds` (default: the grid ids) are the FULL sorted
 * ids used for R1C1 formula conversion and format-cache lookup, so A1/R1C1 labels
 * and formatCache indices stay consistent with the rest of the grid (H4).
 */
export function buildClipboardData(
  cells: Record<string, DataGridCell> | null,
  computedValues: Map<string, string | number> | null,
  range: CellRange,
  gridRowIds: string[],
  gridColIds: string[],
  sheetId: string,
  formatCache?: Map<string, DataGridCellFormat>,
  refRowIds?: string[],
  refColIds?: string[],
): { values: string[][]; formats: (DataGridCellFormat | undefined)[][]; tsv: string; html: string } | null {
  if (!cells) return null;

  const rRows = refRowIds ?? gridRowIds;
  const rCols = refColIds ?? gridColIds;
  // A copy carries no sheet names, so only a reference to this sheet survives
  // it; one that names another sheet comes out as #REF!. This sheet's lines are
  // the only ones offered, or another sheet's `r1` would be found among them.
  const ownLines = (id: string) => (id === sheetId ? { rowIds: rRows, colIds: rCols } : undefined);

  const values: string[][] = [];
  const formats: (DataGridCellFormat | undefined)[][] = [];
  const tsvRows: string[] = [];
  const htmlTrs: string[] = [];

  for (let r = range.minRow; r <= range.maxRow; r++) {
    const row: string[] = [];
    const fmtRow: (DataGridCellFormat | undefined)[] = [];
    const tsvCols: string[] = [];
    const htmlTds: string[] = [];
    for (let c = range.minCol; c <= range.maxCol; c++) {
      const rowId = gridRowIds[r];
      const colId = gridColIds[c];
      const key = `${rowId}:${colId}`;
      const raw = cells[key]?.value || '';
      // Ref indices in the FULL sorted space (for label-consistent R1C1 + format lookup).
      const refR = refRowIds ? refRowIds.indexOf(rowId) : r;
      const refC = refColIds ? refColIds.indexOf(colId) : c;
      const clipVal = raw.startsWith('=')
        ? internalToR1C1(raw, refR, refC, rRows, rCols, undefined, ownLines)
        : raw;
      row.push(clipVal);

      const cellFmt = formatCache?.get(`${refR}:${refC}`);
      fmtRow.push(cellFmt);

      tsvCols.push(clipVal);
      const display = escHtml(getDisplayValue(computedValues, raw, sheetId, rowId, colId));
      const inlineStyle = cellFmt ? formatToInlineStyle(cellFmt) : '';
      const formulaAttr = raw.startsWith('=') ? ` data-sheets-formula="${escHtml(clipVal)}"` : '';
      htmlTds.push(`<td${formulaAttr}${inlineStyle ? ` style="${escHtml(inlineStyle)}"` : ''}>${display}</td>`);
    }
    values.push(row);
    formats.push(fmtRow);
    tsvRows.push(tsvCols.join('\t'));
    htmlTrs.push(`<tr>${htmlTds.join('')}</tr>`);
  }

  const tsv = tsvRows.join('\n');
  const html = `<table><tbody>${htmlTrs.join('')}</tbody></table>`;
  return { values, formats, tsv, html };
}

function formatToInlineStyle(fmt: DataGridCellFormat): string {
  const css = formatToCss(fmt);
  if (!css) return '';
  return Object.entries(css)
    .map(([k, v]) => `${k.replace(/([A-Z])/g, '-$1').toLowerCase()}:${v}`)
    .join(';');
}

/** Write TSV + HTML to the OS clipboard, falling back to plain text. */
export function writeClipboard(tsv: string, html: string): void {
  navigator.clipboard.write([
    new ClipboardItem({
      'text/plain': new Blob([tsv], { type: 'text/plain' }),
      'text/html': new Blob([html], { type: 'text/html' }),
    }),
  ]).catch(() => {
    navigator.clipboard.writeText(tsv).catch((err: unknown) => {
      // The in-grid clipboard still works; what is lost is pasting into another
      // app — and a second in-grid paste, which re-reads the OS clipboard once
      // the internal one has been consumed. Headless Chromium refuses this
      // unless the clipboard-write permission was granted explicitly.
      log.warn('copy: OS clipboard write refused', err);
    });
  });
}
