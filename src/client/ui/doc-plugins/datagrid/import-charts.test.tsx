/**
 * Charts out of an xlsx: the chart parts on their own, then a whole workbook
 * through the importer into an in-memory document. Runs under jsdom, because
 * the reader parses XML with the browser's DOMParser.
 *
 * The workbook comes from tests/support/chart-xlsx.ts, in the shape a Google
 * Sheets export has. Its data is invented.
 */
import {
  chartWorkbook, chartXml, doughnutXml, themeFill, rgbFill,
  CHART_ROWS, CHART_TITLE, type SeriesXml,
} from '../../../../../tests/support/chart-xlsx';

jest.mock('../../worker-api');
import * as api from '../../worker-api';
import { importXlsxFile } from './import-xlsx';
import { readXlsxCharts, parseChartXml, resolvePart, hexToHsl, hslToHex } from './import-charts';
import { validateDocument } from '../../../../shared/schemas';

const mock = api as unknown as { __reset(): void; __getDoc(id: string): any };

const THEME = new Map([['accent1', '4285f4'], ['accent2', 'ea4335'], ['dk1', '000000'], ['lt1', 'ffffff']]);
const parse = (xml: string) => parseChartXml(new DOMParser().parseFromString(xml, 'application/xml'), THEME);

/** Three series in rows 4–6 of `Data`, labels in row 3, names in column A. */
const rowSeries = (over: Partial<SeriesXml>[] = [{}, {}, {}]): SeriesXml[] => over.map((o, i) => ({
  order: i,
  name: `Data!$A$${i + 4}`,
  labels: 'Data!$B$3:$E$3',
  values: `Data!$B$${i + 4}:$E$${i + 4}`,
  ...o,
}));

const toArrayBuffer = (buf: Buffer) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
const asFile = (buf: Buffer, name = 'Budget.xlsx') => ({ name, arrayBuffer: async () => toArrayBuffer(buf) }) as unknown as File;

function sheetNamed(doc: any, name: string): [string, any] {
  const entry = Object.entries(doc.sheets).find(([, s]: [string, any]) => s.name === name) as [string, any] | undefined;
  if (!entry) throw new Error(`no sheet ${name}`);
  return entry;
}
/** id → 0-based position, by the sheet's own ordering. */
const positions = (map: Record<string, { index: number }>) =>
  new Map(Object.entries(map).sort((a, b) => a[1].index - b[1].index).map(([id], i) => [id, i]));

