import {
  type ValidationError, type DocSchemaPlugin,
  str, num, bool, obj, record,
  HEX_COLOR_RE,
} from './core';

/**
 * Sheet / column / row ids made in the app are minted by `shortId()`
 * (`Math.random().toString(36).slice(2, 10)`), i.e. up to 8 base-36 chars. The
 * lenient bound tolerates the odd short draw. Cell keys (`rowId:colId`) are
 * validated more thoroughly — including that both halves exist — in checkDeps.
 *
 * The xlsx/csv importer mints ids that can be read instead: rows `r1`, `r2`, …
 * and columns `c1`, `c2`, … by position, so `r12:c3` is C12. Every imported
 * sheet has an `r1`: a line id is unique within its sheet, never across the
 * document, and a reference's ids mean nothing without the sheet it names.
 */
export const DATAGRID_ID_RE = /^[0-9a-z]{1,12}$/;

/**
 * A sheet's id. Whatever `DATAGRID_ID_RE` takes, and what the importer makes of
 * a sheet's name (`sheetIdsFromNames`): up to 31 characters, the length Excel
 * allows a name, with single `_` between words — `joint_transactions`. No `_`
 * first, last or doubled, which also keeps `__proto__` from being a key.
 */
export const DATAGRID_SHEET_ID_RE = /^(?=.{1,31}$)[0-9a-z]+(?:_[0-9a-z]+)*$/;

export interface DataGridColumn {
  index: number;
  name: string;
  width?: number;
  hidden?: boolean;
}

export interface DataGridRow {
  index: number;
  height?: number;
  hidden?: boolean;
}

export interface DataGridBorder {
  style?: string;
  color?: string;
}

export interface DataGridCellFormat {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  fontFamily?: string;
  fontSize?: number;
  textColor?: string;
  bgColor?: string;
  hAlign?: string;
  vAlign?: string;
  wrapText?: boolean;
  numFmt?: string;
  borderTop?: DataGridBorder;
  borderBottom?: DataGridBorder;
  borderLeft?: DataGridBorder;
  borderRight?: DataGridBorder;
}

export interface DataGridCell {
  value: string;
}

export interface FormatRange {
  index: number;
  rangeRowStart: string;
  rangeRowEnd: string;
  rangeColStart: string;
  rangeColEnd: string;
  format: DataGridCellFormat;
}

export interface ConditionalFormatRange {
  rangeRowStart: string;
  rangeRowEnd: string;
  rangeColStart: string;
  rangeColEnd: string;
}

export interface ConditionalFormatRule {
  index: number;
  ranges: Record<string, ConditionalFormatRange>;
  conditionType: string;
  conditionValue?: string;
  format: DataGridCellFormat;
}

/**
 * A dropdown: the cells in `ranges` offer the values of the cells in `source`
 * (computed values, a spilled array included) as their choices, and a typed
 * value that is not one of them is refused. This is the one kind of data
 * validation drive supports — a list read from a range, as Google Sheets
 * exports "Dropdown (from a range)". Both ranges are stored as row/column ids,
 * like every other range in the document, so inserting or moving lines keeps
 * them on the same cells.
 */
export interface DataValidationRule {
  /** Higher wins where two rules cover the same cell (as conditional formats). */
  index: number;
  ranges: Record<string, ConditionalFormatRange>;
  /** The cells whose values are the choices; may be on another sheet. */
  source: ConditionalFormatRange & { sheetId: string };
}

/** One series of a chart: a row (or column) of its source, keyed by that line's id. */
export interface DataGridChartSeries {
  /** Stacking and legend order, lowest first. */
  index: number;
  color?: string;
}

/**
 * The cells a chart reads, on any sheet. With `seriesIn: 'rows'` each series is
 * a row: `labelLine` is the row holding the bars' labels, `nameLine` the column
 * holding the series' names, and `valueStart`…`valueEnd` the columns holding
 * the values (one bar per column). With `'columns'` the two axes swap:
 * `labelLine` is a column, `nameLine` a row, and the values span rows.
 */
