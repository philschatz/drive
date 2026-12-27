/**
 * Charts (`sheet.charts`): the pure part. A1 text ↔ the stored id ranges, the
 * order of a chart's series, the geometry of a stacked bar, and the changes
 * that create, edit and delete a chart. Shared by the grid, the chart editor,
 * the xlsx importer and the HyperFormula worker (which computes the values).
 *
 * One kind of chart is supported, the one a Google Sheets export of a budget
 * carries: a stacked horizontal bar. Each series is a row of the source (or a
 * column), each bar a column (or a row).
 */

import type { DataGridChart, DataGridChartSeries, DataGridChartSource } from '../../../../shared/schemas/datagrid';
import { colIndexToLetter } from './helpers';
import {
  parseA1Range, splitSheetRef, quoteSheetName,
  type SheetIdLookup, type SheetLinesLookup,
} from './data-validation';

// ── Values ─────────────────────────────────────────────────────────────────

/** One series as the worker read it: a value per bar, null where the cell
 *  holds no number (blank, text, an error). */
export interface ChartSeriesData {
  /** The row (or column) id the series reads; its key in `chart.series`. */
  id: string;
  name: string | null;
  values: (number | null)[];
}

/** A chart's computed values: one label per bar, and the series in stacking order. */
export interface ChartData {
  labels: (string | null)[];
  series: ChartSeriesData[];
}

/** chartId → its values, as the HyperFormula worker last read them. */
export type ChartDataMap = Map<string, ChartData>;

/**
 * Most cells one chart may read (series × bars, headers included). A chart is
 * a range of cells, and a careless or hostile one (a whole sheet) must not
 * build thousands of bar segments: over this, it is not drawn at all.
 */
export const CHART_MAX_CELLS = 5000;

/** The cells a chart reads, or null when its value span is gone. */
export function chartCellCount(
  chart: Pick<DataGridChart, 'source' | 'series'>,
  lines: { rowIds: string[]; colIds: string[] },
): number | null {
  const valueIds = chart.source.seriesIn === 'rows' ? lines.colIds : lines.rowIds;
  const v0 = valueIds.indexOf(chart.source.valueStart);
  const v1 = valueIds.indexOf(chart.source.valueEnd);
  if (v0 === -1 || v1 === -1 || v1 < v0) return null;
  return (Object.keys(chart.series ?? {}).length + 1) * (v1 - v0 + 2);
}

// ── Series ─────────────────────────────────────────────────────────────────

/** A chart's series ids in stacking order (by `index`, then id, so a tie between
 *  two peers' additions still orders the same everywhere). */
export function seriesOrder(series: Record<string, DataGridChartSeries> | undefined): string[] {
  return Object.entries(series ?? {})
    .sort((a, b) => a[1].index - b[1].index || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([id]) => id);
}

/**
 * The series for a new set of lines: a line the chart already had keeps its
 * place and colour, and the others follow in the order given (sheet order).
 */
export function nextSeries(
  existing: Record<string, DataGridChartSeries> | undefined,
  lineIds: string[],
): Record<string, DataGridChartSeries> {
  const out: Record<string, DataGridChartSeries> = {};
  let top = 0;
  for (const id of lineIds) {
    const had = existing?.[id];
    if (!had) continue;
    out[id] = had.color === undefined ? { index: had.index } : { index: had.index, color: had.color };
    if (had.index > top) top = had.index;
  }
  for (const id of lineIds) {
    if (!out[id]) out[id] = { index: ++top };
  }
  return out;
}

/** How many colours the default palette has (`--chart-series-1`… in datagrid.css). */
export const CHART_PALETTE_SIZE = 8;

/**
 * The fill of the series in stacking position `slot`: its stored colour, else
 * the palette's. Past the palette's eight hues the same hues come round again
 * lighter (mixed toward the surface), as a spreadsheet's own chart colours do;
 * the legend, the readout and the table are then what tell two series apart.
 */
export function seriesFill(slot: number, color: string | undefined): string {
  if (color) return color;
  const hue = `var(--chart-series-${(slot % CHART_PALETTE_SIZE) + 1})`;
  const round = Math.floor(slot / CHART_PALETTE_SIZE);
  if (round === 0) return hue;
  const share = Math.max(25, 100 - round * 30);
  return `color-mix(in oklab, ${hue} ${share}%, var(--chart-surface))`;
}

