import {
  effectiveFrozenCount, applyFreezeCount, applyItemSize, SIZE_LIMITS, DEFAULT_ROW_HEIGHT,
  appendLinesChange, deleteLinesChange, deleteSheetChange,
} from './sheet-actions';

describe('effectiveFrozenCount', () => {
  const visible = ['a', 'b', 'c', 'd'];

  it('returns the stored count', () => {
    expect(effectiveFrozenCount(3, visible)).toBe(3);
  });

  it('is 0 when nothing is stored', () => {
    expect(effectiveFrozenCount(undefined, visible)).toBe(0);
  });

  it('clamps so at least one row/col stays scrollable', () => {
    expect(effectiveFrozenCount(99, visible)).toBe(3);
    expect(effectiveFrozenCount(4, visible)).toBe(3);
  });

  it('is 0 for an empty sheet', () => {
    expect(effectiveFrozenCount(2, [])).toBe(0);
  });

  it('never goes negative', () => {
    expect(effectiveFrozenCount(-5, visible)).toBe(0);
  });
});

describe('applyFreezeCount', () => {
  const makeDoc = () => ({
    sheets: {
      s1: {
        rows: { r1: { index: 1, frozen: true }, r2: { index: 2 }, r3: { index: 3 } },
        columns: { c1: { index: 1 }, c2: { index: 2 } },
      } as any,
    },
  });

  it('writes the count and clears legacy flags', () => {
    const doc = makeDoc();
    applyFreezeCount((fn, args) => fn(doc, ...args), 's1', 'row', 2);
    expect(doc.sheets.s1.frozenRows).toBe(2);
    expect(doc.sheets.s1.rows.r1.frozen).toBeUndefined();
  });

  it('deletes the field entirely when unfreezing', () => {
    const doc = makeDoc();
    applyFreezeCount((fn, args) => fn(doc, ...args), 's1', 'row', 2);
    applyFreezeCount((fn, args) => fn(doc, ...args), 's1', 'row', 0);
    expect('frozenRows' in doc.sheets.s1).toBe(false);
  });

  it('writes columns independently of rows', () => {
    const doc = makeDoc();
    applyFreezeCount((fn, args) => fn(doc, ...args), 's1', 'col', 1);
    expect(doc.sheets.s1.frozenCols).toBe(1);
    expect(doc.sheets.s1.frozenRows).toBeUndefined();
  });

  it('floors and clamps the stored count', () => {
    const doc = makeDoc();
    applyFreezeCount((fn, args) => fn(doc, ...args), 's1', 'row', 2.7);
    expect(doc.sheets.s1.frozenRows).toBe(2);
    applyFreezeCount((fn, args) => fn(doc, ...args), 's1', 'row', -3);
    expect('frozenRows' in doc.sheets.s1).toBe(false);
  });

  it('ignores an unknown sheet id', () => {
    const doc = makeDoc();
    expect(() => applyFreezeCount((fn, args) => fn(doc, ...args), 'nope', 'row', 1)).not.toThrow();
  });
});

