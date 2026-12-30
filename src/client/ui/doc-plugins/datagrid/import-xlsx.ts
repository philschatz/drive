/**
 * XLSX/CSV → DataGrid importer. Loaded via dynamic import so the datagrid
 * formula helpers (and the exceljs/buffer chunks it pulls in itself) stay out
 * of the main chunk.
 */

import { createDoc, updateDoc } from '../../worker-api';
import { a1ToInternal } from './helpers';
import { parseInternal, unboundNames } from './formula-parser';
import { parseA1Range, splitSheetRef, type A1Bounds } from './data-validation';
import type { ImportProgress } from '../types';
import type { DataGridChart } from '../../../../shared/schemas/datagrid';
import type { XlsxChart } from './import-charts';
import { createLogger } from '../../../../shared/logger';

const log = createLogger('datagrid');

/** A dropdown's source may name rows past the end of its sheet (Google writes
 *  `$A$2:$A$1000` for a 377-row sheet: its grid had 1,000 rows). Those rows are
 *  created, so a list that grows stays inside the source — but only this many
 *  past the sheet's last line; beyond that the source is cut at the sheet's end. */
const MAX_SOURCE_LINES_ADDED = 5000;

/**
 * Merge cell positions into as few rectangles as runs allow: each row's
 * consecutive columns become a span, then identical spans on consecutive rows
 * stack. Positions may come in any order.
 */
export function coalesceRects(positions: { r: number; c: number }[]): A1Bounds[] {
  if (positions.length === 0) return [];
  const sorted = [...positions].sort((a, b) => a.r - b.r || a.c - b.c);
  const spans: { r: number; c0: number; c1: number }[] = [];
  let cur = { r: sorted[0].r, c0: sorted[0].c, c1: sorted[0].c };
  for (let i = 1; i < sorted.length; i++) {
    const p = sorted[i];
    if (p.r === cur.r && p.c === cur.c1 + 1) cur.c1 = p.c;
    else if (!(p.r === cur.r && p.c === cur.c1)) { spans.push(cur); cur = { r: p.r, c0: p.c, c1: p.c }; }
  }
  spans.push(cur);
  const rects: A1Bounds[] = [];
  for (const span of spans) {
    const prev = rects[rects.length - 1];
    if (prev && prev.c0 === span.c0 && prev.c1 === span.c1 && prev.r1 + 1 === span.r) prev.r1 = span.r;
    else rects.push({ r0: span.r, r1: span.r, c0: span.c0, c1: span.c1 });
  }
  return rects;
}

/**
 * An ExcelJS cell value as the text the grid stores, or null for nothing.
 * Handles the object forms ExcelJS uses — a formula's cached `result`, an error
 * (`{ error: '#N/A' }`), rich text and a hyperlink (`{ text, hyperlink }`) —
 * which `String()` would turn into "[object Object]".
 */
export function cellText(val: any): string | null {
  if (val == null || val === '') return null;
  if (val instanceof Date) {
    const mm = String(val.getMonth() + 1).padStart(2, '0');
    const dd = String(val.getDate()).padStart(2, '0');
    return `${mm}/${dd}/${val.getFullYear()}`;
  }
  if (typeof val === 'object') {
    if ('error' in val) return val.error != null ? String(val.error) : null;
    if ('result' in val) return cellText(val.result);
    if (Array.isArray(val.richText)) return val.richText.map((run: any) => run?.text ?? '').join('') || null;
    if ('text' in val) return cellText(val.text);
    if (typeof val.hyperlink === 'string') return val.hyperlink;
    return null;
  }
  const s = String(val);
  return s === '' ? null : s;
}

/** Google Sheets wraps functions unsupported by Excel as
 *  IFERROR(__xludf.DUMMYFUNCTION("REAL_FORMULA"),"fallback").
 *  Detect and unwrap to get the original formula. */
function unwrapDummyFunction(f: string): string {
  const prefix = 'IFERROR(__xludf.DUMMYFUNCTION("';
  if (!f.toUpperCase().startsWith(prefix.toUpperCase())) return f;
  let i = prefix.length;
  let inner = '';
  while (i < f.length) {
    if (f[i] === '"') {
      if (f[i + 1] === '"') { inner += '"'; i += 2; }
      else break;
    } else { inner += f[i]; i++; }
  }
  return inner || f;
}

/**
 * The functions of this grid that Excel writes to a file with a prefix, because
 * they are newer than the file format: `_xlfn.LET`, `_xlfn._xlws.FILTER`. Not
 * GAMMA, which here is a distribution to draw from.
 */