// ── A1 text ↔ the stored source ────────────────────────────────────────────

/**
 * How a range's text is read. With the series in rows, `hasLabels` says its
 * first row holds the bars' labels and `hasNames` that its first column holds
 * the series' names; with the series in columns, the first column holds the
 * labels and the first row the names.
 */
export interface ChartRangeShape {
  seriesIn: 'rows' | 'columns';
  hasLabels: boolean;
  hasNames: boolean;
}

/** A chart made in the app: headed rows of series. */
export const NEW_CHART_SHAPE: ChartRangeShape = { seriesIn: 'rows', hasLabels: true, hasNames: true };

/** The shape a stored source was read with: a range typed for an existing
 *  chart is read the way the chart already reads its cells. */
export function shapeOf(source: DataGridChartSource): ChartRangeShape {
  return {
    seriesIn: source.seriesIn,
    hasLabels: source.labelLine !== undefined,
    hasNames: source.nameLine !== undefined,
  };
}

export interface ParsedChartRange {
  source: DataGridChartSource;
  /** The series' line ids, in sheet order. */
  seriesLines: string[];
}

/**
 * `Data!A3:H16, A18:H18` → a source and its series lines. The parts are
 * rectangles on one sheet (a prefix on the first names it; none = this sheet)
 * that share their span across the series: with series in rows, the same
 * columns. Their lines, in sheet order, are the label line (when the shape has
 * one) and then the series; the span is the name line (likewise) and then the
 * values. Null for an unknown sheet, a malformed or mismatched part, a range
 * past the sheet's lines, one with no series or no values left, or one of more
 * than CHART_MAX_CELLS cells.
 */