export interface DataGridChartSource {
  sheetId: string;
  seriesIn: 'rows' | 'columns';
  labelLine?: string;
  nameLine?: string;
  valueStart: string;
  valueEnd: string;
}

/**
 * A chart, shown in a panel that opens from the cell it is anchored on
 * (`anchorRow` / `anchorCol`, on the chart's own sheet). The one kind is a
 * stacked horizontal bar: what Google Sheets exports to xlsx as a stacked
 * `barChart`. Everything is a row/column id, so inserting or moving lines
 * keeps a chart on the same cells, and the series keep their order and gaps.
 */
export interface DataGridChart {
  type: 'stackedBar';
  title?: string;
  anchorRow: string;
  anchorCol: string;
  source: DataGridChartSource;
  /** Keyed by the id of the row (or column) each series reads. */
  series: Record<string, DataGridChartSeries>;
}

export interface DataGridSheet {
  '@type': 'Sheet';
  name: string;
  index: number;
  hidden?: boolean;
  /** Number of leading visible rows pinned to the top (0/absent = none). */
  frozenRows?: number;
  /** Number of leading visible columns pinned to the left (0/absent = none). */
  frozenCols?: number;
  columns: Record<string, DataGridColumn>;
  rows: Record<string, DataGridRow>;
  cells: Record<string, DataGridCell>;
  formats?: Record<string, FormatRange>;
  conditionalFormats?: Record<string, ConditionalFormatRule>;
  dataValidations?: Record<string, DataValidationRule>;
  charts?: Record<string, DataGridChart>;
}

export interface DataGridDocument {
  '@type': 'DataGrid';
  name: string;
  description?: string;
  sheets: Record<string, DataGridSheet>;
}

const dataGridColumnSchema = obj({
  index: num({ min: 0 }),
  name: str({ optional: true }),
  width: num({ min: 0, optional: true }),
  hidden: bool({ optional: true }),
});

const dataGridRowSchema = obj({
  index: num({ min: 0 }),
  height: num({ min: 0, optional: true }),
  hidden: bool({ optional: true }),
});

const dataGridBorderSchema = obj({
  style: str({ enum: ['thin', 'medium', 'thick', 'dashed', 'dotted', 'double'], optional: true }),
  color: str({ pattern: HEX_COLOR_RE, optional: true }),
}, { optional: true });

const dataGridCellFormatSchema = obj({
  bold: bool({ optional: true }),
  italic: bool({ optional: true }),
  underline: bool({ optional: true }),
  strikethrough: bool({ optional: true }),
  fontFamily: str({ optional: true }),
  fontSize: num({ min: 1, max: 400, optional: true }),
  // Colors are written exclusively by <input type="color"> / the preset swatches,
  // which always emit `#rrggbb`; HEX_COLOR_RE also tolerates `#rgb`/`#rrggbbaa`.
  textColor: str({ pattern: HEX_COLOR_RE, optional: true }),
  bgColor: str({ pattern: HEX_COLOR_RE, optional: true }),
  hAlign: str({ enum: ['left', 'center', 'right', 'justify'], optional: true }),
  vAlign: str({ enum: ['top', 'middle', 'bottom'], optional: true }),
  wrapText: bool({ optional: true }),
  numFmt: str({ optional: true }),
  borderTop: dataGridBorderSchema,
  borderBottom: dataGridBorderSchema,
  borderLeft: dataGridBorderSchema,
  borderRight: dataGridBorderSchema,
}, { optional: true });

const dataGridCellSchema = obj({
  value: str(),
});

const formatRangeSchema = obj({
  index: num({ min: 0 }),
  rangeRowStart: str(),
  rangeRowEnd: str(),
  rangeColStart: str(),
  rangeColEnd: str(),
  format: dataGridCellFormatSchema,
});

const conditionalFormatRangeSchema = obj({
  rangeRowStart: str(),
  rangeRowEnd: str(),
  rangeColStart: str(),
  rangeColEnd: str(),
});

