/**
 * Dropdowns (`sheet.dataValidations`): A1 text ↔ id ranges, which rule covers a
 * cell, and what counts as one of its choices. Pure — shared by the xlsx
 * importer, the grid, the rule editor and the HyperFormula worker.
 *
 * Only what Google Sheets' xlsx export of "Dropdown (from a range)" carries is
 * supported: the choices are the values of a rectangular range, possibly on
 * another sheet, and anything else typed into the cell is refused.
 */

import type { ConditionalFormatRange, DataValidationRule } from '../../../../shared/schemas/datagrid';
import { colIndexToLetter, letterToColIndex, shortId } from './helpers';

export type CellRange = ConditionalFormatRange;
export type DropdownSource = DataValidationRule['source'];

/** Most choices one dropdown offers. A source is a range of cells, and a hostile
 *  or careless one (a whole column of a big sheet) must not build a list nobody
 *  can scroll: a source with more distinct values gets no list at all, and so
 *  refuses nothing (a partial list would refuse real choices). */
export const MAX_CHOICES = 1000;

/** 0-based, inclusive bounds of one A1 range. */
export interface A1Bounds { r0: number; r1: number; c0: number; c1: number }

const A1_RANGE_RE = /^\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?$/i;

/**
 * `A1`, `A1:B9` or `$A$1:$B$9` → bounds, start before end (a reversed `B9:A1`
 * is turned round). `$` is accepted and ignored: a dropdown's range never moves
 * relative to anything.
 */
export function parseA1Range(text: string): A1Bounds | null {
  const m = text.trim().match(A1_RANGE_RE);
  if (!m) return null;
  const c0 = letterToColIndex(m[1].toUpperCase());
  const r0 = parseInt(m[2], 10) - 1;
  const c1 = m[3] ? letterToColIndex(m[3].toUpperCase()) : c0;
  const r1 = m[4] ? parseInt(m[4], 10) - 1 : r0;
  if (r0 < 0 || r1 < 0 || c0 < 0 || c1 < 0) return null;
  return { r0: Math.min(r0, r1), r1: Math.max(r0, r1), c0: Math.min(c0, c1), c1: Math.max(c0, c1) };
}

/** Bounds → an id range, or null when it reaches past the lines that exist. */
export function boundsToRange(b: A1Bounds, rowIds: string[], colIds: string[]): CellRange | null {
  if (b.r1 >= rowIds.length || b.c1 >= colIds.length) return null;
  return {
    rangeRowStart: rowIds[b.r0], rangeRowEnd: rowIds[b.r1],
    rangeColStart: colIds[b.c0], rangeColEnd: colIds[b.c1],
  };
}

