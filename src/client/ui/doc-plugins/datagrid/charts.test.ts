import {
  parseChartRange, formatChartRange, flipChartSource, formatAnchor, parseAnchor, shapeOf, NEW_CHART_SHAPE,
  seriesOrder, nextSeries, seriesFill, chartCellCount, CHART_MAX_CELLS,
  axisTicks, layoutStackedBars, formatChartValue, formatAxisTick,
  createChartChange, setChartTitleChange, setChartAnchorChange, setChartDataChange, deleteChartChange,
  type ChartData,
} from './charts';
import { colIndexToLetter } from './helpers';

// The Data sheet: 8 rows × 6 columns. The Summary sheet holds the chart.
const dataLines = {
  rowIds: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8'],
  colIds: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'],
};
const summaryLines = { rowIds: ['x1', 'x2', 'x3'], colIds: ['y1', 'y2', 'y3'] };
const names: Record<string, string> = { data: 'Month Data', sum: 'Summary' };
const sheetName = (id: string) => names[id];
const lookupSheetId = (name: string) => Object.keys(names).find(id => names[id].toLowerCase() === name.toLowerCase());
const lookupLines = (id: string) => (id === 'data' ? dataLines : id === 'sum' ? summaryLines : undefined);

const parse = (text: string, shape = NEW_CHART_SHAPE, current = 'sum') =>
  parseChartRange(text, shape, current, lookupSheetId, lookupLines);

describe('parseChartRange', () => {
  it('reads headed rows: the first row is the labels, the first column the names', () => {
    expect(parse("'Month Data'!A2:D5")).toEqual({
      source: { sheetId: 'data', seriesIn: 'rows', labelLine: 'r2', nameLine: 'c1', valueStart: 'c2', valueEnd: 'c4' },
      seriesLines: ['r3', 'r4', 'r5'],
    });
  });

  it('takes several parts on one sheet, leaving out the rows between them', () => {
    // As a Google chart that skips a row: rows 2–4 and 6, never 5.
    const parsed = parse("'Month Data'!A2:D4, A6:D6");
    expect(parsed?.seriesLines).toEqual(['r3', 'r4', 'r6']);
    expect(parsed?.source.labelLine).toBe('r2');
    // A later part may repeat the sheet, and the parts may come in any order.
    expect(parse("'Month Data'!A6:D6, 'Month Data'!A2:D4")).toEqual(parsed);
  });

  it('reads a range with no prefix on the current sheet', () => {
    expect(parse('A1:C3', NEW_CHART_SHAPE, 'sum')?.source.sheetId).toBe('sum');
  });

  it('reads the range the way the chart already reads its cells', () => {
    // No label row, no name column: every row is a series, every column a bar.
    expect(parse("'Month Data'!B3:D4", { seriesIn: 'rows', hasLabels: false, hasNames: false })).toEqual({
      source: { sheetId: 'data', seriesIn: 'rows', valueStart: 'c2', valueEnd: 'c4' },
      seriesLines: ['r3', 'r4'],
    });
  });

  it('reads series in columns with the axes swapped', () => {
    // Column A holds the bars' labels, row 2 the series' names.
    expect(parse("'Month Data'!A2:C6", { seriesIn: 'columns', hasLabels: true, hasNames: true })).toEqual({
      source: { sheetId: 'data', seriesIn: 'columns', labelLine: 'c1', nameLine: 'r2', valueStart: 'r3', valueEnd: 'r6' },
      seriesLines: ['c2', 'c3'],
    });
  });

  it('refuses what is not a chart\'s worth of cells', () => {
    for (const bad of [
      '', 'nonsense', "'Month Data'!", 'Nowhere!A1:C3',
      "'Month Data'!A2:D2",          // a label row and no series
      "'Month Data'!A2:A5",          // a name column and no values
      "'Month Data'!A2:D4, A6:E6",   // parts over different columns
      "'Month Data'!A2:D4, Summary!A1:D1", // parts on two sheets
      "'Month Data'!A2:D9",          // past the sheet's last row
      "'Month Data'!A2:G5",          // past its last column
    ]) {
      expect(parse(bad)).toBeNull();
    }
  });

  it('refuses a range naming more lines than a chart may read', () => {
    expect(parse(`'Month Data'!A1:B${CHART_MAX_CELLS + 5}`)).toBeNull();
  });

  it('refuses a rectangle of more cells than a chart may read, though each side fits', () => {
    const side = Math.ceil(Math.sqrt(CHART_MAX_CELLS)) + 2;
    const big = {
      rowIds: Array.from({ length: side }, (_, i) => `r${i}`),
      colIds: Array.from({ length: side }, (_, i) => `c${i}`),
    };
    const read = (rows: number) => parseChartRange(
      `A1:${colIndexToLetter(side - 1)}${rows}`, NEW_CHART_SHAPE, 'big', () => 'big', () => big,
    );
    expect(read(side)).toBeNull();
    expect(read(3)).not.toBeNull();
  });
});