describe('applyItemSize', () => {
  const makeDoc = () => ({
    sheets: {
      s1: {
        rows: { r1: { index: 1 }, r2: { index: 2 } },
        columns: { c1: { index: 1 } },
      } as any,
    },
  });
  const apply = (doc: any, kind: 'row' | 'col', ids: string[], size: number | null) =>
    applyItemSize((fn, args) => fn(doc, ...args), 's1', kind, ids, size);

  it('writes the height on every named row', () => {
    const doc = makeDoc();
    apply(doc, 'row', ['r1', 'r2'], 60);
    expect(doc.sheets.s1.rows.r1.height).toBe(60);
    expect(doc.sheets.s1.rows.r2.height).toBe(60);
  });

  it('writes width for columns, leaving rows alone', () => {
    const doc = makeDoc();
    apply(doc, 'col', ['c1'], 250);
    expect(doc.sheets.s1.columns.c1.width).toBe(250);
    expect(doc.sheets.s1.rows.r1.height).toBeUndefined();
  });

  it('clamps to the axis limits rather than storing an unrenderable size', () => {
    const doc = makeDoc();
    apply(doc, 'row', ['r1'], 1);
    expect(doc.sheets.s1.rows.r1.height).toBe(SIZE_LIMITS.row.min);
    apply(doc, 'row', ['r1'], 99_999);
    expect(doc.sheets.s1.rows.r1.height).toBe(SIZE_LIMITS.row.max);
  });

  // A `<tr>` height is a minimum and .datagrid-cell hard-codes 28px of content,
  // so anything below the default would render as the default — a stored value
  // the grid cannot show. This is what let a resize "apply" invisibly.
  it('never stores a row height below the rendered default', () => {
    expect(SIZE_LIMITS.row.min).toBe(DEFAULT_ROW_HEIGHT);
  });

  it('rounds a fractional size', () => {
    const doc = makeDoc();
    apply(doc, 'row', ['r1'], 60.6);
    expect(doc.sheets.s1.rows.r1.height).toBe(61);
  });

  it('deletes the stored size on null, restoring the default', () => {
    const doc = makeDoc();
    apply(doc, 'row', ['r1'], 60);
    apply(doc, 'row', ['r1'], null);
    expect('height' in doc.sheets.s1.rows.r1).toBe(false);
  });

  it('does nothing for an empty id list', () => {
    const doc = makeDoc();
    apply(doc, 'row', [], 60);
    expect(doc.sheets.s1.rows.r1.height).toBeUndefined();
  });

  it('skips ids the sheet does not have, without throwing', () => {
    const doc = makeDoc();
    expect(() => apply(doc, 'row', ['nope', 'r1'], 60)).not.toThrow();
    expect(doc.sheets.s1.rows.r1.height).toBe(60);
  });

  it('ignores an unknown sheet id', () => {
    const doc = makeDoc();
    expect(() =>
      applyItemSize((fn, args) => fn(doc, ...args), 'nope', 'row', ['r1'], 60)
    ).not.toThrow();
  });
});

