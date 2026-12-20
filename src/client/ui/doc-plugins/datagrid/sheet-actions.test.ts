import {
  effectiveFrozenCount, applyFreezeCount, applyItemSize, SIZE_LIMITS, DEFAULT_ROW_HEIGHT,
  deleteLinesChange,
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