describe('parseChartXml', () => {
  it('reads a stacked bar whose series are rows', () => {
    expect(parse(chartXml({ title: 'Costs', series: rowSeries() }))).toEqual({
      title: 'Costs',
      sourceSheet: 'Data',
      seriesIn: 'rows',
      labelLine: 2,
      nameLine: 0,
      valueStart: 1,
      valueEnd: 4,
      series: [{ line: 3 }, { line: 4 }, { line: 5 }],
    });
  });

  it('reads one whose series are columns', () => {
    const cols = ['B', 'C'].map((c, i): SeriesXml => ({
      order: i, name: `Data!$${c}$1`, labels: 'Data!$A$2:$A$9', values: `Data!$${c}$2:$${c}$9`,
    }));
    expect(parse(chartXml({ kind: 'barChart', series: cols }))).toEqual({
      sourceSheet: 'Data',
      seriesIn: 'columns',
      labelLine: 0,
      nameLine: 0,
      valueStart: 1,
      valueEnd: 8,
      series: [{ line: 1 }, { line: 2 }],
    });
  });

  it('stacks in c:order, whatever order the series are written in', () => {
    const body = parse(chartXml({ series: rowSeries([{ order: 2 }, { order: 0 }, { order: 1 }]) })) as any;
    expect(body.series.map((s: any) => s.line)).toEqual([4, 5, 3]);
  });

  it('takes a sheet name in quotes, and none at all', () => {
    const quoted = rowSeries().map(s => ({
      ...s, name: s.name!.replace('Data', "'It''s data'"), labels: s.labels!.replace('Data', "'It''s data'"), values: s.values!.replace('Data', "'It''s data'"),
    }));
    expect((parse(chartXml({ series: quoted })) as any).sourceSheet).toBe("It's data");
    const bare = rowSeries().map(s => ({ ...s, name: s.name!.slice(5), labels: s.labels!.slice(5), values: s.values!.slice(5) }));
    expect(parse(chartXml({ series: bare }))).toMatchObject({ sourceSheet: null, labelLine: 2, nameLine: 0 });
  });

  it('only takes stacked bars lying down', () => {
    const series = rowSeries();
    expect(parse(chartXml({ dir: 'col', series }))).toBe('kind');                  // stacked columns
    expect(parse(chartXml({ grouping: 'percentStacked', series }))).toBe('kind');
    expect(parse(chartXml({ grouping: 'clustered', series }))).toBe('kind');
    expect(parse(chartXml({ kind: 'lineChart', series }))).toBe('kind');
    expect(parse(doughnutXml('Data!$B$1:$B$4'))).toBe('kind');
    // Bars with a line drawn over them.
    expect(parse(chartXml({ series, extraPlot: '<c:lineChart><c:grouping val="standard"/></c:lineChart>' }))).toBe('kind');
    expect(parse('<x/>')).toBe('kind');
  });

  it('leaves out a chart that is not the rows or columns of one rectangle', () => {
    const one = (over: Partial<SeriesXml>) => parse(chartXml({ series: rowSeries([{}, over, {}]) }));
    expect(one({ values: 'Data!$B$5:$D$5' })).toBe('layout');                       // a different span
    expect(one({ values: 'Other!$B$5:$E$5' })).toBe('layout');                      // another sheet
    expect(one({ values: '(Data!$B$5:$C$5,Data!$E$5:$F$5)' })).toBe('layout');      // two areas
    expect(one({ values: 'Data!$B$5:$E$6' })).toBe('layout');                       // two rows
    expect(one({ values: 'Data!$B$4:$E$4' })).toBe('layout');                       // a row twice
    expect(one({ values: undefined })).toBe('layout');
    expect(parse(chartXml({ series: [] }))).toBe('layout');
  });

  it('leaves out a chart of more cells than one may read', () => {
    const wide = rowSeries().map(s => ({ ...s, labels: undefined, values: s.values!.replace('$E$', '$ZZZ$') }));
    expect(parse(chartXml({ series: wide }))).toBe('layout');
  });

  it('keeps a chart without the labels it cannot place', () => {
    const labelled = (labels: string | undefined, at = 1) =>
      parse(chartXml({ series: rowSeries([{}, {}, {}].map((o, i) => (i === at ? { labels } : o))) })) as any;
    expect('labelLine' in labelled('Data!$B$2:$E$3')).toBe(false);      // two rows of labels
    expect('labelLine' in labelled('Data!$C$3:$F$3')).toBe(false);      // not over the values
    expect('labelLine' in labelled('Data!$B$9:$E$9')).toBe(false);      // series disagree
    expect(labelled(undefined).labelLine).toBe(2);                      // one series names none: the rest agree
    const onASeries = parse(chartXml({ series: rowSeries().map(s => ({ ...s, labels: 'Data!$B$4:$E$4' })) })) as any;
    expect('labelLine' in onASeries).toBe(false);                       // a series' own row
  });

  it('keeps a chart without the names it cannot place', () => {
    const named = (over: Partial<SeriesXml>) => parse(chartXml({ series: rowSeries([{}, over, {}]) })) as any;
    expect('nameLine' in named({ name: undefined, literalName: 'Typed in' })).toBe(false);
    expect('nameLine' in named({ name: 'Data!$A$9' })).toBe(false);     // not on its own row
    expect('nameLine' in named({ name: 'Data!$G$5' })).toBe(false);     // another column than the rest
    expect('nameLine' in parse(chartXml({ series: rowSeries().map((s, i) => ({ ...s, name: `Data!$C$${i + 4}` })) })) as any).toBe(false); // among the values
    expect(named({}).nameLine).toBe(0);
  });

  it('resolves fills: a literal colour, a theme colour, and a theme colour made lighter', () => {
    const body = parse(chartXml({
      series: rowSeries([
        { fill: rgbFill('0F9D58') },
        { fill: themeFill('accent1') },
        { fill: themeFill('accent1', 30000) },
      ]),
    })) as any;
    const [literal, theme, lighter] = body.series.map((s: any) => s.color);
    expect(literal).toBe('#0f9d58');
    expect(theme).toBe('#4285f4');
    expect(lighter).toMatch(/^#[0-9a-f]{6}$/);
    // Same hue, 30 points lighter.
    const [h0, , l0] = hexToHsl('4285f4');
    const [h1, , l1] = hexToHsl(lighter.slice(1));
    expect(Math.abs(h1 - h0)).toBeLessThan(2);
    expect(l1 - l0).toBeCloseTo(0.3, 1);
  });

  it('gives no colour to a fill it cannot name', () => {
    const body = parse(chartXml({
      series: rowSeries([
        { fill: themeFill('accent9') },                                  // not in the theme
        { fill: '<a:gradFill/>' },
        { fill: rgbFill('javascript:x') },
      ]),
    })) as any;
    expect(body.series).toEqual([{ line: 3 }, { line: 4 }, { line: 5 }]);
  });

  it('uses the text names of a theme: tx1 is dk1, bg1 is lt1', () => {
    const body = parse(chartXml({ series: rowSeries([{ fill: themeFill('tx1') }, { fill: themeFill('bg1') }, {}]) })) as any;
    expect(body.series.map((s: any) => s.color)).toEqual(['#000000', '#ffffff', undefined]);
  });
});

describe('colour helpers', () => {
  it('round-trip', () => {
    for (const hex of ['4285f4', 'ea4335', 'fbbc04', '34a853', '000000', 'ffffff', '808080']) {
      expect(hslToHex(...hexToHsl(hex))).toBe(`#${hex}`);
    }
  });
});

describe('resolvePart', () => {
  it('resolves a relationship target against its part\'s folder', () => {
    expect(resolvePart('xl/worksheets/', '../drawings/drawing1.xml')).toBe('xl/drawings/drawing1.xml');
    expect(resolvePart('xl/', 'worksheets/sheet1.xml')).toBe('xl/worksheets/sheet1.xml');
    expect(resolvePart('xl/drawings/', '/xl/charts/chart2.xml')).toBe('xl/charts/chart2.xml');
    expect(resolvePart('xl/', '../../../etc/passwd')).toBe('etc/passwd');   // never above the zip's root
  });
});

describe('readXlsxCharts', () => {
  it('finds the stacked bar, where it is anchored, and leaves the doughnut', async () => {
    const charts = await readXlsxCharts(toArrayBuffer(await chartWorkbook()));
    expect(charts).toHaveLength(1);
    expect(charts[0]).toMatchObject({
      sheetName: 'Summary',
      anchorRow: 19,
      anchorCol: 10,
      title: CHART_TITLE,
      sourceSheet: 'Chart Data',
      seriesIn: 'rows',
      labelLine: 2,
      nameLine: 0,
      valueStart: 1,
      valueEnd: 3,
    });
    // The chart's own order, with the row it leaves out.
    expect(charts[0].series.map(s => s.line)).toEqual(CHART_ROWS.map(r => r - 1));
    expect(charts[0].series.every(s => /^#[0-9a-f]{6}$/.test(s.color ?? ''))).toBe(true);
    expect(charts[0].series[3].color).toBe('#0f9d58');
  });

  it('reads nothing from a file with no charts, and survives a chart that is not XML', async () => {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Only').getCell('A1').value = 1;
    expect(await readXlsxCharts(toArrayBuffer(await wb.xlsx.writeBuffer() as Buffer))).toEqual([]);
    expect(await readXlsxCharts(toArrayBuffer(await chartWorkbook({ chart: '<c:chartSpace' })))).toEqual([]);
  });
});

describe('importing a workbook with a chart', () => {
  beforeEach(() => mock.__reset());

  it('puts the chart on its cell, pointing at the hidden sheet it reads', async () => {
    const docId = await importXlsxFile(asFile(await chartWorkbook()), () => {});
    const doc = mock.__getDoc(docId);
    const [, summary] = sheetNamed(doc, 'Summary');
    const [feedId, feed] = sheetNamed(doc, 'Chart Data');
    expect(feed.hidden).toBe(true);

    const charts = Object.values(summary.charts) as any[];
    expect(charts).toHaveLength(1);
    const chart = charts[0];
    expect(chart.type).toBe('stackedBar');
    expect(chart.title).toBe(CHART_TITLE);

    // Anchored on K20, which is past everything the sheet holds: the lines exist now.
    const rows = positions(summary.rows);
    const cols = positions(summary.columns);
    expect([rows.get(chart.anchorRow), cols.get(chart.anchorCol)]).toEqual([19, 10]);

    const feedRows = positions(feed.rows);
    const feedCols = positions(feed.columns);
    expect(chart.source.sheetId).toBe(feedId);
    expect(chart.source.seriesIn).toBe('rows');
    expect(feedRows.get(chart.source.labelLine)).toBe(2);
    expect(feedCols.get(chart.source.nameLine)).toBe(0);
    expect([feedCols.get(chart.source.valueStart), feedCols.get(chart.source.valueEnd)]).toEqual([1, 3]);

    // Series keyed by row id, in the chart's order, row 6 not among them.
    const inOrder = Object.entries(chart.series as Record<string, { index: number; color?: string }>)
      .sort((a, b) => a[1].index - b[1].index);
    expect(inOrder.map(([id]) => feedRows.get(id))).toEqual(CHART_ROWS.map(r => r - 1));
    expect(inOrder.map(([, s]) => s.index)).toEqual([1, 2, 3, 4]);
    expect(inOrder[3][1].color).toBe('#0f9d58');

    // The doughnut's sheet has no chart, and the document is one the schema accepts.
    expect('charts' in sheetNamed(doc, 'Pay')[1]).toBe(false);
    expect(validateDocument(doc)).toEqual([]);
  });

  it('imports the rest of the file when its chart cannot be read', async () => {
    const docId = await importXlsxFile(asFile(await chartWorkbook({ chart: 'not xml at all <' })), () => {});
    const doc = mock.__getDoc(docId);
    expect('charts' in sheetNamed(doc, 'Summary')[1]).toBe(false);
    expect(Object.keys(sheetNamed(doc, 'Month Data')[1].cells).length).toBeGreaterThan(10);
    expect(validateDocument(doc)).toEqual([]);
  });

  it('leaves out a chart pointing thousands of lines past its sheet', async () => {
    const far = chartXml({
      series: [{ order: 0, values: "'Chart Data'!$B$900000:$D$900000" }],
    });
    const docId = await importXlsxFile(asFile(await chartWorkbook({ chart: far })), () => {});
    const doc = mock.__getDoc(docId);
    expect('charts' in sheetNamed(doc, 'Summary')[1]).toBe(false);
    expect(Object.keys(sheetNamed(doc, 'Chart Data')[1].rows).length).toBeLessThan(100);
  });
});