describe('deleteLinesChange', () => {
  /** As the worker runs it: rebuilt from source, so a closure would fail here. */
  const run = new Function('return ' + deleteLinesChange.toString())() as typeof deleteLinesChange;

  const range = (r0: string, r1: string, c0 = 'c1', c1 = 'c1') =>
    ({ rangeRowStart: r0, rangeRowEnd: r1, rangeColStart: c0, rangeColEnd: c1 });
  const rows = ['r1', 'r2', 'r3', 'r4', 'r5'];
  const makeDoc = () => ({
    sheets: {
      s1: {
        rows: Object.fromEntries(rows.map((id, i) => [id, { index: i + 1 }])),
        columns: { c1: { index: 1 }, c2: { index: 2 } },
        cells: { 'r1:c1': { value: 'a' }, 'r2:c1': { value: 'b' }, 'r3:c2': { value: 'c' } },
        formats: {
          f1: { index: 1, ...range('r2', 'r4'), format: { bold: true } },
          f2: { index: 2, ...range('r3', 'r3'), format: { italic: true } },
        },
        conditionalFormats: {
          k1: { index: 1, conditionType: 'isEmpty', format: {}, ranges: { a: range('r1', 'r3'), b: range('r3', 'r3') } },
          k2: { index: 2, conditionType: 'isEmpty', format: {}, ranges: { a: range('r3', 'r3') } },
        },
        dataValidations: {
          v1: { index: 1, ranges: { a: range('r1', 'r3', 'c2', 'c2') }, source: { sheetId: 's2', ...range('h1', 'h2', 'k1', 'k1') } },
        },
      } as any,
      s2: {
        rows: { h1: { index: 1 }, h2: { index: 2 } },
        columns: { k1: { index: 1 } },
        cells: {},
        dataValidations: {
          // Choices on s1: the deletion moves them.
          w1: { index: 1, ranges: { a: range('h1', 'h2', 'k1', 'k1') }, source: { sheetId: 's1', ...range('r3', 'r5') } },
          // Choices wholly on deleted lines: the rule goes.
          w2: { index: 2, ranges: { a: range('h1', 'h1', 'k1', 'k1') }, source: { sheetId: 's1', ...range('r3', 'r3') } },
        },
      } as any,
    },
  });

  it('deletes the lines and their cells, and applies the formula rewrites', () => {
    const doc = makeDoc();
    run(doc, 's1', 'row', { 'r1:c1': '=B1' }, ['r2'], rows);
    expect(doc.sheets.s1.rows.r2).toBeUndefined();
    expect(doc.sheets.s1.cells['r2:c1']).toBeUndefined();
    expect(doc.sheets.s1.cells['r1:c1'].value).toBe('=B1');
  });

  it('moves a range endpoint on a deleted line inward, and drops what is left empty', () => {
    const doc = makeDoc();
    run(doc, 's1', 'row', {}, ['r3'], rows);
    const s1 = doc.sheets.s1;
    expect(s1.formats.f1).toMatchObject(range('r2', 'r4'));      // interior line: untouched
    expect(s1.formats.f2).toBeUndefined();                      // only r3: gone
    expect(s1.conditionalFormats.k1.ranges.a).toMatchObject(range('r1', 'r2')); // end moved up
    expect(s1.conditionalFormats.k1.ranges.b).toBeUndefined();
    expect(s1.conditionalFormats.k2).toBeUndefined();           // no range left
    expect(s1.dataValidations.v1.ranges.a).toMatchObject(range('r1', 'r2', 'c2', 'c2'));
  });

  it('repairs dropdowns on other sheets whose choices are on the deleted lines', () => {
    const doc = makeDoc();
    run(doc, 's1', 'row', {}, ['r3'], rows);
    const s2 = doc.sheets.s2.dataValidations;
    expect(s2.w1.source).toMatchObject({ sheetId: 's1', ...range('r4', 'r5') }); // start moved down
    expect(s2.w2).toBeUndefined();
    // A rule's own ranges on another sheet are not the deleted sheet's business.
    expect(s2.w1.ranges.a).toMatchObject(range('h1', 'h2', 'k1', 'k1'));
  });

  it('drops a dropdown whose cells are all deleted', () => {
    const doc = makeDoc();
    run(doc, 's1', 'row', {}, ['r1', 'r2', 'r3'], rows);
    expect(doc.sheets.s1.dataValidations.v1).toBeUndefined();
  });

  it('works on columns the same way', () => {
    const doc = makeDoc();
    run(doc, 's1', 'col', {}, ['c2'], ['c1', 'c2']);
    expect(doc.sheets.s1.columns.c2).toBeUndefined();
    expect(doc.sheets.s1.cells['r3:c2']).toBeUndefined();
    expect(doc.sheets.s1.dataValidations.v1).toBeUndefined();   // it lived in column 2
    expect(doc.sheets.s1.formats.f1).toBeDefined();             // column 1 only
  });

  it('ignores an unknown sheet id', () => {
    const doc = makeDoc();
    expect(() => run(doc, 'nope', 'row', {}, ['r1'], rows)).not.toThrow();
  });
});