const conditionalFormatRuleSchema = obj({
  index: num({ min: 0 }),
  ranges: record(conditionalFormatRangeSchema),
  conditionType: str({ enum: ['gt', 'lt', 'eq', 'neq', 'gte', 'lte',
    'textContains', 'textStartsWith', 'textEndsWith',
    'isEmpty', 'isNotEmpty', 'customFormula'] }),
  conditionValue: str({ optional: true }),
  format: dataGridCellFormatSchema,
});

const dataValidationRuleSchema = obj({
  index: num({ min: 0 }),
  ranges: record(conditionalFormatRangeSchema),
  source: obj({
    sheetId: str({ pattern: DATAGRID_SHEET_ID_RE }),
    rangeRowStart: str(),
    rangeRowEnd: str(),
    rangeColStart: str(),
    rangeColEnd: str(),
  }),
});

const chartSchema = obj({
  type: str({ enum: ['stackedBar'] }),
  title: str({ optional: true }),
  anchorRow: str({ pattern: DATAGRID_ID_RE }),
  anchorCol: str({ pattern: DATAGRID_ID_RE }),
  source: obj({
    sheetId: str({ pattern: DATAGRID_SHEET_ID_RE }),
    seriesIn: str({ enum: ['rows', 'columns'] }),
    labelLine: str({ optional: true }),
    nameLine: str({ optional: true }),
    valueStart: str(),
    valueEnd: str(),
  }),
  series: record(obj({
    index: num(),
    color: str({ pattern: HEX_COLOR_RE, optional: true }),
  }), { keyPattern: DATAGRID_ID_RE }),
});

const dataGridSheetSchema = obj({
  '@type': str({ enum: ['Sheet'] }),
  name: str(),
  index: num(),
  hidden: bool({ optional: true }),
  frozenRows: num({ min: 0, optional: true }),
  frozenCols: num({ min: 0, optional: true }),
  columns: record(dataGridColumnSchema, { keyPattern: DATAGRID_ID_RE }),
  rows: record(dataGridRowSchema, { keyPattern: DATAGRID_ID_RE }),
  cells: record(dataGridCellSchema),
  formats: record(formatRangeSchema, { optional: true }),
  conditionalFormats: record(conditionalFormatRuleSchema, { optional: true }),
  dataValidations: record(dataValidationRuleSchema, { optional: true }),
  charts: record(chartSchema, { optional: true, keyPattern: DATAGRID_ID_RE }),
});

export const dataGridDocumentSchema = obj({
  '@type': str({ enum: ['DataGrid'] }),
  name: str(),
  description: str({ optional: true }),
  sheets: record(dataGridSheetSchema, { keyPattern: DATAGRID_SHEET_ID_RE }),
});

/** The ids of a sheet's rows and columns, as sets. */
interface LineIds { rowIds: ReadonlySet<string>; colIds: ReadonlySet<string> }

/**
 * Each sheet's line ids, collected the first time something asks. A formula
 * may point at any sheet, and a large one has tens of thousands of rows:
 * collecting them per reference made validating an imported workbook take
 * minutes (133 s for one with 117,000 cells in a sheet), in the worker that
 * also has to serve the sheet being opened.
 */
function lineIdsBySheet(allSheets: Record<string, any>): (sheetId: string) => LineIds | undefined {
  const known = new Map<string, LineIds | undefined>();
  return (sheetId) => {
    if (known.has(sheetId)) return known.get(sheetId);
    const sheet = allSheets[sheetId];
    const ids = sheet?.rows && sheet?.columns
      ? { rowIds: new Set(Object.keys(sheet.rows)), colIds: new Set(Object.keys(sheet.columns)) }
      : undefined;
    known.set(sheetId, ids);
    return ids;
  };
}