describe('formatChartRange', () => {
  const source = { sheetId: 'data', seriesIn: 'rows' as const, labelLine: 'r2', nameLine: 'c1', valueStart: 'c2', valueEnd: 'c4' };

  it('writes the lines in sheet order, joining neighbours and leaving the gaps', () => {
    // Stacking order r6, r3, r4 — the text is about which cells, not their order.
    expect(formatChartRange(source, ['r6', 'r3', 'r4'], sheetName, lookupLines)).toBe("'Month Data'!A2:D4, A6:D6");
  });

  it('round-trips through parseChartRange', () => {
    const text = formatChartRange(source, ['r3', 'r4', 'r6'], sheetName, lookupLines);
    expect(parse(text, shapeOf(source))).toEqual({ source, seriesLines: ['r3', 'r4', 'r6'] });
    const columns = { sheetId: 'data', seriesIn: 'columns' as const, labelLine: 'c1', nameLine: 'r2', valueStart: 'r3', valueEnd: 'r6' };
    const colText = formatChartRange(columns, ['c2', 'c3', 'c5'], sheetName, lookupLines);
    expect(colText).toBe("'Month Data'!A2:C6, E2:E6");
    expect(parse(colText, shapeOf(columns))).toEqual({ source: columns, seriesLines: ['c2', 'c3', 'c5'] });
  });

  it('writes a chart with no headers as just its values', () => {
    const bare = { sheetId: 'data', seriesIn: 'rows' as const, valueStart: 'c2', valueEnd: 'c4' };
    expect(formatChartRange(bare, ['r3'], sheetName, lookupLines)).toBe("'Month Data'!B3:D3");
  });

  it('says ? when the sheet, the values or every line is gone', () => {
    expect(formatChartRange({ ...source, sheetId: 'gone' }, ['r3'], sheetName, lookupLines)).toBe('?');
    expect(formatChartRange({ ...source, valueEnd: 'zz' }, ['r3'], sheetName, lookupLines)).toBe('?');
    expect(formatChartRange({ ...source, labelLine: undefined } as any, ['zz'], sheetName, lookupLines)).toBe('?');
    // One series gone: the rest is still described.
    expect(formatChartRange(source, ['r3', 'zz'], sheetName, lookupLines)).toBe("'Month Data'!A2:D3");
  });
});

describe('flipChartSource', () => {
  const source = { sheetId: 'data', seriesIn: 'rows' as const, labelLine: 'r2', nameLine: 'c1', valueStart: 'c2', valueEnd: 'c4' };

  it('reads the same rectangle with the series in columns, headers staying headers', () => {
    // A2:D6 minus row 5. Turned: columns B–D are the series, named by row 2;
    // column A labels the bars, which are rows 3–6 — the skipped row among them.
    expect(flipChartSource(source, ['r3', 'r4', 'r6'], lookupLines)).toEqual({
      source: { sheetId: 'data', seriesIn: 'columns', labelLine: 'c1', nameLine: 'r2', valueStart: 'r3', valueEnd: 'r6' },
      seriesLines: ['c2', 'c3', 'c4'],
    });
  });

  it('turns back to rows', () => {
    const turned = flipChartSource(source, ['r3', 'r4', 'r5', 'r6'], lookupLines)!;
    expect(flipChartSource(turned.source, turned.seriesLines, lookupLines)).toEqual({
      source, seriesLines: ['r3', 'r4', 'r5', 'r6'],
    });
  });

  it('keeps a chart without headers without them', () => {
    const bare = { sheetId: 'data', seriesIn: 'rows' as const, valueStart: 'c2', valueEnd: 'c3' };
    expect(flipChartSource(bare, ['r3', 'r4'], lookupLines)).toEqual({
      source: { sheetId: 'data', seriesIn: 'columns', valueStart: 'r3', valueEnd: 'r4' },
      seriesLines: ['c2', 'c3'],
    });
  });

  it('gives up when the cells are gone', () => {
    expect(flipChartSource({ ...source, sheetId: 'gone' }, ['r3'], lookupLines)).toBeNull();
    expect(flipChartSource({ ...source, valueEnd: 'zz' }, ['r3'], lookupLines)).toBeNull();
    expect(flipChartSource({ ...source, labelLine: undefined } as any, ['zz'], lookupLines)).toBeNull();
  });
});