export const EXCEL_PREFIXED_FUNCTIONS: ReadonlySet<string> = new Set(`
  ACOT ACOTH ARABIC BASE BETA.DIST BETA.INV BINOM.DIST BINOM.INV BITAND BITLSHIFT BITOR BITRSHIFT BITXOR
  CEILING.MATH CEILING.PRECISE CHISQ.DIST CHISQ.DIST.RT CHISQ.INV CHISQ.INV.RT CHISQ.TEST CHOOSECOLS CHOOSEROWS
  COMBINA CONCAT CONFIDENCE.NORM CONFIDENCE.T COT COTH COVARIANCE.P COVARIANCE.S CSC CSCH DAYS DECIMAL EXPON.DIST
  F.DIST F.DIST.RT F.INV F.INV.RT F.TEST FILTER FLOOR.MATH FLOOR.PRECISE FORMULATEXT GAMMA.DIST GAMMA.INV
  GAMMALN.PRECISE GAUSS HSTACK HYPGEOM.DIST IFNA IFS IMCOSH IMCOT IMCSC IMCSCH IMSEC IMSECH IMSINH IMTAN ISFORMULA
  ISOWEEKNUM LAMBDA LET LOGNORM.DIST LOGNORM.INV MAXIFS MINIFS NEGBINOM.DIST NORM.DIST NORM.INV NORM.S.DIST
  NORM.S.INV PDURATION PERCENTILE.EXC PERCENTILE.INC PHI POISSON.DIST QUARTILE.EXC QUARTILE.INC REDUCE RRI SEC SECH
  SEQUENCE SHEET SHEETS SKEW.P SORT STDEV.P STDEV.S SWITCH T.DIST T.DIST.2T T.DIST.RT T.INV T.INV.2T T.TEST TEXTJOIN
  UNICHAR UNICODE UNIQUE VAR.P VAR.S VSTACK WEIBULL.DIST XLOOKUP XOR Z.TEST
`.trim().split(/\s+/));

/** Take Excel's file prefixes off the functions this grid has and off `LAMBDA` parameters. Text in quotes is left alone. */
function dropExcelPrefixes(formula: string): string {
  return formula.replace(/"(?:[^"]|"")*"|_xlpm\.|_xlfn\.(?:_xlws\.)?([A-Z][A-Z0-9.]*)/gi, (match, name?: string) => {
    if (match[0] === '"') return match;
    if (name === undefined) return '';
    return EXCEL_PREFIXED_FUNCTIONS.has(name.toUpperCase()) ? name : match;
  });
}

/**
 * Whether a formula from a file can work here. If not, the cell gets the value
 * the file holds for it, which is worth more than `#NAME?`: it uses a named
 * range, or a function with a prefix `dropExcelPrefixes` left on.
 */
function worksHere(stored: string): boolean {
  return unboundNames(parseInternal(stored)).length === 0
    && !/\b_xl\w+\./i.test(stored.replace(/"(?:[^"]|"")*"/g, ''));
}

/** The longest sheet id: `DATAGRID_SHEET_ID_RE` allows 31, the length Excel allows a sheet name. */
const SHEET_ID_MAX = 31;

/**
 * An id for each sheet, made from its name so that it can be read: lower case,
 * without accents, every run of anything else as one `_` — "Joint Transactions"
 * is `joint_transactions`. Ids are what `DATAGRID_SHEET_ID_RE` takes.
 *
 * Two names can come out alike ("Q1 2024", "Q1-2024"), and one with no Latin
 * letter or digit comes out empty and is called `sheet`. Those take the first
 * free of `name`, `name_2`, `name_3`, … — but only once every sheet whose own
 * name is free has taken it, so "Q1 2024 2" is `q1_2024_2` wherever it stands.
 */
export function sheetIdsFromNames(names: string[]): string[] {
  const slugs = names.map(name => name
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^0-9a-z]+/g, '_').replace(/^_|_$/g, '')
    .slice(0, SHEET_ID_MAX).replace(/_$/, ''));
  const ids: (string | undefined)[] = names.map(() => undefined);
  const used = new Set<string>();
  slugs.forEach((slug, i) => {
    if (slug && !used.has(slug)) { ids[i] = slug; used.add(slug); }
  });
  slugs.forEach((slug, i) => {
    if (ids[i] !== undefined) return;
    const base = slug || 'sheet';
    let id = base;
    for (let n = 2; used.has(id); n++) {
      const suffix = `_${n}`;
      id = base.slice(0, SHEET_ID_MAX - suffix.length).replace(/_$/, '') + suffix;
    }
    ids[i] = id;
    used.add(id);
  });
  return ids as string[];
}

/** A .csv file, by name or (with no telling extension) by its MIME type. */
function isCsv(file: File): boolean {
  return /\.csv$/i.test(file.name) || (!/\.xlsx$/i.test(file.name) && file.type === 'text/csv');
}