function checkSheetDependencies(
  sheet: any,
  sheetId: string,
  allSheets: Record<string, any>,
  allSheetIds: ReadonlySet<string>,
  lineIdsOf: (sheetId: string) => LineIds | undefined,
  pathPrefix: string[],
  errors: ValidationError[],
): void {
  const columns = sheet.columns;
  const rows = sheet.rows;
  const cells = sheet.cells;

  if (!columns || !rows || !cells) return;

  const own = lineIdsOf(sheetId)!;
  const { colIds, rowIds } = own;

  const formats = sheet.formats;
  if (formats) {
    for (const [id, fmt] of Object.entries(formats)) {
      validateRangeIds(fmt, id, rows, columns, [...pathPrefix, 'formats'], errors);
    }
  }

  const conditionalFormats = sheet.conditionalFormats;
  if (conditionalFormats) {
    for (const [id, rule] of Object.entries(conditionalFormats)) {
      const ranges = (rule as any).ranges;
      if (ranges) {
        for (const [rangeId, range] of Object.entries(ranges)) {
          validateRangeIds(range, `${id}.ranges.${rangeId}`, rows, columns, [...pathPrefix, 'conditionalFormats'], errors);
        }
      }
    }
  }

  const dataValidations = sheet.dataValidations;
  if (dataValidations) {
    for (const [id, rule] of Object.entries(dataValidations) as [string, any][]) {
      const rulePath = [...pathPrefix, 'dataValidations'];
      if (rule?.ranges) {
        for (const [rangeId, range] of Object.entries(rule.ranges)) {
          validateRangeIds(range, `${id}.ranges.${rangeId}`, rows, columns, rulePath, errors);
        }
      }
      const source = rule?.source;
      if (source && typeof source.sheetId === 'string') {
        const target = allSheets[source.sheetId];
        if (!allSheetIds.has(source.sheetId) || !target?.rows || !target?.columns) {
          errors.push({
            path: [...rulePath, id, 'source', 'sheetId'],
            message: `Dropdown source references non-existent sheet "${source.sheetId}"`,
            kind: 'dependency',
          });
        } else {
          validateRangeIds(source, `${id}.source`, target.rows, target.columns, rulePath, errors);
        }
      }
    }
  }

  const charts = sheet.charts;
  if (charts) {
    for (const [id, chart] of Object.entries(charts) as [string, any][]) {
      checkChartDependencies(chart, [...pathPrefix, 'charts', id], rows, columns, allSheets, allSheetIds, errors);
    }
  }

  const colIndices = new Map<number, string>();
  for (const [id, col] of Object.entries(columns)) {
    const idx = (col as any).index;
    if (colIndices.has(idx)) {
      errors.push({
        path: [...pathPrefix, 'columns', id, 'index'],
        message: `Duplicate column index ${idx} (also used by column "${colIndices.get(idx)}")`,
        kind: 'dependency',
      });
    } else {
      colIndices.set(idx, id);
    }
  }

  const rowIndicesMap = new Map<number, string>();
  for (const [id, row] of Object.entries(rows)) {
    const idx = (row as any).index;
    if (rowIndicesMap.has(idx)) {
      errors.push({
        path: [...pathPrefix, 'rows', id, 'index'],
        message: `Duplicate row index ${idx} (also used by row "${rowIndicesMap.get(idx)}")`,
        kind: 'dependency',
      });
    } else {
      rowIndicesMap.set(idx, id);
    }
  }

  for (const [key, cell] of Object.entries(cells)) {
    const sep = key.indexOf(':');
    if (sep === -1) {
      errors.push({ path: [...pathPrefix, 'cells', key], message: `Cell key "${key}" is not in rowId:colId format`, kind: 'dependency' });
      continue;
    }
    const rowId = key.substring(0, sep);
    const colId = key.substring(sep + 1);
    if (!rowIds.has(rowId)) {
      errors.push({ path: [...pathPrefix, 'cells', key], message: `Cell references non-existent row "${rowId}"`, kind: 'dependency' });
    }
    if (!colIds.has(colId)) {
      errors.push({ path: [...pathPrefix, 'cells', key], message: `Cell references non-existent column "${colId}"`, kind: 'dependency' });
    }

    const value = (cell as any)?.value;
    if (typeof value === 'string' && value.startsWith('=')) {
      // Validate formula references: {R{id}C{id}}, {C{id}} (whole-col), {R{id}} (whole-row)
      const refPattern = /\{(?:R(\{([^}]+)\}|\[[^\]]*\]))?(?:C(\{([^}]+)\}|\[[^\]]*\]))?(?:S\{([^}]+)\})?\}/g;
      let match;
      while ((match = refPattern.exec(value)) !== null) {
        // Skip if neither R nor C part was captured (empty match)
        if (!match[1] && !match[3]) continue;
        const absRowId = match[2]; // captured from R{...}
        const absColId = match[4]; // captured from C{...}
        const referencedSheetId = match[5];
        if (referencedSheetId && !allSheetIds.has(referencedSheetId)) {
          errors.push({
            path: [...pathPrefix, 'cells', key, 'value'],
            message: `Formula references non-existent sheet "${referencedSheetId}"`,
            kind: 'dependency',
          });
        }
        // Validate row/col IDs against the target sheet (or current sheet if no S{} part)
        const target = referencedSheetId ? lineIdsOf(referencedSheetId) : own;
        const targetRowIds = target?.rowIds ?? rowIds;
        const targetColIds = target?.colIds ?? colIds;
        if (absRowId && !targetRowIds.has(absRowId)) {
          errors.push({
            path: [...pathPrefix, 'cells', key, 'value'],
            message: `Formula references non-existent row "${absRowId}"`,
            kind: 'dependency',
          });
        }
        if (absColId && !targetColIds.has(absColId)) {
          errors.push({
            path: [...pathPrefix, 'cells', key, 'value'],
            message: `Formula references non-existent column "${absColId}"`,
            kind: 'dependency',
          });
        }
      }
    }
  }
}