describe('deleteLinesChange: charts', () => {
  const run = new Function('return ' + deleteLinesChange.toString())() as typeof deleteLinesChange;
  const rows = ['r1', 'r2', 'r3', 'r4', 'r5'];
  const cols = ['c1', 'c2', 'c3', 'c4'];
  /** Data on s1 (labels in row 1, names in column 1); the charts are on s2 and s1. */
  const makeDoc = () => ({
    sheets: {
      s1: {
        rows: Object.fromEntries(rows.map((id, i) => [id, { index: i + 1 }])),
        columns: Object.fromEntries(cols.map((id, i) => [id, { index: i + 1 }])),
        cells: {},
        charts: {
          // Shown on r5:c4 of the sheet it reads.
          own: {
            type: 'stackedBar', anchorRow: 'r5', anchorCol: 'c4',
            source: { sheetId: 's1', seriesIn: 'rows', labelLine: 'r1', nameLine: 'c1', valueStart: 'c2', valueEnd: 'c3' },
            series: { r2: { index: 1 }, r3: { index: 2 } },
          },
        },
      } as any,
      s2: {
        rows: { h1: { index: 1 } },
        columns: { k1: { index: 1 } },
        cells: {},
        charts: {
          byRows: {
            type: 'stackedBar', anchorRow: 'h1', anchorCol: 'k1',
            source: { sheetId: 's1', seriesIn: 'rows', labelLine: 'r1', nameLine: 'c1', valueStart: 'c2', valueEnd: 'c4' },
            series: { r2: { index: 2, color: '#112233' }, r3: { index: 1 }, r5: { index: 3 } },
          },
          byCols: {
            type: 'stackedBar', anchorRow: 'h1', anchorCol: 'k1',
            source: { sheetId: 's1', seriesIn: 'columns', labelLine: 'c1', nameLine: 'r1', valueStart: 'r2', valueEnd: 'r4' },
            series: { c2: { index: 1 }, c3: { index: 2 } },
          },
        },
      } as any,
    },
  });

  it('drops the series on deleted rows and keeps the others as they were', () => {
    const doc = makeDoc();
    run(doc, 's1', 'row', {}, ['r3'], rows);
    const chart = doc.sheets.s2.charts.byRows;
    expect(chart.series).toEqual({ r2: { index: 2, color: '#112233' }, r5: { index: 3 } });
    expect(chart.source).toEqual({ sheetId: 's1', seriesIn: 'rows', labelLine: 'r1', nameLine: 'c1', valueStart: 'c2', valueEnd: 'c4' });
  });

  it('pulls the value span off deleted lines, for a chart whose values run that way', () => {
    const doc = makeDoc();
    // Rows are the bars of the by-columns chart: its span r2..r4 loses both ends.
    run(doc, 's1', 'row', {}, ['r2', 'r4'], rows);
    expect(doc.sheets.s2.charts.byCols.source).toMatchObject({ valueStart: 'r3', valueEnd: 'r3' });
    expect(doc.sheets.s2.charts.byCols.series).toEqual({ c2: { index: 1 }, c3: { index: 2 } });
    // Columns are the bars of the by-rows chart.
    const doc2 = makeDoc();
    run(doc2, 's1', 'col', {}, ['c4'], cols);
    expect(doc2.sheets.s2.charts.byRows.source).toMatchObject({ valueStart: 'c2', valueEnd: 'c3' });
  });

  it('forgets a deleted label or name line, and keeps the chart', () => {
    const doc = makeDoc();
    run(doc, 's1', 'row', {}, ['r1'], rows);
    expect('labelLine' in doc.sheets.s2.charts.byRows.source).toBe(false);   // row 1 labelled its bars
    expect('nameLine' in doc.sheets.s2.charts.byCols.source).toBe(false);    // and named the other's series
    expect(Object.keys(doc.sheets.s2.charts.byRows.series)).toEqual(['r2', 'r3', 'r5']);
    const doc2 = makeDoc();
    run(doc2, 's1', 'col', {}, ['c1'], cols);
    expect('nameLine' in doc2.sheets.s2.charts.byRows.source).toBe(false);
    expect('labelLine' in doc2.sheets.s2.charts.byCols.source).toBe(false);
  });

  it('removes a chart left with no series, or with no values', () => {
    const doc = makeDoc();
    run(doc, 's1', 'row', {}, ['r2', 'r3', 'r5'], rows);
    expect(doc.sheets.s2.charts.byRows).toBeUndefined();
    expect(doc.sheets.s2.charts.byCols).toBeDefined();          // r4 is still a bar
    const doc2 = makeDoc();
    run(doc2, 's1', 'col', {}, ['c2', 'c3'], cols);
    expect(doc2.sheets.s1.charts).toBeUndefined();               // its only values were c2..c3: the map goes too
    expect(doc2.sheets.s2.charts.byCols).toBeUndefined();        // both its series
    expect(doc2.sheets.s2.charts.byRows.source).toMatchObject({ valueStart: 'c4', valueEnd: 'c4' });
  });

  it('moves a chart shown on a deleted line to the nearest line that stays', () => {
    const doc = makeDoc();
    run(doc, 's1', 'row', {}, ['r5'], rows);          // the last row: back to r4
    expect(doc.sheets.s1.charts.own).toMatchObject({ anchorRow: 'r4', anchorCol: 'c4' });
    const doc2 = makeDoc();
    run(doc2, 's1', 'col', {}, ['c4'], cols);         // likewise for columns
    expect(doc2.sheets.s1.charts.own).toMatchObject({ anchorRow: 'r5', anchorCol: 'c3' });
    const doc3 = makeDoc();
    doc3.sheets.s1.charts.own.anchorRow = 'r4';
    run(doc3, 's1', 'row', {}, ['r4'], rows);         // a middle row: on to the next
    expect(doc3.sheets.s1.charts.own.anchorRow).toBe('r5');
  });

  it('leaves alone a chart that neither reads the sheet nor is on it', () => {
    const doc = makeDoc();
    doc.sheets.s2.charts.byRows.source.sheetId = 's2';
    const before = JSON.stringify(doc.sheets.s2.charts.byRows);
    run(doc, 's1', 'row', {}, ['r2', 'r3', 'r5'], rows);
    expect(JSON.stringify(doc.sheets.s2.charts.byRows)).toBe(before);
  });
});