export function parseChartRange(
  text: string,
  shape: ChartRangeShape,
  currentSheetId: string,
  lookupSheetId: SheetIdLookup,
  lookupLines: SheetLinesLookup,
): ParsedChartRange | null {
  const parts = text.split(',').map(s => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const byRows = shape.seriesIn === 'rows';
  let sheetId: string | undefined;
  let span: [number, number] | null = null;
  const linePositions = new Set<number>();
  for (const part of parts) {
    const split = splitSheetRef(part);
    if (!split) return null;
    const partSheet = split.sheetName === null ? (sheetId ?? currentSheetId) : lookupSheetId(split.sheetName);
    if (!partSheet || (sheetId !== undefined && partSheet !== sheetId)) return null;
    sheetId = partSheet;
    const b = parseA1Range(split.ref);
    if (!b) return null;
    const partSpan: [number, number] = byRows ? [b.c0, b.c1] : [b.r0, b.r1];
    if (span && (span[0] !== partSpan[0] || span[1] !== partSpan[1])) return null;
    span = partSpan;
    const [l0, l1] = byRows ? [b.r0, b.r1] : [b.c0, b.c1];
    // A range may not name more lines than a chart may read cells.
    if (l1 - l0 >= CHART_MAX_CELLS) return null;
    for (let l = l0; l <= l1; l++) linePositions.add(l);
  }
  const lines = sheetId ? lookupLines(sheetId) : undefined;
  if (!sheetId || !lines || !span) return null;
  return sourceFromPositions(sheetId, shape, [...linePositions].sort((a, b) => a - b), span, lines);
}

/**
 * A source from positions on its sheet: `positions` are the lines along the
 * series' axis, in sheet order (the label line first, when the shape has one),
 * and `span` the first and last line across them (the name line first,
 * likewise). Null when a position is past the sheet, when no series or no
 * value is left once the headers are taken, or when it is more cells than a
 * chart may read.
 */
function sourceFromPositions(
  sheetId: string,
  shape: ChartRangeShape,
  positions: number[],
  span: [number, number],
  lines: { rowIds: string[]; colIds: string[] },
): ParsedChartRange | null {
  const byRows = shape.seriesIn === 'rows';
  const seriesIds = byRows ? lines.rowIds : lines.colIds;
  const valueIds = byRows ? lines.colIds : lines.rowIds;
  if (positions.length === 0 || positions[positions.length - 1] >= seriesIds.length || span[1] >= valueIds.length) return null;

  const series = shape.hasLabels ? positions.slice(1) : positions;
  if (series.length === 0) return null;
  const valueStart = shape.hasNames ? span[0] + 1 : span[0];
  if (valueStart > span[1]) return null;
  // The same count as `chartCellCount`: a chart nobody could draw is not made.
  if ((series.length + 1) * (span[1] - valueStart + 2) > CHART_MAX_CELLS) return null;

  const source: DataGridChartSource = {
    sheetId,
    seriesIn: shape.seriesIn,
    ...(shape.hasLabels ? { labelLine: seriesIds[positions[0]] } : {}),
    ...(shape.hasNames ? { nameLine: valueIds[span[0]] } : {}),
    valueStart: valueIds[valueStart],
    valueEnd: valueIds[span[1]],
  };
  return { source, seriesLines: series.map(p => seriesIds[p]) };
}

/**
 * The same cells read the other way round: series in columns instead of rows,
 * or back. The cells are the rectangle around everything the chart reads now
 * (a row it skipped is inside that rectangle, and becomes a bar), and a header
 * row or column stays a header: what named the series now labels the bars.
 * Null when the chart's cells are gone, or the turned rectangle has no series
 * or no values.
 */
export function flipChartSource(
  source: DataGridChartSource,
  seriesLines: string[],
  lookupLines: SheetLinesLookup,
): ParsedChartRange | null {
  const lines = lookupLines(source.sheetId);
  if (!lines) return null;
  const byRows = source.seriesIn === 'rows';
  const seriesIds = byRows ? lines.rowIds : lines.colIds;
  const valueIds = byRows ? lines.colIds : lines.rowIds;
  const at = new Map(seriesIds.map((id, i) => [id, i]));
  const linePositions = [...(source.labelLine === undefined ? [] : [source.labelLine]), ...seriesLines]
    .map(id => at.get(id))
    .filter((p): p is number => p !== undefined);
  const v0 = valueIds.indexOf(source.valueStart);
  const v1 = valueIds.indexOf(source.valueEnd);
  if (linePositions.length === 0 || v0 === -1 || v1 === -1) return null;
  const namePos = source.nameLine === undefined ? -1 : valueIds.indexOf(source.nameLine);
  const s0 = namePos === -1 ? v0 : Math.min(namePos, v0);
  const s1 = Math.max(namePos, v1);
  if (s1 - s0 >= CHART_MAX_CELLS) return null;

  const turned: ChartRangeShape = {
    seriesIn: byRows ? 'columns' : 'rows',
    hasLabels: source.nameLine !== undefined,
    hasNames: source.labelLine !== undefined,
  };
  const positions: number[] = [];
  for (let p = s0; p <= s1; p++) positions.push(p);
  return sourceFromPositions(
    source.sheetId, turned, positions,
    [Math.min(...linePositions), Math.max(...linePositions)], lines,
  );
}

/**
 * A chart's cells as text, always with the sheet's name: its lines in sheet
 * order, runs of neighbours joined (`Data!A3:H16, A18:H18` leaves out row 17).
 * `?` when the sheet, the value span or every line is gone.
 */
export function formatChartRange(
  source: DataGridChartSource,
  seriesLines: string[],
  sheetName: (id: string) => string | undefined,
  lookupLines: SheetLinesLookup,
): string {
  const name = sheetName(source.sheetId);
  const lines = lookupLines(source.sheetId);
  if (!name || !lines) return '?';
  const byRows = source.seriesIn === 'rows';
  const seriesIds = byRows ? lines.rowIds : lines.colIds;
  const valueIds = byRows ? lines.colIds : lines.rowIds;
  const v0 = valueIds.indexOf(source.valueStart);
  const v1 = valueIds.indexOf(source.valueEnd);
  if (v0 === -1 || v1 === -1) return '?';
  const namePos = source.nameLine === undefined ? -1 : valueIds.indexOf(source.nameLine);
  const s0 = namePos === -1 ? v0 : Math.min(namePos, v0);
  const s1 = Math.max(namePos, v1);

  const at = new Map(seriesIds.map((id, i) => [id, i]));
  const positions = [...new Set(
    [...(source.labelLine === undefined ? [] : [source.labelLine]), ...seriesLines]
      .map(id => at.get(id))
      .filter((p): p is number => p !== undefined),
  )].sort((a, b) => a - b);
  if (positions.length === 0) return '?';

  const cell = (line: number, across: number) =>
    (byRows ? `${colIndexToLetter(across)}${line + 1}` : `${colIndexToLetter(line)}${across + 1}`);
  const runs: string[] = [];
  for (let i = 0; i < positions.length;) {
    let j = i;
    while (j + 1 < positions.length && positions[j + 1] === positions[j] + 1) j++;
    const start = cell(positions[i], s0);
    const end = cell(positions[j], s1);
    runs.push(start === end ? start : `${start}:${end}`);
    i = j + 1;
  }
  return `${quoteSheetName(name)}!${runs.join(', ')}`;
}

/** The cell a chart's icon is on, as `K20`; `?` when its row or column is gone. */
export function formatAnchor(
  chart: Pick<DataGridChart, 'anchorRow' | 'anchorCol'>, rowIds: string[], colIds: string[],
): string {
  const r = rowIds.indexOf(chart.anchorRow);
  const c = colIds.indexOf(chart.anchorCol);
  return r === -1 || c === -1 ? '?' : `${colIndexToLetter(c)}${r + 1}`;
}

/** `K20` on this sheet → the anchor ids; a range gives its first cell. */
export function parseAnchor(
  text: string, rowIds: string[], colIds: string[],
): { anchorRow: string; anchorCol: string } | null {
  const b = parseA1Range(text);
  if (!b || b.r0 >= rowIds.length || b.c0 >= colIds.length) return null;
  return { anchorRow: rowIds[b.r0], anchorCol: colIds[b.c0] };
}

// ── Geometry ───────────────────────────────────────────────────────────────

/**
 * Round axis ticks covering `min`…`max` (zero always among them), about
 * `target` apart on a 1/2/5 step: the scale ends on a tick at both ends, so no
 * bar runs past the last gridline.
 */
export function axisTicks(min: number, max: number, target = 5): number[] {
  const lo = Math.min(0, min);
  const hi = Math.max(0, max);
  if (!(hi > lo) || !Number.isFinite(hi - lo)) return [0, 1];
  const rough = (hi - lo) / target;
  const pow = Math.pow(10, Math.floor(Math.log10(rough)));
  const step = [1, 2, 5, 10].map(m => m * pow).find(s => s >= rough) ?? 10 * pow;
  const first = Math.floor(lo / step);
  const last = Math.ceil(hi / step);
  const ticks: number[] = [];
  // Multiplying, not adding up, so 0.1 steps don't drift; rounded to the step's digits.
  const digits = Math.max(0, -Math.floor(Math.log10(step)));
  for (let i = first; i <= last; i++) ticks.push(Number((i * step).toFixed(digits)));
  return ticks;
}

export interface BarSegment {
  /** Position of the series in `data.series`. */
  series: number;
  value: number;
  /** The segment's extent on the value axis, `from` < `to`. */
  from: number;
  to: number;
}

export interface BarLayout {
  /** The gridlines: round values between `min` and `max`, zero among them. */
  ticks: number[];
  /** The ends of the value axis. Each is a tick, unless the bars on that side
   *  of zero are short (under half a step): then it is where the longest one
   *  ends, so one small refund in a month of spending does not push every bar
   *  a quarter of the way across the plot. */
  min: number;
  max: number;
  bars: {
    /** Segments in drawing order: positive values stack right of zero, negative
     *  ones (a refund in a month of spending) left of it. */
    segments: BarSegment[];
    /** The sum of the bar's numbers, or null when it has none. */
    total: number | null;
  }[];
}

/** Lay out a stacked bar chart: one bar per label, a segment per number. */
export function layoutStackedBars(data: ChartData): BarLayout {
  let lowest = 0;
  let highest = 0;
  const bars = data.labels.map((_, b) => {
    let pos = 0;
    let neg = 0;
    let total: number | null = null;
    const segments: BarSegment[] = [];
    data.series.forEach((s, i) => {
      const v = s.values[b];
      if (typeof v !== 'number' || !Number.isFinite(v)) return;
      total = (total ?? 0) + v;
      if (v > 0) { segments.push({ series: i, value: v, from: pos, to: pos + v }); pos += v; }
      else if (v < 0) { segments.push({ series: i, value: v, from: neg + v, to: neg }); neg += v; }
    });
    if (pos > highest) highest = pos;
    if (neg < lowest) lowest = neg;
    return { segments, total };
  });
  const all = axisTicks(lowest, highest);
  const step = all[1] - all[0];
  const min = lowest < 0 && -lowest < step / 2 ? lowest : all[0];
  const max = highest > 0 && highest < step / 2 ? highest : all[all.length - 1];
  return { ticks: all.filter(t => t >= min && t <= max), min, max, bars };
}

/** A value as the chart's readout and table show it. (The cells' own number
 *  formats are not applied: the worker that computes the values has none.) */
export function formatChartValue(v: number): string {
  return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/** An axis tick: in full below 10,000 on the axis, compact (`10K`) from there. */
export function formatAxisTick(v: number, axisMax: number): string {
  if (Math.abs(axisMax) < 10_000) return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return v.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 });
}