/**
 * A chart's ids: its anchor on its own sheet, and everything in `source` on the
 * source sheet — series and the label line along one axis, the name line and
 * the value span along the other (which is which follows `seriesIn`).
 */
function checkChartDependencies(
  chart: any,
  path: string[],
  rows: Record<string, any>,
  columns: Record<string, any>,
  allSheets: Record<string, any>,
  allSheetIds: ReadonlySet<string>,
  errors: ValidationError[],
): void {
  if (!chart || typeof chart !== 'object') return;
  const missing = (field: string[], kind: string, id: string) => errors.push({
    path: [...path, ...field],
    message: `Chart references non-existent ${kind} "${id}"`,
    kind: 'dependency',
  });
  if (typeof chart.anchorRow === 'string' && !(chart.anchorRow in rows)) missing(['anchorRow'], 'row', chart.anchorRow);
  if (typeof chart.anchorCol === 'string' && !(chart.anchorCol in columns)) missing(['anchorCol'], 'column', chart.anchorCol);

  const source = chart.source;
  if (!source || typeof source.sheetId !== 'string') return;
  const target = allSheets[source.sheetId];
  if (!allSheetIds.has(source.sheetId) || !target?.rows || !target?.columns) {
    errors.push({
      path: [...path, 'source', 'sheetId'],
      message: `Chart source references non-existent sheet "${source.sheetId}"`,
      kind: 'dependency',
    });
    return;
  }
  const byRows = source.seriesIn !== 'columns';
  const seriesLines: Record<string, any> = byRows ? target.rows : target.columns;
  const valueLines: Record<string, any> = byRows ? target.columns : target.rows;
  const seriesKind = byRows ? 'row' : 'column';
  const valueKind = byRows ? 'column' : 'row';

  if (typeof source.labelLine === 'string' && !(source.labelLine in seriesLines)) missing(['source', 'labelLine'], seriesKind, source.labelLine);
  if (typeof source.nameLine === 'string' && !(source.nameLine in valueLines)) missing(['source', 'nameLine'], valueKind, source.nameLine);
  const startOk = typeof source.valueStart === 'string' && source.valueStart in valueLines;
  const endOk = typeof source.valueEnd === 'string' && source.valueEnd in valueLines;
  if (typeof source.valueStart === 'string' && !startOk) missing(['source', 'valueStart'], valueKind, source.valueStart);
  if (typeof source.valueEnd === 'string' && !endOk) missing(['source', 'valueEnd'], valueKind, source.valueEnd);
  if (startOk && endOk) {
    const a = valueLines[source.valueStart]?.index;
    const b = valueLines[source.valueEnd]?.index;
    if (typeof a === 'number' && typeof b === 'number' && a > b) {
      errors.push({
        path: [...path, 'source', 'valueStart'],
        message: `Chart values start "${source.valueStart}" is after their end "${source.valueEnd}" (reversed range)`,
        kind: 'dependency',
      });
    }
  }
  if (chart.series && typeof chart.series === 'object') {
    for (const lineId of Object.keys(chart.series)) {
      if (!(lineId in seriesLines)) missing(['series', lineId], seriesKind, lineId);
    }
  }
}