describe('deleteSheetChange', () => {
  const run = new Function('return ' + deleteSheetChange.toString())() as typeof deleteSheetChange;
  const chart = (sheetId: string) => ({
    type: 'stackedBar', anchorRow: 'r1', anchorCol: 'c1',
    source: { sheetId, seriesIn: 'rows', valueStart: 'c1', valueEnd: 'c1' },
    series: { r1: { index: 1 } },
  });

  it('deletes the sheet, and marks the formulas that named it', () => {
    const doc: any = {
      sheets: {
        s1: { cells: { 'r1:c1': { value: '=S{s2}R{a}C{b}+S{s3}R{a}C{b}' }, 'r2:c1': { value: 'plain' } } },
        s2: { cells: {} },
        s3: { cells: {} },
      },
    };
    run(doc, 's2');
    expect(Object.keys(doc.sheets)).toEqual(['s1', 's3']);
    expect(doc.sheets.s1.cells['r1:c1'].value).toBe('=S{#REF!}R{a}C{b}+S{s3}R{a}C{b}');
    expect(doc.sheets.s1.cells['r2:c1'].value).toBe('plain');
  });

  it('removes the charts on other sheets that read the deleted one, and only those', () => {
    const doc: any = {
      sheets: {
        s1: { cells: {}, charts: { a: chart('s2'), b: chart('s1') } },
        s2: { cells: {}, charts: { c: chart('s2') } },
        s3: { cells: {}, charts: { d: chart('s2') } },
      },
    };
    run(doc, 's2');
    expect(Object.keys(doc.sheets.s1.charts)).toEqual(['b']);
    expect('charts' in doc.sheets.s3).toBe(false);       // its only chart: the map goes too
  });
});

describe('appendLinesChange', () => {
  // As the worker runs it: from its text alone.
  const run = new Function('return ' + appendLinesChange.toString())() as typeof appendLinesChange;

  it('adds rows and columns after the last ones', () => {
    const doc: any = { sheets: { s1: {
      rows: { a: { index: 1 }, b: { index: 7.5 } }, columns: { c: { index: 2, name: 'Date' } }, cells: {},
    } } };
    run(doc, 's1', ['x', 'y'], ['z']);
    expect(doc.sheets.s1.rows).toEqual({ a: { index: 1 }, b: { index: 7.5 }, x: { index: 8.5 }, y: { index: 9.5 } });
    expect(doc.sheets.s1.columns).toEqual({ c: { index: 2, name: 'Date' }, z: { index: 3, name: '' } });
  });

  it('does nothing when the sheet was deleted meanwhile', () => {
    const doc: any = { sheets: {} };
    run(doc, 'gone', ['x'], ['y']);
    expect(doc).toEqual({ sheets: {} });
  });
});