// ── Changes ────────────────────────────────────────────────────────────────
// Self-contained (no closures, no imports): `updateDoc` ships them to the
// worker as source text. `charts.test.ts` rebuilds each from source.

/** Create a chart. */
export function createChartChange(d: any, sheetId: string, chartId: string, chart: DataGridChart): void {
  const sheet = d.sheets[sheetId];
  if (!sheet) return;
  if (!sheet.charts) sheet.charts = {};
  sheet.charts[chartId] = chart;
}

/** Set a chart's title; an empty one removes it. */
export function setChartTitleChange(d: any, sheetId: string, chartId: string, title: string): void {
  const chart = d.sheets[sheetId]?.charts?.[chartId];
  if (!chart) return;
  if (title === '') { if (chart.title !== undefined) delete chart.title; }
  else if (chart.title !== title) chart.title = title;
}

/** Move a chart's icon to another cell of its sheet. */
export function setChartAnchorChange(
  d: any, sheetId: string, chartId: string, anchorRow: string, anchorCol: string,
): void {
  const chart = d.sheets[sheetId]?.charts?.[chartId];
  if (!chart) return;
  if (chart.anchorRow !== anchorRow) chart.anchorRow = anchorRow;
  if (chart.anchorCol !== anchorCol) chart.anchorCol = anchorCol;
}