/** `"C3:C9, E2"` on this sheet → id ranges keyed by fresh ids; null if any part is invalid. */
export function parseA1Ranges(
  text: string, rowIds: string[], colIds: string[], mintId: () => string = shortId,
): Record<string, CellRange> | null {
  const parts = text.split(',').map(s => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const ranges: Record<string, CellRange> = {};
  for (const part of parts) {
    const b = parseA1Range(part);
    const range = b && boundsToRange(b, rowIds, colIds);
    if (!range) return null;
    ranges[mintId()] = range;
  }
  return ranges;
}

/** One id range → `C3:C9` (`C3` for a single cell); `?` when an id is gone. */
export function formatA1Range(range: CellRange, rowIds: string[], colIds: string[]): string {
  const r0 = rowIds.indexOf(range.rangeRowStart);
  const r1 = rowIds.indexOf(range.rangeRowEnd);
  const c0 = colIds.indexOf(range.rangeColStart);
  const c1 = colIds.indexOf(range.rangeColEnd);
  if (r0 === -1 || r1 === -1 || c0 === -1 || c1 === -1) return '?';
  const start = `${colIndexToLetter(c0)}${r0 + 1}`;
  const end = `${colIndexToLetter(c1)}${r1 + 1}`;
  return start === end ? start : `${start}:${end}`;
}

export function formatA1Ranges(ranges: Record<string, CellRange>, rowIds: string[], colIds: string[]): string {
  return Object.values(ranges).map(r => formatA1Range(r, rowIds, colIds)).join(', ');
}

/**
 * Split an optional sheet prefix off a reference: `Helper!A2:A9`,
 * `'My Sheet'!A2` (a quote inside a quoted name is doubled, `'It''s'`).
 * `sheetName` is null when there is no prefix.
 */
export function splitSheetRef(text: string): { sheetName: string | null; ref: string } | null {
  const t = text.trim();
  if (t.startsWith("'")) {
    let i = 1;
    let name = '';
    while (i < t.length) {
      if (t[i] === "'") {
        if (t[i + 1] === "'") { name += "'"; i += 2; continue; }
        break;
      }
      name += t[i++];
    }
    if (t[i] !== "'" || t[i + 1] !== '!' || !name) return null;
    return { sheetName: name, ref: t.slice(i + 2) };
  }
  const bang = t.lastIndexOf('!');
  if (bang === -1) return { sheetName: null, ref: t };
  const name = t.slice(0, bang);
  return name ? { sheetName: name, ref: t.slice(bang + 1) } : null;
}

/** A sheet name as a reference prefix, quoted when it is not a plain identifier. */
export function quoteSheetName(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`;
}

export type SheetIdLookup = (name: string) => string | undefined;
export type SheetLinesLookup = (sheetId: string) => { rowIds: string[]; colIds: string[] } | undefined;

/**
 * `Helper!$A$2:$A$1000` → a source on that sheet; no prefix = `currentSheetId`.
 * Null for an unknown sheet, a malformed range, or one past the sheet's lines.
 */
export function parseSourceRef(
  text: string, currentSheetId: string, lookupSheetId: SheetIdLookup, lookupLines: SheetLinesLookup,
): DropdownSource | null {
  const split = splitSheetRef(text);
  if (!split) return null;
  const sheetId = split.sheetName === null ? currentSheetId : lookupSheetId(split.sheetName);
  if (!sheetId) return null;
  const lines = lookupLines(sheetId);
  const b = parseA1Range(split.ref);
  const range = lines && b && boundsToRange(b, lines.rowIds, lines.colIds);
  return range ? { sheetId, ...range } : null;
}

/** A source as the editor shows it: always with its sheet's name. */
export function formatSourceRef(
  source: DropdownSource, sheetName: (id: string) => string | undefined, lookupLines: SheetLinesLookup,
): string {
  const name = sheetName(source.sheetId);
  const lines = lookupLines(source.sheetId);
  if (!name || !lines) return '?';
  return `${quoteSheetName(name)}!${formatA1Range(source, lines.rowIds, lines.colIds)}`;
}

/**
 * The rule covering a cell, by the row/column's position in the sheet's full
 * ordering (`rowIndex` / `colIndex`: id → position). Where rules overlap the
 * higher `index` wins, as for conditional formats. A range with an id that is
 * gone covers nothing.
 */
export function ruleForCell(
  rules: Record<string, DataValidationRule> | undefined,
  rowIdx: number, colIdx: number,
  rowIndex: Map<string, number>, colIndex: Map<string, number>,
): [string, DataValidationRule] | null {
  if (!rules) return null;
  let best: [string, DataValidationRule] | null = null;
  for (const entry of Object.entries(rules)) {
    const rule = entry[1];
    if (best && best[1].index >= rule.index) continue;
    for (const range of Object.values(rule.ranges ?? {})) {
      const r0 = rowIndex.get(range.rangeRowStart);
      const r1 = rowIndex.get(range.rangeRowEnd);
      const c0 = colIndex.get(range.rangeColStart);
      const c1 = colIndex.get(range.rangeColEnd);
      if (r0 === undefined || r1 === undefined || c0 === undefined || c1 === undefined) continue;
      if (rowIdx >= r0 && rowIdx <= r1 && colIdx >= c0 && colIdx <= c1) { best = entry; break; }
    }
  }
  return best;
}

/**
 * The choices offered by a source's values, in reading order: blanks left
 * out, each value once, numbers as text, at most `cap`. A value is a cell's
 * display value (string or number); anything else — an error object, a
 * boolean — is not a choice. (An error must reach here as its object, not as
 * its `#NAME?` text: a real choice may start with `#`.)
 */
export function listChoices(values: Iterable<unknown>, cap = MAX_CHOICES): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    let s: string;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) continue;
      s = String(v);
    } else if (typeof v === 'string') {
      if (v.trim() === '') continue;
      s = v;
    } else continue;
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= cap) break;
  }
  return out;
}

/**
 * The choice a typed value stands for, in the list's own spelling: exact, then
 * ignoring case and surrounding space, then as the same number (`1.50` → `1.5`).
 * Null when it is none of them.
 */
export function matchChoice(value: string, choices: readonly string[]): string | null {
  if (choices.includes(value)) return value;
  const v = value.trim();
  if (v === '') return null;
  const lower = v.toLocaleLowerCase();
  for (const c of choices) if (c.trim().toLocaleLowerCase() === lower) return c;
  const n = Number(v);
  if (Number.isFinite(n)) {
    for (const c of choices) {
      if (c.trim() !== '' && Number(c) === n) return c;
    }
  }
  return null;
}

// ── Changes ────────────────────────────────────────────────────────────────
// Self-contained (no closures, no imports): `updateDoc` ships them to the
// worker as source text. `data-validation.test.ts` rebuilds each from source.

/** Create a dropdown, above every existing one (the newest wins an overlap). */
export function createDropdownChange(
  d: any, sheetId: string, ruleId: string, ranges: Record<string, CellRange>, source: DropdownSource,
): void {
  const sheet = d.sheets[sheetId];
  if (!sheet) return;
  if (!sheet.dataValidations) sheet.dataValidations = {};
  let index = 0;
  for (const rule of Object.values(sheet.dataValidations) as any[]) {
    if (rule.index >= index) index = rule.index + 1;
  }
  sheet.dataValidations[ruleId] = { index, ranges, source };
}

/** Replace a dropdown's cells or its source, whole. */
export function setDropdownFieldChange(
  d: any, sheetId: string, ruleId: string, field: 'ranges' | 'source', value: unknown,
): void {
  const rule = d.sheets[sheetId]?.dataValidations?.[ruleId];
  if (rule) rule[field] = value;
}

/** Delete a dropdown; the values its cells hold stay. */
export function deleteDropdownChange(d: any, sheetId: string, ruleId: string): void {
  const sheet = d.sheets[sheetId];
  if (!sheet?.dataValidations?.[ruleId]) return;
  delete sheet.dataValidations[ruleId];
  if (Object.keys(sheet.dataValidations).length === 0) delete sheet.dataValidations;
}
