/**
 * Charts out of an .xlsx file. ExcelJS reads none, so the file's parts are
 * read here a second time, following the relationships a spreadsheet app
 * follows: workbook → sheet → drawing → chart.
 *
 * One kind of chart is taken, the one `charts.ts` can draw: a stacked
 * horizontal bar (flat or 3D) whose series are the rows, or the columns, of one
 * rectangle of cells. Anything else — a pie, a line, stacked columns, a chart
 * over scattered ranges — is left out, and the rest of the file imports as it
 * would have. What is returned is positions in the file (0-based rows and
 * columns, sheet names); the importer turns them into the document's ids.
 *
 * The file is not trusted: every reference is parsed and bounded, a part too
 * big to be a chart is not parsed, and nothing read from it is logged.
 */

import { createLogger } from '../../../../shared/logger';
import { parseA1Range, splitSheetRef, type A1Bounds } from './data-validation';
import { CHART_MAX_CELLS } from './charts';

const log = createLogger('datagrid');

/** A chart as the file describes it. Lines are 0-based positions on a sheet. */
export interface XlsxChart {
  /** The sheet the chart is drawn on. */
  sheetName: string;
  /** The cell its top-left corner is anchored to. */
  anchorRow: number;
  anchorCol: number;
  title?: string;
  /** The sheet its cells are on; null when its references name none (its own sheet). */
  sourceSheet: string | null;
  seriesIn: 'rows' | 'columns';
  /** The row (series in rows) or column holding the bars' labels. */
  labelLine?: number;
  /** The column (series in rows) or row holding the series' names. */
  nameLine?: number;
  valueStart: number;
  valueEnd: number;
  /** In stacking order. */
  series: { line: number; color?: string }[];
}

/** No workbook has this many charts worth reading. */
const MAX_CHARTS = 100;
/** A chart or drawing part is a few kilobytes; one this long is not parsed. */
const MAX_PART_CHARS = 4_000_000;
const MAX_TITLE_CHARS = 200;

interface ZipLike {
  files: Record<string, unknown>;
  file(path: string): { async(type: 'string'): Promise<string> } | null;
}

// ── XML ────────────────────────────────────────────────────────────────────
// Elements are matched by local name: the prefixes (`c:`, `a:`, `xdr:`) are the
// writer's choice, and the strict and transitional formats differ in namespace.

const kids = (el: Element | null | undefined, name: string): Element[] =>
  (el ? Array.from(el.children).filter(c => c.localName === name) : []);
const kid = (el: Element | null | undefined, name: string): Element | null => kids(el, name)[0] ?? null;
/** Follow child names down from an element. */
function at(el: Element | null | undefined, ...path: string[]): Element | null {
  let cur: Element | null = el ?? null;
  for (const name of path) cur = kid(cur, name);
  return cur;
}
const val = (el: Element | null): string | null => el?.getAttribute('val') ?? null;

/** The relationship id an element points at (`r:id`). */
function relId(el: Element): string | null {
  for (const a of Array.from(el.attributes)) {
    if (a.localName === 'id' && (a.namespaceURI ?? '').includes('relationships')) return a.value;
  }
  return el.getAttribute('r:id');
}

async function readXml(zip: ZipLike, path: string): Promise<Document | null> {
  const entry = zip.file(path);
  if (!entry) return null;
  const text = await entry.async('string');
  if (text.length > MAX_PART_CHARS) return null;
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  return doc.getElementsByTagName('parsererror').length > 0 ? null : doc;
}

/** A relationship target, relative to the folder of the part that names it. */
export function resolvePart(dir: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const parts = dir.split('/').filter(Boolean);
  for (const seg of target.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg && seg !== '.') parts.push(seg);
  }
  return parts.join('/');
}

/** A part's relationships: id → the part it names, and the relationship's type. */
async function readRels(zip: ZipLike, partPath: string): Promise<Map<string, { target: string; type: string }>> {
  const slash = partPath.lastIndexOf('/');
  const dir = partPath.slice(0, slash + 1);
  const doc = await readXml(zip, `${dir}_rels/${partPath.slice(slash + 1)}.rels`);
  const rels = new Map<string, { target: string; type: string }>();
  for (const rel of Array.from(doc?.getElementsByTagNameNS('*', 'Relationship') ?? [])) {
    const id = rel.getAttribute('Id');
    const target = rel.getAttribute('Target');
    if (!id || !target || rel.getAttribute('TargetMode') === 'External') continue;
    rels.set(id, { target: resolvePart(dir, target), type: rel.getAttribute('Type') ?? '' });
  }
  return rels;
}