/**
 * Parse an .xlsx or .csv file into a new DataGrid document, streaming cells in
 * batches with progress callbacks. Returns the new docId; throws on failure.
 * The file is parsed before the document is created, so one that can't be read
 * leaves nothing behind (a failure while streaming cells still can).
 *
 * A CSV becomes one sheet named after the file, built as an ExcelJS worksheet
 * so everything below reads it the way it reads an xlsx sheet. A field starting
 * with `=` is a formula, as spreadsheet apps treat it, and goes through the same
 * A1 → id rewrite as an xlsx formula; its own text is the fallback value.
 *
 * Rows, columns and sheets get ids that say where they are — `r12`, `c3`, the
 * sheet's name (`sheetIdsFromNames`) — so a cell key reads `r12:c3`. Only an
 * import can number its lines: it is one peer writing a document nobody else
 * has yet. A line added later takes a random id (`shortId`), as two peers
 * adding "row 13" at once must not mint the same one. Everything else minted
 * here (a format range, a rule) is random too: nothing refers to those ids.
 */
export async function importXlsxFile(
  file: File,
  onProgress: (status: ImportProgress) => void,
): Promise<string> {
  const sid = () => Math.random().toString(36).slice(2, 10);
  const name = file.name.replace(/\.(xlsx|csv)$/i, '') || 'Imported';

  onProgress({ label: 'Reading file...', progress: 0 });
  await new Promise(r => setTimeout(r, 0));

  const [{ Buffer: BufferPolyfill }, ExcelJS] = await Promise.all([
    import('buffer/'),
    import('exceljs'),
  ]);
  if (typeof globalThis.Buffer === 'undefined') {
    (globalThis as any).Buffer = BufferPolyfill;
  }
  const wb = new ExcelJS.Workbook();
  // ExcelJS holds sheet names to Excel's rules (no `[`, `:`, …, at most 31
  // characters, never "History"); a file name needn't follow them, and the
  // grid's sheet names don't have to. So the CSV sheet is renamed below.
  let csvSheetName: string | null = null;
  /** The file's charts, by position; ExcelJS reads none (see import-charts.ts). */
  let xlsxCharts: XlsxChart[] = [];
  if (isCsv(file)) {
    const { parseCsv } = await import('./csv');
    const ws = wb.addWorksheet('Sheet1');
    csvSheetName = name;
    for (const fields of parseCsv(await file.text())) {
      ws.addRow(fields.map(f =>
        f === '' ? null : f.length > 1 && f[0] === '=' ? { formula: f.slice(1), result: f } : f));
    }
  } else {
    const data = await file.arrayBuffer();
    await wb.xlsx.load(data);
    // A chart that cannot be read costs the chart, never the import.
    try {
      xlsxCharts = await (await import('./import-charts')).readXlsxCharts(data);
    } catch (e) {
      log.warn('Charts: not imported', e instanceof Error ? e.name : typeof e);
    }
  }

  onProgress({ label: 'Creating document...', progress: 2 });
  const { docId } = await createDoc({ '@type': 'DataGrid', name, sheets: {} }, { type: 'DataGrid', name });

  const sheetNameToId = new Map<string, string>();
  /** Excel sheet names are case-insensitive. */
  const sheetIdByName = (n: string) => sheetNameToId.get(n) ?? [...sheetNameToId].find(([k]) => k.toLowerCase() === n.toLowerCase())?.[1];
  const sheetIdToRowColIds = new Map<string, {
    rowIds: string[]; colIds: string[];
    onMissingRow: (idx: number) => string;
    onMissingCol: (idx: number) => string;
  }>();
  const sheetDefs: {
    sheetId: string; sheetName: string; hidden: boolean;
    frozenRows: number; frozenCols: number;
    columns: Record<string, { index: number; width?: number; hidden?: boolean }>;
    rowsMap: Record<string, { index: number; hidden?: boolean }>;
    colIds: string[]; rowIds: string[];
    rows2d: any[][]; ws: any;
  }[] = [];

  const sheetIds = sheetIdsFromNames(wb.worksheets.map(ws => csvSheetName ?? ws.name));
  for (const [wsIndex, ws] of wb.worksheets.entries()) {
    const sheetName = csvSheetName ?? ws.name;
    const sheetId = sheetIds[wsIndex];
    sheetNameToId.set(sheetName, sheetId);

    // Build 2D row data from ExcelJS
    const rows2d: any[][] = [];
    // The sheet ends at its last row holding a cell (a value or just a style) or
    // hidden. ExcelJS's rowCount is the last <row> element instead, and a Google
    // export can end in a bare one at row 1,048,576 carrying only a height (which
    // isn't imported): a million empty rows, written as one change the engine
    // can't finish.
    let lastRow = 0;
    ws.eachRow({ includeEmpty: true }, (row, rowNumber) => {
      const rowData: any[] = [];
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        rowData[colNumber - 1] = cell.value;
      });
      if (rowData.length > 0 || row.hidden) lastRow = rowNumber;
      rows2d[rowNumber - 1] = rowData;
    });
    rows2d.length = lastRow;
    // Fill any gaps (eachRow skips fully empty rows)
    const rowCount = Math.max(lastRow, 1);
    for (let i = 0; i < rowCount; i++) {
      if (!rows2d[i]) rows2d[i] = [];
    }

    const colCount = Math.max(ws.columnCount || 0, rows2d.reduce((max, row) => Math.max(max, row?.length || 0), 0), 1);
    const columns: Record<string, { index: number; width?: number; hidden?: boolean }> = {};
    const colIds: string[] = [];
    for (let c = 0; c < colCount; c++) {
      const cid = `c${c + 1}`;
      colIds.push(cid);
      const col: { index: number; width?: number; hidden?: boolean } = { index: c + 1 };
      const wsCol = ws.getColumn(c + 1);
      if (wsCol?.hidden) col.hidden = true;
      // ExcelJS width is in characters; convert to pixels (~7px per character + 12px padding)
      if (wsCol?.width) col.width = Math.round(wsCol.width * 7 + 12);
      columns[cid] = col;
    }

    const rowsMap: Record<string, { index: number; hidden?: boolean }> = {};
    const rowIds: string[] = [];
    for (let r = 0; r < rowCount; r++) {
      const rid = `r${r + 1}`;
      rowIds.push(rid);
      const row: { index: number; hidden?: boolean } = { index: r + 1 };
      const wsRow = ws.getRow(r + 1);
      if (wsRow?.hidden) row.hidden = true;
      rowsMap[rid] = row;
    }

    // Frozen panes. xlsx counts every line above/left of the split; the sheet's
    // `frozenRows`/`frozenCols` count *visible* lines, so hidden ones are left out.
    const frozenView = Array.isArray(ws.views) && ws.views.find((v: any) => v.state === 'frozen') as any;
    const split = (n: unknown) => (typeof n === 'number' && n > 0 ? Math.floor(n) : 0);
    const frozenRows = frozenView
      ? rowIds.slice(0, split(frozenView.ySplit)).filter(id => !rowsMap[id].hidden).length : 0;
    const frozenCols = frozenView
      ? colIds.slice(0, split(frozenView.xSplit)).filter(id => !columns[id].hidden).length : 0;

    const sheetHidden = ws.state === 'hidden' || ws.state === 'veryHidden';
    const onMissingRow = (idx: number) => {
      while (rowIds.length <= idx) {
        const rid = `r${rowIds.length + 1}`;
        rowsMap[rid] = { index: rowIds.length + 1 };
        rowIds.push(rid);
      }
      return rowIds[idx];
    };
    const onMissingCol = (idx: number) => {
      while (colIds.length <= idx) {
        const cid = `c${colIds.length + 1}`;
        columns[cid] = { index: colIds.length + 1 };
        colIds.push(cid);
      }
      return colIds[idx];
    };
    sheetIdToRowColIds.set(sheetId, { rowIds, colIds, onMissingRow, onMissingCol });
    sheetDefs.push({ sheetId, sheetName, hidden: sheetHidden, frozenRows, frozenCols, columns, rowsMap, colIds, rowIds, rows2d, ws });
  }

  const lookupSheetId = (n: string) => sheetIdByName(n);
  const lookupSheetRowColIds = (id: string) => sheetIdToRowColIds.get(id);

  const totalRows = sheetDefs.reduce((sum, sd) => sum + sd.rows2d.length, 0);
  let processedRows = 0;
  const BATCH_SIZE = 2000;
  const sentRowCounts = new Map<string, number>();
  const sentColCounts = new Map<string, number>();

  // Helper: extract ARGB color as #RRGGBB
  const argbToHex = (color: any): string | undefined => {
    if (!color) return undefined;
    const argb = color.argb;
    if (argb && typeof argb === 'string' && argb.length >= 6) {
      const hex = argb.slice(-6);
      if (hex !== '000000') return '#' + hex;
    }
    return undefined;
  };

  // Helper: map ExcelJS border to our format
  const mapBorder = (b: any) => {
    if (!b?.style) return undefined;
    const border: Record<string, string> = { style: b.style };
    const c = argbToHex(b.color);
    if (c) border.color = c;
    return border;
  };

  // Helper: map ExcelJS conditional formatting operator to our conditionType
  const operatorMap: Record<string, string> = {
    greaterThan: 'gt', lessThan: 'lt', equal: 'eq', notEqual: 'neq',
    greaterThanOrEqual: 'gte', lessThanOrEqual: 'lte',
  };

  // Helper: parse an A1 ref string (e.g. "A1:C10") into a range using row/col ID arrays
  const parseExcelRef = (ref: string, rowIds: string[], colIds: string[]) => {
    const m = ref.match(/^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/i);
    if (!m) return null;
    const letterToIdx = (s: string) => {
      let idx = 0;
      for (let i = 0; i < s.length; i++) idx = idx * 26 + (s.toUpperCase().charCodeAt(i) - 64);
      return idx - 1;
    };
    const c1 = letterToIdx(m[1]);
    const r1 = parseInt(m[2], 10) - 1;
    const c2 = m[3] ? letterToIdx(m[3]) : c1;
    const r2 = m[4] ? parseInt(m[4], 10) - 1 : r1;
    if (r1 >= rowIds.length || r2 >= rowIds.length || c1 >= colIds.length || c2 >= colIds.length) return null;
    if (r1 < 0 || r2 < 0 || c1 < 0 || c2 < 0) return null;
    return {
      rangeRowStart: rowIds[r1], rangeRowEnd: rowIds[r2],
      rangeColStart: colIds[c1], rangeColEnd: colIds[c2],
    };
  };

  /**
   * A sheet's dropdowns. ExcelJS hands back one entry per cell, every cell of
   * one `<dataValidation>` sharing the same object, so the rules are regrouped
   * by identity and their cells merged back into ranges. Only a list read from
   * a range (`[Sheet!]A2:A9`) is a dropdown here — what Google Sheets exports
   * for "Dropdown (from a range)"; any other validation is skipped.
   */
  const importDropdowns = (ws: any, sheetId: string): Record<string, any> => {
    const model = ws.dataValidations?.model as Record<string, any> | undefined;
    if (!model) return {};
    const groups = new Map<object, { r: number; c: number }[]>();
    for (const [addr, dv] of Object.entries(model)) {
      if (!dv || typeof dv !== 'object' || dv.type !== 'list') continue;
      const at = parseA1Range(addr);
      if (!at) continue;
      let cells = groups.get(dv);
      if (!cells) { cells = []; groups.set(dv, cells); }
      for (let r = at.r0; r <= at.r1; r++) for (let c = at.c0; c <= at.c1; c++) cells.push({ r, c });
    }
    const own = sheetIdToRowColIds.get(sheetId)!;
    const rules: Record<string, any> = {};
    let index = 1;
    for (const [dv, cells] of groups) {
      const ref = splitSheetRef(String((dv as any).formulae?.[0] ?? ''));
      if (!ref) continue;
      const srcSheetId = ref.sheetName === null ? sheetId : sheetIdByName(ref.sheetName);
      const at = parseA1Range(ref.ref);
      const lines = srcSheetId ? sheetIdToRowColIds.get(srcSheetId) : undefined;
      if (!srcSheetId || !at || !lines) continue;
      const r1 = Math.min(at.r1, Math.max(lines.rowIds.length - 1, at.r0) + MAX_SOURCE_LINES_ADDED);
      const c1 = Math.min(at.c1, Math.max(lines.colIds.length - 1, at.c0) + MAX_SOURCE_LINES_ADDED);
      const source = {
        sheetId: srcSheetId,
        rangeRowStart: lines.onMissingRow(at.r0), rangeRowEnd: lines.onMissingRow(r1),
        rangeColStart: lines.onMissingCol(at.c0), rangeColEnd: lines.onMissingCol(c1),
      };
      const ranges: Record<string, any> = {};
      for (const b of coalesceRects(cells)) {
        ranges[sid()] = {
          rangeRowStart: own.onMissingRow(b.r0), rangeRowEnd: own.onMissingRow(b.r1),
          rangeColStart: own.onMissingCol(b.c0), rangeColEnd: own.onMissingCol(b.c1),
        };
      }
      rules[sid()] = { index: index++, ranges, source };
    }
    return rules;
  };

  // Parse each sheet and stream directly into the document
  for (let si = 0; si < sheetDefs.length; si++) {
    const { sheetId, sheetName, columns, rowsMap, colIds, rowIds, rows2d, ws } = sheetDefs[si];
    const processedRowsBefore = processedRows;

    const { hidden, frozenRows, frozenCols } = sheetDefs[si];
    await updateDoc(
      docId,
      (d, sid, sheet) => { (d as any).sheets[sid] = sheet; },
      sheetId, {
      '@type': 'Sheet', name: sheetName, index: si + 1,
      ...(hidden ? { hidden: true } : {}),
      ...(frozenRows > 0 ? { frozenRows } : {}),
      ...(frozenCols > 0 ? { frozenCols } : {}),
      columns, rows: rowsMap, cells: {},
    },
    );
    sentRowCounts.set(sheetId, rowIds.length);
    sentColCounts.set(sheetId, colIds.length);

    const cellFormats: { r: number; c: number; fmt: Record<string, any> }[] = [];
    let cellBatch: Record<string, { value: string }> = {};
    let batchCount = 0;
    // An array formula's other cells hold the cached result of its spill; the
    // formula recomputes them, and a stored value there would block the spill.
    // Row-major order meets each formula (its range's top-left) before them.
    const spills: A1Bounds[] = [];
    const inSpill = (r: number, c: number) =>
      spills.some(b => r >= b.r0 && r <= b.r1 && c >= b.c0 && c <= b.c1 && !(r === b.r0 && c === b.c0));

    for (let r = 0; r < rows2d.length; r++) {
      const row = rows2d[r];
      if (!row) continue;
      for (let c = 0; c < row.length; c++) {
        const cell = ws.getCell(r + 1, c + 1);

        // Extract formatting
        if (cell.style) {
          const s = cell.style;
          const fmt: Record<string, any> = {};
          if (s.font?.bold) fmt.bold = true;
          if (s.font?.italic) fmt.italic = true;
          if (s.font?.underline) fmt.underline = true;
          if (s.font?.strike) fmt.strikethrough = true;
          if (s.font?.name) fmt.fontFamily = s.font.name;
          if (s.font?.size) fmt.fontSize = s.font.size;
          const textColor = argbToHex(s.font?.color);
          if (textColor) fmt.textColor = textColor;
          if (s.fill && (s.fill as any).type === 'pattern') {
            const bgColor = argbToHex((s.fill as any).fgColor);
            if (bgColor) fmt.bgColor = bgColor;
          }
          if (s.alignment?.horizontal && s.alignment.horizontal !== 'general') fmt.hAlign = s.alignment.horizontal;
          if (s.alignment?.vertical) fmt.vAlign = s.alignment.vertical;
          if (s.alignment?.wrapText) fmt.wrapText = true;
          if (s.numFmt) fmt.numFmt = s.numFmt;
          if (s.border?.top) { const b = mapBorder(s.border.top); if (b) fmt.borderTop = b; }
          if (s.border?.bottom) { const b = mapBorder(s.border.bottom); if (b) fmt.borderBottom = b; }
          if (s.border?.left) { const b = mapBorder(s.border.left); if (b) fmt.borderLeft = b; }
          if (s.border?.right) { const b = mapBorder(s.border.right); if (b) fmt.borderRight = b; }
          if (Object.keys(fmt).length > 0) cellFormats.push({ r, c, fmt });
        }

        // Extract cell value
        const formula = cell.formula || cell.sharedFormula;
        const val = row[c];
        if (formula) {
          if (val && typeof val === 'object' && val.shareType === 'array' && typeof val.ref === 'string') {
            const b = parseA1Range(val.ref);
            if (b) spills.push(b);
          }
          const unwrapped = dropExcelPrefixes(unwrapDummyFunction(formula));
          if (/^"[^"]*"$/.test(unwrapped)) continue;
          let stored: string;
          try {
            const sheetLookup = sheetIdToRowColIds.get(sheetId)!;
            stored = a1ToInternal('=' + unwrapped, r, c, rowIds, colIds, lookupSheetId, lookupSheetRowColIds, sheetLookup.onMissingRow, sheetLookup.onMissingCol);
            if (!worksHere(stored)) stored = cellText(val) ?? '';
          } catch {
            stored = cellText(val) ?? '';
          }
          if (stored) cellBatch[`${rowIds[r]}:${colIds[c]}`] = { value: stored };
        } else {
          if (inSpill(r, c)) continue;
          const stored = cellText(val);
          if (!stored) continue;
          cellBatch[`${rowIds[r]}:${colIds[c]}`] = { value: stored };
        }
        batchCount++;

        // Flush batch when full
        if (batchCount >= BATCH_SIZE) {
          const truncName = sheetName.slice(0, 20);
          const rowLabel = rows2d.length < 2000
            ? `row ${r + 1} / ${rows2d.length}`
            : `${Math.round(r / 1000)}k / ${Math.round(rows2d.length / 1000)}k rows`;
          processedRows = processedRowsBefore + r;
          onProgress({
            label: `Importing "${truncName}" — ${rowLabel}`,
            progress: totalRows > 0 ? Math.round(5 + (processedRows / totalRows) * 90) : 50,
          });
          await updateDoc(
            docId,
            (d, sid, cells) => {
              for (const [k, v] of Object.entries(cells)) (d as any).sheets[sid].cells[k] = v;
            },
            sheetId, cellBatch,
          );
          cellBatch = {};
          batchCount = 0;
          await new Promise(r => setTimeout(r, 0));
        }
      }
    }
    processedRows = processedRowsBefore + rows2d.length;

    // Flush remaining cells
    if (batchCount > 0) {
      await updateDoc(
        docId,
        (d, sid, cells) => {
          for (const [k, v] of Object.entries(cells)) (d as any).sheets[sid].cells[k] = v;
        },
        sheetId, cellBatch,
      );
    }

    // Coalesce per-cell formats into FormatRange entries
    if (cellFormats.length > 0) {
      const formats: Record<string, any> = {};
      const byKey = new Map<string, { r: number; c: number }[]>();
      for (const { r, c, fmt } of cellFormats) {
        const key = JSON.stringify(fmt);
        let list = byKey.get(key);
        if (!list) { list = []; byKey.set(key, list); }
        list.push({ r, c });
      }
      let fmtIndex = 1;
      for (const [key, positions] of byKey) {
        const fmt = JSON.parse(key);
        for (const rect of coalesceRects(positions)) {
          formats[sid()] = {
            index: fmtIndex++,
            rangeRowStart: rowIds[rect.r0],
            rangeRowEnd: rowIds[rect.r1],
            rangeColStart: colIds[rect.c0],
            rangeColEnd: colIds[rect.c1],
            format: fmt,
          };
        }
      }
      // In batches, as the cells are. One sheet of a real export came to 39,000
      // ranges: a 6 MB change, which the engine took the whole 30 s it has to
      // answer one, so the import failed or not by a second.
      const formatIds = Object.keys(formats);
      for (let i = 0; i < formatIds.length; i += BATCH_SIZE) {
        const batch: Record<string, any> = {};
        for (const id of formatIds.slice(i, i + BATCH_SIZE)) batch[id] = formats[id];
        await updateDoc(
          docId,
          (d, sid, fmts) => {
            const sheet = (d as any).sheets[sid];
            if (!sheet.formats) sheet.formats = {};
            for (const [k, v] of Object.entries(fmts)) sheet.formats[k] = v;
          },
          sheetId, batch,
        );
        await new Promise(r => setTimeout(r, 0));
      }
    }

    // Import conditional formatting rules
    const condFormattings = (ws as any).conditionalFormattings;
    if (condFormattings && Array.isArray(condFormattings) && condFormattings.length > 0) {
      const condRules: Record<string, any> = {};
      let cfIndex = 1;

      for (const cf of condFormattings) {
        const ref = cf.ref || '';
        for (const xlRule of (cf.rules || [])) {
          // Map ExcelJS rule type/operator to our conditionType
          let conditionType: string | null = null;
          let conditionValue: string | undefined;

          if (xlRule.type === 'cellIs' && xlRule.operator && operatorMap[xlRule.operator]) {
            conditionType = operatorMap[xlRule.operator];
            conditionValue = xlRule.formulae?.[0]?.toString();
          } else if (xlRule.type === 'containsText') {
            conditionType = 'textContains';
            conditionValue = xlRule.text;
          } else if (xlRule.type === 'beginsWith') {
            conditionType = 'textStartsWith';
            conditionValue = xlRule.text;
          } else if (xlRule.type === 'endsWith') {
            conditionType = 'textEndsWith';
            conditionValue = xlRule.text;
          } else if (xlRule.type === 'expression') {
            conditionType = 'customFormula';
            const rawFormula = xlRule.formulae?.[0]?.toString();
            if (rawFormula) {
              try {
                const sheetLookup = sheetIdToRowColIds.get(sheetId)!;
                conditionValue = a1ToInternal('=' + dropExcelPrefixes(rawFormula), 0, 0, rowIds, colIds, lookupSheetId, lookupSheetRowColIds, sheetLookup.onMissingRow, sheetLookup.onMissingCol);
              } catch {
                conditionValue = rawFormula;
              }
            }
          }

          if (!conditionType) continue;

          // Parse ref into ranges (space-separated in Excel, e.g. "A1:C10 E1:E20")
          const ranges: Record<string, any> = {};
          const refs = ref.split(/[\s,]+/);
          for (const r of refs) {
            const parsed = parseExcelRef(r.trim(), rowIds, colIds);
            if (parsed) ranges[sid()] = parsed;
          }
          if (Object.keys(ranges).length === 0) continue;

          // Extract style from rule
          const format: Record<string, any> = {};
          const style = xlRule.style;
          if (style?.font?.bold) format.bold = true;
          if (style?.font?.italic) format.italic = true;
          if (style?.font?.underline) format.underline = true;
          if (style?.font?.strike) format.strikethrough = true;
          if (style?.font?.name) format.fontFamily = style.font.name;
          if (style?.font?.size) format.fontSize = style.font.size;
          const textColor = argbToHex(style?.font?.color);
          if (textColor) format.textColor = textColor;
          // DXF fills use bgColor (not fgColor) for the cell background
          if (style?.fill) {
            const bgColor = argbToHex((style.fill as any).fgColor) || argbToHex((style.fill as any).bgColor);
            if (bgColor) format.bgColor = bgColor;
          }
          if (style?.numFmt) format.numFmt = style.numFmt;
          if (style?.alignment?.horizontal && style.alignment.horizontal !== 'general') format.hAlign = style.alignment.horizontal;
          if (style?.alignment?.vertical) format.vAlign = style.alignment.vertical;
          if (style?.alignment?.wrapText) format.wrapText = true;
          if (style?.border?.top) { const b = mapBorder(style.border.top); if (b) format.borderTop = b; }
          if (style?.border?.bottom) { const b = mapBorder(style.border.bottom); if (b) format.borderBottom = b; }
          if (style?.border?.left) { const b = mapBorder(style.border.left); if (b) format.borderLeft = b; }
          if (style?.border?.right) { const b = mapBorder(style.border.right); if (b) format.borderRight = b; }

          condRules[sid()] = {
            index: cfIndex++,
            ranges,
            conditionType,
            ...(conditionValue !== undefined ? { conditionValue } : {}),
            format,
          };
        }
      }

      if (Object.keys(condRules).length > 0) {
        await updateDoc(
          docId,
          (d, sid, rules) => { (d as any).sheets[sid].conditionalFormats = rules; },
          sheetId, condRules,
        );
      }
    }

    const dropdowns = importDropdowns(ws, sheetId);
    if (Object.keys(dropdowns).length > 0) {
      await updateDoc(
        docId,
        (d, sid, rules) => { (d as any).sheets[sid].dataValidations = rules; },
        sheetId, dropdowns,
      );
    }
  }

  // Charts: positions → ids. Before the final pass, which sends the lines this
  // creates (a chart anchored past its sheet's last cell, as most are).
  const chartsBySheet = new Map<string, Record<string, DataGridChart>>();
  for (const c of xlsxCharts) {
    const ownId = sheetIdByName(c.sheetName);
    const srcId = c.sourceSheet === null ? ownId : sheetIdByName(c.sourceSheet);
    const own = ownId ? sheetIdToRowColIds.get(ownId) : undefined;
    const src = srcId ? sheetIdToRowColIds.get(srcId) : undefined;
    if (!ownId || !srcId || !own || !src) continue;
    const byRows = c.seriesIn === 'rows';
    // As for a dropdown's source, lines past the end of a sheet are created —
    // but a reference thousands of lines past it is not one to honour.
    const seriesMax = Math.max(c.labelLine ?? 0, ...c.series.map(s => s.line));
    const valueMax = Math.max(c.nameLine ?? 0, c.valueEnd);
    const fits = (lines: { rowIds: string[]; colIds: string[] }, row: number, col: number) =>
      row < lines.rowIds.length + MAX_SOURCE_LINES_ADDED && col < lines.colIds.length + MAX_SOURCE_LINES_ADDED;
    if (!fits(own, c.anchorRow, c.anchorCol)
      || !fits(src, byRows ? seriesMax : valueMax, byRows ? valueMax : seriesMax)) continue;
    const seriesId = byRows ? src.onMissingRow : src.onMissingCol;
    const valueId = byRows ? src.onMissingCol : src.onMissingRow;
    const chart: DataGridChart = {
      type: 'stackedBar',
      ...(c.title ? { title: c.title } : {}),
      anchorRow: own.onMissingRow(c.anchorRow),
      anchorCol: own.onMissingCol(c.anchorCol),
      source: {
        sheetId: srcId,
        seriesIn: c.seriesIn,
        ...(c.labelLine !== undefined ? { labelLine: seriesId(c.labelLine) } : {}),
        ...(c.nameLine !== undefined ? { nameLine: valueId(c.nameLine) } : {}),
        valueStart: valueId(c.valueStart),
        valueEnd: valueId(c.valueEnd),
      },
      series: Object.fromEntries(c.series.map((s, i) =>
        [seriesId(s.line), s.color ? { index: i + 1, color: s.color } : { index: i + 1 }])),
    };
    let charts = chartsBySheet.get(ownId);
    if (!charts) { charts = {}; chartsBySheet.set(ownId, charts); }
    charts[sid()] = chart;
  }

  // Final pass: sync rows/columns auto-created by cross-sheet formula refs
  for (const sd of sheetDefs) {
    const sentRows = sentRowCounts.get(sd.sheetId) ?? 0;
    const sentCols = sentColCounts.get(sd.sheetId) ?? 0;
    if (sd.rowIds.length > sentRows || sd.colIds.length > sentCols) {
      const newRows: Record<string, { index: number }> = {};
      const newCols: Record<string, { index: number }> = {};
      for (let i = sentRows; i < sd.rowIds.length; i++) newRows[sd.rowIds[i]] = sd.rowsMap[sd.rowIds[i]];
      for (let i = sentCols; i < sd.colIds.length; i++) newCols[sd.colIds[i]] = sd.columns[sd.colIds[i]];
      await updateDoc(
        docId,
        (d, sid, nr, nc) => {
          for (const [k, v] of Object.entries(nr)) (d as any).sheets[sid].rows[k] = v;
          for (const [k, v] of Object.entries(nc)) (d as any).sheets[sid].columns[k] = v;
        },
        sd.sheetId, newRows, newCols,
      );
    }
  }

  for (const [sheetId, charts] of chartsBySheet) {
    await updateDoc(
      docId,
      (d, sid, charts) => { (d as any).sheets[sid].charts = charts; },
      sheetId, charts,
    );
  }

  return docId;
}