/**
 * Point a chart at other cells. Only what differs is written: a series that
 * stays is left alone, so a peer recolouring it at the same moment is not undone.
 */
export function setChartDataChange(
  d: any, sheetId: string, chartId: string,
  source: DataGridChartSource, series: Record<string, DataGridChartSeries>,
): void {
  const chart = d.sheets[sheetId]?.charts?.[chartId];
  if (!chart) return;
  const src = chart.source;
  for (const key of ['sheetId', 'seriesIn', 'valueStart', 'valueEnd'] as const) {
    if (src[key] !== source[key]) src[key] = source[key];
  }
  for (const key of ['labelLine', 'nameLine'] as const) {
    if (source[key] === undefined) { if (src[key] !== undefined) delete src[key]; }
    else if (src[key] !== source[key]) src[key] = source[key];
  }
  for (const id of Object.keys(chart.series)) {
    if (!(id in series)) delete chart.series[id];
  }
  for (const id of Object.keys(series)) {
    const next = series[id];
    const cur = chart.series[id];
    if (!cur) { chart.series[id] = next; continue; }
    if (cur.index !== next.index) cur.index = next.index;
    if (next.color === undefined) { if (cur.color !== undefined) delete cur.color; }
    else if (cur.color !== next.color) cur.color = next.color;
  }
}

/** Delete a chart; the cells it read stay. */
export function deleteChartChange(d: any, sheetId: string, chartId: string): void {
  const sheet = d.sheets[sheetId];
  if (!sheet?.charts?.[chartId]) return;
  delete sheet.charts[chartId];
  if (Object.keys(sheet.charts).length === 0) delete sheet.charts;
}