// ── Colours ────────────────────────────────────────────────────────────────

const HEX6 = /^[0-9a-f]{6}$/i;
/** Names a chart uses for theme colours that the theme lists under another. */
const SCHEME_ALIAS: Record<string, string> = { tx1: 'dk1', tx2: 'dk2', bg1: 'lt1', bg2: 'lt2' };

/** The workbook theme's colours: `accent1` → `4285f4`. */
async function readTheme(zip: ZipLike, wbRels: Map<string, { target: string; type: string }>): Promise<Map<string, string>> {
  const part = [...wbRels.values()].find(r => r.type.endsWith('/theme'))?.target ?? 'xl/theme/theme1.xml';
  const doc = await readXml(zip, part);
  const theme = new Map<string, string>();
  const scheme = doc?.getElementsByTagNameNS('*', 'clrScheme')[0];
  for (const slot of Array.from(scheme?.children ?? [])) {
    const c = slot.children[0];
    const hex = c?.localName === 'srgbClr' ? c.getAttribute('val')
      : c?.localName === 'sysClr' ? c.getAttribute('lastClr') : null;
    if (hex && HEX6.test(hex)) theme.set(slot.localName, hex.toLowerCase());
  }
  return theme;
}

/** `rrggbb` → hue (0–360), saturation and lightness (0–1). */
export function hexToHsl(hex: string): [number, number, number] {
  const r = parseInt(hex.slice(0, 2), 16) / 255;
  const g = parseInt(hex.slice(2, 4), 16) / 255;
  const b = parseInt(hex.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}

/** Hue, saturation, lightness → `#rrggbb`. */
export function hslToHex(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x]
    : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  const byte = (v: number) => Math.round(Math.min(1, Math.max(0, v + m)) * 255).toString(16).padStart(2, '0');
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

/**
 * A series' fill as `#rrggbb`: a literal colour, or a theme colour with its
 * lightness changes (`lumMod` scales it, `lumOff` shifts it — how a
 * spreadsheet makes the paler rounds of its palette). Undefined for no fill,
 * a gradient or pattern, or a theme colour the file does not define.
 */
function seriesColor(ser: Element, theme: Map<string, string>): string | undefined {
  const c = at(ser, 'spPr', 'solidFill')?.children[0];
  if (!c) return undefined;
  let hex: string | null | undefined;
  if (c.localName === 'srgbClr') hex = c.getAttribute('val');
  else if (c.localName === 'schemeClr') {
    const name = c.getAttribute('val') ?? '';
    hex = theme.get(SCHEME_ALIAS[name] ?? name);
  }
  if (!hex || !HEX6.test(hex)) return undefined;
  const [h, s, l] = hexToHsl(hex);
  let light = l;
  for (const change of Array.from(c.children)) {
    const amount = Number(change.getAttribute('val')) / 100000;
    if (!Number.isFinite(amount)) continue;
    if (change.localName === 'lumMod') light *= amount;
    else if (change.localName === 'lumOff') light += amount;
  }
  return light === l ? `#${hex.toLowerCase()}` : hslToHex(h, s, Math.min(1, Math.max(0, light)));
}

// ── One chart ──────────────────────────────────────────────────────────────

/** Why a chart was left out: not the kind drawn here, or not laid out as the
 *  rows or columns of one rectangle. */
type Skip = 'kind' | 'layout';
type ChartBody = Omit<XlsxChart, 'sheetName' | 'anchorRow' | 'anchorCol'>;

/** A `<c:f>` reference: `Data!$B$4:$H$4`. Null for none, or one that is not a
 *  single rectangle (`(Data!$B$4:$D$4,Data!$F$4:$H$4)`). */
function cellRef(f: Element | null): { sheet: string | null; b: A1Bounds } | null {
  const split = splitSheetRef(f?.textContent ?? '');
  const b = split && parseA1Range(split.ref);
  return split && b ? { sheet: split.sheetName, b } : null;
}

const sameSheet = (a: string | null, b: string | null) => (a === null || b === null ? a === b : a.toLowerCase() === b.toLowerCase());

/** Read a chart part. Exported for its tests. */
export function parseChartXml(doc: Document, theme: Map<string, string>): ChartBody | Skip {
  const chart = at(doc.documentElement, 'chart');
  const plots = Array.from(at(chart, 'plotArea')?.children ?? []).filter(c => c.localName.endsWith('Chart'));
  // One plot, of bars, lying down, stacked by value (not to 100%).
  if (plots.length !== 1 || (plots[0].localName !== 'barChart' && plots[0].localName !== 'bar3DChart')) return 'kind';
  const plot = plots[0];
  if (val(kid(plot, 'barDir')) !== 'bar' || val(kid(plot, 'grouping')) !== 'stacked') return 'kind';

  // Stacking order is `c:order`, not the order the series are written in.
  const sers = kids(plot, 'ser')
    .map((ser, i) => ({ ser, i, order: Number(val(kid(ser, 'order')) ?? i) }))
    .sort((a, b) => (a.order - b.order) || (a.i - b.i))
    .map(({ ser }) => ser);
  if (sers.length === 0) return 'layout';
  const values = sers.map(ser => cellRef(at(ser, 'val', 'numRef', 'f')));
  if (values.some(v => v === null)) return 'layout';
  const v = values as { sheet: string | null; b: A1Bounds }[];
  const sheet = v[0].sheet;
  if (v.some(x => !sameSheet(x.sheet, sheet))) return 'layout';

  // Every series one row over the same columns: series in rows. Or the same, turned.
  const byRows = v.every(x => x.b.r0 === x.b.r1 && x.b.c0 === v[0].b.c0 && x.b.c1 === v[0].b.c1);
  const byCols = !byRows && v.every(x => x.b.c0 === x.b.c1 && x.b.r0 === v[0].b.r0 && x.b.r1 === v[0].b.r1);
  if (!byRows && !byCols) return 'layout';
  const lineOf = (b: A1Bounds) => (byRows ? b.r0 : b.c0);
  const acrossOf = (b: A1Bounds): [number, number] => (byRows ? [b.c0, b.c1] : [b.r0, b.r1]);
  const lines = v.map(x => lineOf(x.b));
  if (new Set(lines).size !== lines.length) return 'layout';   // a series is keyed by its line
  const [valueStart, valueEnd] = acrossOf(v[0].b);
  if ((lines.length + 1) * (valueEnd - valueStart + 2) > CHART_MAX_CELLS) return 'layout';

  // The bars' labels: one line beside the series, over the same span, the same
  // for every series that names one. Otherwise the bars go unlabelled.
  let labelLine: number | undefined;
  const cats = sers
    .map(ser => at(ser, 'cat', 'strRef', 'f') ?? at(ser, 'cat', 'numRef', 'f'))
    .filter((f): f is Element => f !== null)
    .map(cellRef);
  const cat = cats[0];
  if (cat && cats.every(c => c && sameSheet(c.sheet, sheet)
    && c.b.r0 === cat.b.r0 && c.b.r1 === cat.b.r1 && c.b.c0 === cat.b.c0 && c.b.c1 === cat.b.c1)) {
    const oneLine = byRows ? cat.b.r0 === cat.b.r1 : cat.b.c0 === cat.b.c1;
    const [from, to] = acrossOf(cat.b);
    if (oneLine && from === valueStart && to === valueEnd && !lines.includes(lineOf(cat.b))) labelLine = lineOf(cat.b);
  }

  // The series' names: a cell on each series' own line, all in one line across
  // them, outside the values. Otherwise the series go unnamed.
  let nameLine: number | undefined;
  const names = sers.map(ser => cellRef(at(ser, 'tx', 'strRef', 'f')));
  if (names.every((n, i) => n && sameSheet(n.sheet, sheet)
    && n.b.r0 === n.b.r1 && n.b.c0 === n.b.c1 && lineOf(n.b) === lines[i])) {
    const across = names.map(n => acrossOf(n!.b)[0]);
    if (across.every(a => a === across[0]) && (across[0] < valueStart || across[0] > valueEnd)) nameLine = across[0];
  }

  // A title typed into the chart; one read from a cell is not followed.
  const rich = at(chart, 'title', 'tx', 'rich');
  const title = rich
    ? Array.from(rich.getElementsByTagNameNS('*', 't')).map(t => t.textContent ?? '').join('').trim().slice(0, MAX_TITLE_CHARS)
    : '';

  return {
    ...(title ? { title } : {}),
    sourceSheet: sheet,
    seriesIn: byRows ? 'rows' : 'columns',
    ...(labelLine !== undefined ? { labelLine } : {}),
    ...(nameLine !== undefined ? { nameLine } : {}),
    valueStart,
    valueEnd,
    series: sers.map((ser, i) => {
      const color = seriesColor(ser, theme);
      return color ? { line: lines[i], color } : { line: lines[i] };
    }),
  };
}

// ── The file ───────────────────────────────────────────────────────────────

/**
 * The stacked bar charts of an .xlsx file, in sheet order. Empty for a file
 * with no charts (the usual case: nothing but the zip's directory is read).
 */
export async function readXlsxCharts(data: ArrayBuffer): Promise<XlsxChart[]> {
  const mod: any = await import('jszip');
  const zip: ZipLike = await (mod.default ?? mod).loadAsync(data);
  if (!Object.keys(zip.files).some(p => p.startsWith('xl/charts/'))) return [];
  if (typeof DOMParser === 'undefined') {
    log.warn('Charts: not imported, there is no XML parser here');
    return [];
  }

  const workbook = await readXml(zip, 'xl/workbook.xml');
  if (!workbook) return [];
  const wbRels = await readRels(zip, 'xl/workbook.xml');
  const theme = await readTheme(zip, wbRels);

  const charts: XlsxChart[] = [];
  const skipped: Record<Skip | 'unreadable', number> = { kind: 0, layout: 0, unreadable: 0 };
  let seen = 0;
  for (const sheet of Array.from(workbook.getElementsByTagNameNS('*', 'sheet'))) {
    const sheetName = sheet.getAttribute('name');
    const sheetPart = wbRels.get(relId(sheet) ?? '')?.target;
    if (!sheetName || !sheetPart) continue;
    // The sheet's own XML (which can be large) is not needed: its
    // relationships already name its drawing.
    const sheetRels = await readRels(zip, sheetPart);
    for (const rel of sheetRels.values()) {
      if (!rel.type.endsWith('/drawing')) continue;
      const drawing = await readXml(zip, rel.target);
      if (!drawing) continue;
      const drawingRels = await readRels(zip, rel.target);
      for (const anchor of Array.from(drawing.documentElement.children)) {
        if (!anchor.localName.endsWith('Anchor')) continue;
        // A picture or a shape has no chart in it.
        const ref = Array.from(anchor.getElementsByTagNameNS('*', 'chart')).map(relId).find(Boolean);
        if (!ref) continue;
        if (++seen > MAX_CHARTS) break;
        const part = drawingRels.get(ref)?.target;
        const doc = part ? await readXml(zip, part) : null;
        if (!doc) { skipped.unreadable++; continue; }
        const body = parseChartXml(doc, theme);
        if (typeof body === 'string') { skipped[body]++; continue; }
        // An absolute anchor names no cell: the sheet's first.
        const from = kid(anchor, 'from');
        const cellAt = (name: string) => {
          const n = parseInt(kid(from, name)?.textContent ?? '', 10);
          return Number.isFinite(n) && n >= 0 ? n : 0;
        };
        charts.push({ sheetName, anchorRow: cellAt('row'), anchorCol: cellAt('col'), ...body });
      }
    }
  }
  const left = skipped.kind + skipped.layout + skipped.unreadable;
  if (charts.length > 0 || left > 0) {
    log.info(`Charts: ${charts.length} imported, ${left} left out`
      + ` (${skipped.kind} not stacked bars, ${skipped.layout} not rows or columns of one range, ${skipped.unreadable} unreadable)`);
  }
  return charts;
}