export function checkDataGridDependencies(doc: any, errors: ValidationError[]): void {
  const sheets = doc.sheets;
  if (!sheets) return;

  const allSheetIds = new Set(Object.keys(sheets));
  const lineIdsOf = lineIdsBySheet(sheets);

  const sheetIndices = new Map<number, string>();
  for (const [id, sheet] of Object.entries(sheets)) {
    const idx = (sheet as any).index;
    if (typeof idx === 'number' && sheetIndices.has(idx)) {
      errors.push({
        path: ['sheets', id, 'index'],
        message: `Duplicate sheet index ${idx} (also used by sheet "${sheetIndices.get(idx)}")`,
        kind: 'dependency',
      });
    } else if (typeof idx === 'number') {
      sheetIndices.set(idx, id);
    }

    checkSheetDependencies(sheet, id, sheets, allSheetIds, lineIdsOf, ['sheets', id], errors);
  }
}

function validateRangeIds(
  rangeObj: any,
  rangeId: string,
  rows: Record<string, any>,
  columns: Record<string, any>,
  pathPrefix: string[],
  errors: ValidationError[],
): void {
  // A range is stored as start/end row+column IDs. Beyond checking those IDs
  // exist, a "reversed" range (start after end, e.g. an A1 range entered as
  // `C10:A1`) silently matches no cells at render time — the containment test
  // requires start <= idx <= end. We compare the entities' `.index` because the
  // renderers order rows/columns by that field.
  const checkAxis = (
    startField: 'rangeRowStart' | 'rangeColStart',
    endField: 'rangeRowEnd' | 'rangeColEnd',
    entities: Record<string, any>,
    kind: 'row' | 'column',
  ) => {
    const startId = rangeObj[startField];
    const endId = rangeObj[endField];
    const startExists = typeof startId === 'string' && startId in entities;
    const endExists = typeof endId === 'string' && endId in entities;

    if (typeof startId === 'string' && !startExists) {
      errors.push({
        path: [...pathPrefix, rangeId, startField],
        message: `References non-existent ${kind} "${startId}"`,
        kind: 'dependency',
      });
    }
    if (typeof endId === 'string' && !endExists) {
      errors.push({
        path: [...pathPrefix, rangeId, endField],
        message: `References non-existent ${kind} "${endId}"`,
        kind: 'dependency',
      });
    }

    if (startExists && endExists) {
      const startIdx = entities[startId]?.index;
      const endIdx = entities[endId]?.index;
      if (typeof startIdx === 'number' && typeof endIdx === 'number' && startIdx > endIdx) {
        errors.push({
          path: [...pathPrefix, rangeId, startField],
          message: `Range ${kind} start "${startId}" is after end "${endId}" (reversed range)`,
          kind: 'dependency',
        });
      }
    }
  };

  checkAxis('rangeRowStart', 'rangeRowEnd', rows, 'row');
  checkAxis('rangeColStart', 'rangeColEnd', columns, 'column');
}

/** Worker-safe plugin core — registered in src/shared/schemas (validation) and
 * spread into the full data-grid plugin (src/client/doc-plugins/datagrid/plugin.tsx). */
export const dataGridSchemaPlugin: DocSchemaPlugin = {
  type: 'DataGrid',
  schema: dataGridDocumentSchema,
  checkDeps: checkDataGridDependencies,
};