describe('anchor', () => {
  it('formats and parses the cell a chart is shown on', () => {
    expect(formatAnchor({ anchorRow: 'x2', anchorCol: 'y3' }, summaryLines.rowIds, summaryLines.colIds)).toBe('C2');
    expect(formatAnchor({ anchorRow: 'gone', anchorCol: 'y3' }, summaryLines.rowIds, summaryLines.colIds)).toBe('?');
    expect(parseAnchor('c2', summaryLines.rowIds, summaryLines.colIds)).toEqual({ anchorRow: 'x2', anchorCol: 'y3' });
    expect(parseAnchor('B1:C3', summaryLines.rowIds, summaryLines.colIds)).toEqual({ anchorRow: 'x1', anchorCol: 'y2' });
    expect(parseAnchor('D1', summaryLines.rowIds, summaryLines.colIds)).toBeNull();
    expect(parseAnchor('Summary!A1', summaryLines.rowIds, summaryLines.colIds)).toBeNull();
  });
});

describe('series', () => {
  it('orders by index, not by key or sheet position', () => {
    expect(seriesOrder({ r3: { index: 5 }, r9: { index: 1 }, r4: { index: 2.5 } })).toEqual(['r9', 'r4', 'r3']);
    expect(seriesOrder({ b: { index: 1 }, a: { index: 1 } })).toEqual(['a', 'b']);
    expect(seriesOrder(undefined)).toEqual([]);
  });

  it('keeps the place and colour of a series that stays, and appends the new ones', () => {
    const existing = { r6: { index: 1, color: '#112233' }, r3: { index: 2 }, r4: { index: 3 } };
    // r4 leaves, r5 and r7 arrive.
    const next = nextSeries(existing, ['r3', 'r5', 'r6', 'r7']);
    expect(next).toEqual({ r6: { index: 1, color: '#112233' }, r3: { index: 2 }, r5: { index: 3 }, r7: { index: 4 } });
    expect(seriesOrder(next)).toEqual(['r6', 'r3', 'r5', 'r7']);
    expect(nextSeries(undefined, ['a', 'b'])).toEqual({ a: { index: 1 }, b: { index: 2 } });
  });

  it('fills from the stored colour, then the palette, then lighter rounds of it', () => {
    expect(seriesFill(0, '#4285f4')).toBe('#4285f4');
    expect(seriesFill(0, undefined)).toBe('var(--chart-series-1)');
    expect(seriesFill(7, undefined)).toBe('var(--chart-series-8)');
    expect(seriesFill(8, undefined)).toMatch(/^color-mix\(in oklab, var\(--chart-series-1\) 70%/);
    expect(seriesFill(17, undefined)).toMatch(/var\(--chart-series-2\) 40%/);
    // However many series, the mix never fades into the surface.
    expect(seriesFill(80, undefined)).toMatch(/ 25%/);
  });

  it('counts the cells a chart reads', () => {
    const chart = {
      source: { sheetId: 'data', seriesIn: 'rows' as const, valueStart: 'c2', valueEnd: 'c4' },
      series: { r3: { index: 1 }, r4: { index: 2 } },
    };
    expect(chartCellCount(chart, dataLines)).toBe(3 * 4); // (2 series + labels) × (3 values + names)
    expect(chartCellCount({ ...chart, source: { ...chart.source, valueEnd: 'gone' } }, dataLines)).toBeNull();
  });
});

describe('axisTicks', () => {
  it('ends on a round tick at or past the largest value', () => {
    expect(axisTicks(0, 7)).toEqual([0, 2, 4, 6, 8]);
    expect(axisTicks(0, 5300)).toEqual([0, 2000, 4000, 6000]);
    expect(axisTicks(0, 100)).toEqual([0, 20, 40, 60, 80, 100]);
  });

  it('reaches below zero for negative stacks, and always includes zero', () => {
    expect(axisTicks(-120, 480)).toEqual([-200, 0, 200, 400, 600]);
    expect(axisTicks(-30, -10)).toEqual([-30, -20, -10, 0]);
    expect(axisTicks(20, 50)).toContain(0);
  });

  it('keeps small steps exact', () => {
    expect(axisTicks(0, 0.7)).toEqual([0, 0.2, 0.4, 0.6, 0.8]);
  });

  it('gives an empty chart a scale all the same', () => {
    expect(axisTicks(0, 0)).toEqual([0, 1]);
    expect(axisTicks(NaN, NaN)).toEqual([0, 1]);
  });
});

describe('layoutStackedBars', () => {
  const data: ChartData = {
    labels: ['Jan', 'Feb', 'Mar'],
    series: [
      { id: 'r3', name: 'Rent', values: [1000, 1000, null] },
      { id: 'r4', name: 'Food', values: [300, -50, null] },
      { id: 'r5', name: 'Fun', values: [0, 200, null] },
    ],
  };

  it('stacks positive values right of zero in series order', () => {
    const { bars } = layoutStackedBars(data);
    expect(bars[0].segments).toEqual([
      { series: 0, value: 1000, from: 0, to: 1000 },
      { series: 1, value: 300, from: 1000, to: 1300 },
    ]); // the zero draws nothing
    expect(bars[0].total).toBe(1300);
  });

  it('stacks a negative value left of zero, and totals the bar net', () => {
    const { bars } = layoutStackedBars(data);
    expect(bars[1].segments).toEqual([
      { series: 0, value: 1000, from: 0, to: 1000 },
      { series: 1, value: -50, from: -50, to: 0 },
      { series: 2, value: 200, from: 1000, to: 1200 },
    ]);
    expect(bars[1].total).toBe(1150);
  });

  it('draws nothing for a bar with no numbers, and says it has no total', () => {
    const { bars } = layoutStackedBars(data);
    expect(bars[2]).toEqual({ segments: [], total: null });
  });

  it('ends the axis on a round value past the longest stack', () => {
    const layout = layoutStackedBars({ labels: ['a'], series: [{ id: 'r1', name: null, values: [1300] }] });
    expect([layout.min, layout.max]).toEqual([0, 1500]);
    expect(layout.ticks).toEqual([0, 500, 1000, 1500]);
  });

  it('gives a short negative side only the room it needs', () => {
    // A refund of 50 against stacks of 1,300: no gridline at -500 for it.
    const layout = layoutStackedBars(data);
    expect([layout.min, layout.max]).toEqual([-50, 1500]);
    expect(layout.ticks).toEqual([0, 500, 1000, 1500]);
  });

  it('gives a long negative side a round end too', () => {
    const layout = layoutStackedBars({
      labels: ['a', 'b'],
      series: [{ id: 'r1', name: null, values: [1300, -400] }],
    });
    expect([layout.min, layout.max]).toEqual([-500, 1500]);
    expect(layout.ticks).toEqual([-500, 0, 500, 1000, 1500]);
  });

  it('does the same the other way round, for a chart of mostly negative values', () => {
    const layout = layoutStackedBars({
      labels: ['a', 'b'],
      series: [{ id: 'r1', name: null, values: [-1300, 50] }],
    });
    expect([layout.min, layout.max]).toEqual([-1500, 50]);
    expect(layout.ticks).toEqual([-1500, -1000, -500, 0]);
  });
});

describe('number text', () => {
  it('groups thousands and keeps at most two decimals', () => {
    expect(formatChartValue(1234.567)).toBe('1,234.57');
    expect(formatChartValue(-50)).toBe('-50');
  });

  it('writes axis ticks in full below 10,000 and compact from there', () => {
    expect(formatAxisTick(2000, 6000)).toBe('2,000');
    expect(formatAxisTick(20000, 60000)).toBe('20K');
    expect(formatAxisTick(0, 60000)).toBe('0');
  });
});

describe('chart changes, as the worker runs them (rebuilt from source)', () => {
  const rebuild = <T extends Function>(fn: T): T => new Function('return ' + fn.toString())() as T;
  const create = rebuild(createChartChange);
  const setTitle = rebuild(setChartTitleChange);
  const setAnchor = rebuild(setChartAnchorChange);
  const setData = rebuild(setChartDataChange);
  const remove = rebuild(deleteChartChange);

  const chart = () => ({
    type: 'stackedBar' as const, title: 'Months', anchorRow: 'x1', anchorCol: 'y1',
    source: { sheetId: 'data', seriesIn: 'rows' as const, labelLine: 'r2', nameLine: 'c1', valueStart: 'c2', valueEnd: 'c4' },
    series: { r3: { index: 1, color: '#112233' }, r4: { index: 2 } } as Record<string, { index: number; color?: string }>,
  });
  const makeDoc = (): any => ({ sheets: { sum: {}, data: {} } });

  it('creates a chart, and the sheet\'s chart map with it', () => {
    const doc = makeDoc();
    create(doc, 'sum', 'ch1', chart());
    expect(doc.sheets.sum.charts.ch1).toEqual(chart());
    expect(() => create(doc, 'nope', 'ch2', chart())).not.toThrow();
  });

  it('sets and removes the title', () => {
    const doc = makeDoc();
    create(doc, 'sum', 'ch1', chart());
    setTitle(doc, 'sum', 'ch1', 'Spending');
    expect(doc.sheets.sum.charts.ch1.title).toBe('Spending');
    setTitle(doc, 'sum', 'ch1', '');
    expect(doc.sheets.sum.charts.ch1).not.toHaveProperty('title');
    expect(() => setTitle(doc, 'sum', 'gone', 'x')).not.toThrow();
  });

  it('moves the anchor', () => {
    const doc = makeDoc();
    create(doc, 'sum', 'ch1', chart());
    setAnchor(doc, 'sum', 'ch1', 'x3', 'y2');
    expect(doc.sheets.sum.charts.ch1).toMatchObject({ anchorRow: 'x3', anchorCol: 'y2' });
  });

  it('repoints the data, writing only what differs', () => {
    const doc = makeDoc();
    create(doc, 'sum', 'ch1', chart());
    const kept = doc.sheets.sum.charts.ch1.series.r3;
    setData(doc, 'sum', 'ch1',
      { sheetId: 'data', seriesIn: 'rows', nameLine: 'c1', valueStart: 'c2', valueEnd: 'c5' },
      { r3: { index: 1, color: '#112233' }, r5: { index: 2 } });
    const after = doc.sheets.sum.charts.ch1;
    expect(after.source).toEqual({ sheetId: 'data', seriesIn: 'rows', nameLine: 'c1', valueStart: 'c2', valueEnd: 'c5' });
    expect(after.series).toEqual({ r3: { index: 1, color: '#112233' }, r5: { index: 2 } });
    // The series that stayed is the same object: it was not replaced.
    expect(after.series.r3).toBe(kept);
    // A colour can be dropped, and an index moved.
    setData(doc, 'sum', 'ch1', after.source, { r3: { index: 4 }, r5: { index: 2 } });
    expect(doc.sheets.sum.charts.ch1.series.r3).toEqual({ index: 4 });
  });

  it('deletes a chart, and the map when it was the last', () => {
    const doc = makeDoc();
    create(doc, 'sum', 'ch1', chart());
    create(doc, 'sum', 'ch2', chart());
    remove(doc, 'sum', 'ch1');
    expect(Object.keys(doc.sheets.sum.charts)).toEqual(['ch2']);
    remove(doc, 'sum', 'ch2');
    expect(doc.sheets.sum).not.toHaveProperty('charts');
    expect(() => remove(doc, 'sum', 'ch2')).not.toThrow();
  });
});
