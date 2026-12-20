import {
  parseA1Range, parseA1Ranges, formatA1Range, formatA1Ranges, splitSheetRef, quoteSheetName,
  parseSourceRef, formatSourceRef, ruleForCell, listChoices, matchChoice, MAX_CHOICES,
  createDropdownChange, setDropdownFieldChange, deleteDropdownChange,
} from './data-validation';

const rows = ['r1', 'r2', 'r3', 'r4'];
const cols = ['c1', 'c2', 'c3'];

describe('parseA1Range', () => {
  it('reads a range, a single cell and absolute forms', () => {
    expect(parseA1Range('A2:B4')).toEqual({ r0: 1, r1: 3, c0: 0, c1: 1 });
    expect(parseA1Range('C3')).toEqual({ r0: 2, r1: 2, c0: 2, c1: 2 });
    expect(parseA1Range('$A$2:$A$1000')).toEqual({ r0: 1, r1: 999, c0: 0, c1: 0 });
    expect(parseA1Range(' b1 ')).toEqual({ r0: 0, r1: 0, c0: 1, c1: 1 });
  });

  it('turns a reversed range round', () => {
    expect(parseA1Range('B4:A2')).toEqual({ r0: 1, r1: 3, c0: 0, c1: 1 });
  });

  it('refuses what is not a range', () => {
    for (const bad of ['', 'A', '2', 'A0', 'A:A', 'A1:', 'A1:B', 'SUM(A1)', 'A1 B2']) {
      expect(parseA1Range(bad)).toBeNull();
    }
  });
});

describe('parseA1Ranges / formatA1Ranges', () => {
  let n = 0;
  const mint = () => `g${++n}`;
  beforeEach(() => { n = 0; });

  it('maps comma-separated ranges onto ids', () => {
    expect(parseA1Ranges('A1:A2, C3', rows, cols, mint)).toEqual({
      g1: { rangeRowStart: 'r1', rangeRowEnd: 'r2', rangeColStart: 'c1', rangeColEnd: 'c1' },
      g2: { rangeRowStart: 'r3', rangeRowEnd: 'r3', rangeColStart: 'c3', rangeColEnd: 'c3' },
    });
  });

  it('is null when any part is bad or past the sheet', () => {
    expect(parseA1Ranges('', rows, cols)).toBeNull();
    expect(parseA1Ranges('A1, nope', rows, cols)).toBeNull();
    expect(parseA1Ranges('A1:A5', rows, cols)).toBeNull(); // 4 rows
    expect(parseA1Ranges('D1', rows, cols)).toBeNull();    // 3 columns
  });

  it('formats back, single cells without a colon, and ? for a missing id', () => {
    const ranges = parseA1Ranges('A1:B2, C4', rows, cols, mint)!;
    expect(formatA1Ranges(ranges, rows, cols)).toBe('A1:B2, C4');
    expect(formatA1Range({ rangeRowStart: 'gone', rangeRowEnd: 'r1', rangeColStart: 'c1', rangeColEnd: 'c1' }, rows, cols)).toBe('?');
  });
});

describe('splitSheetRef / quoteSheetName', () => {
  it('splits plain and quoted sheet names', () => {
    expect(splitSheetRef('CategoryHelper!$A$2:$A$1000')).toEqual({ sheetName: 'CategoryHelper', ref: '$A$2:$A$1000' });
    expect(splitSheetRef("'Phils Paychecks'!A1")).toEqual({ sheetName: 'Phils Paychecks', ref: 'A1' });
    expect(splitSheetRef("'It''s'!A1")).toEqual({ sheetName: "It's", ref: 'A1' });
    expect(splitSheetRef('A1:A3')).toEqual({ sheetName: null, ref: 'A1:A3' });
  });

  it('refuses a broken prefix', () => {
    expect(splitSheetRef("'Open!A1")).toBeNull();
    expect(splitSheetRef('!A1')).toBeNull();
    expect(splitSheetRef("''!A1")).toBeNull();
  });

  it('quotes only names that need it, and round-trips them', () => {
    expect(quoteSheetName('Helper')).toBe('Helper');
    expect(quoteSheetName('Phils Paychecks')).toBe("'Phils Paychecks'");
    expect(quoteSheetName("It's")).toBe("'It''s'");
    expect(splitSheetRef(`${quoteSheetName("It's 2")}!A1`)?.sheetName).toBe("It's 2");
  });
});

describe('parseSourceRef / formatSourceRef', () => {
  const sheets: Record<string, { name: string; rowIds: string[]; colIds: string[] }> = {
    s1: { name: 'Data', rowIds: rows, colIds: cols },
    s2: { name: 'My Helper', rowIds: ['h1', 'h2', 'h3'], colIds: ['k1'] },
  };
  const byName = (name: string) => Object.keys(sheets).find(id => sheets[id].name.toLowerCase() === name.toLowerCase());
  const lines = (id: string) => sheets[id];
  const nameOf = (id: string) => sheets[id]?.name;

  it('resolves a range on another sheet to that sheet\'s ids', () => {
    expect(parseSourceRef("'My Helper'!$A$2:$A$3", 's1', byName, lines)).toEqual({
      sheetId: 's2', rangeRowStart: 'h2', rangeRowEnd: 'h3', rangeColStart: 'k1', rangeColEnd: 'k1',
    });
  });

  it('takes a range with no prefix as this sheet', () => {
    expect(parseSourceRef('B1:B4', 's1', byName, lines)).toEqual({
      sheetId: 's1', rangeRowStart: 'r1', rangeRowEnd: 'r4', rangeColStart: 'c2', rangeColEnd: 'c2',
    });
  });

  it('is null for an unknown sheet or a range past its lines', () => {
    expect(parseSourceRef('Nope!A1', 's1', byName, lines)).toBeNull();
    expect(parseSourceRef("'My Helper'!A1:A4", 's1', byName, lines)).toBeNull();
    expect(parseSourceRef("'My Helper'!B1", 's1', byName, lines)).toBeNull();
  });

  it('formats with the sheet name, quoted when needed', () => {
    const src = parseSourceRef("'My Helper'!A1:A3", 's1', byName, lines)!;
    expect(formatSourceRef(src, nameOf, lines)).toBe("'My Helper'!A1:A3");
    expect(formatSourceRef({ ...src, sheetId: 'gone' }, nameOf, lines)).toBe('?');
  });
});

describe('ruleForCell', () => {
  const rowIndex = new Map(rows.map((id, i) => [id, i]));
  const colIndex = new Map(cols.map((id, i) => [id, i]));
  const source = { sheetId: 's2', rangeRowStart: 'h1', rangeRowEnd: 'h1', rangeColStart: 'k1', rangeColEnd: 'k1' };
  const rules = {
    low: { index: 1, ranges: { a: { rangeRowStart: 'r1', rangeRowEnd: 'r4', rangeColStart: 'c1', rangeColEnd: 'c2' } }, source },
    high: { index: 2, ranges: { b: { rangeRowStart: 'r2', rangeRowEnd: 'r2', rangeColStart: 'c2', rangeColEnd: 'c3' } }, source },
    broken: { index: 9, ranges: { c: { rangeRowStart: 'gone', rangeRowEnd: 'r4', rangeColStart: 'c1', rangeColEnd: 'c3' } }, source },
  };

  it('finds the covering rule, the higher index winning an overlap', () => {
    expect(ruleForCell(rules, 0, 0, rowIndex, colIndex)?.[0]).toBe('low');
    expect(ruleForCell(rules, 1, 1, rowIndex, colIndex)?.[0]).toBe('high');
    expect(ruleForCell(rules, 1, 2, rowIndex, colIndex)?.[0]).toBe('high');
  });

  it('is null outside every rule; a range with a missing id covers nothing', () => {
    expect(ruleForCell(rules, 3, 2, rowIndex, colIndex)).toBeNull();
    expect(ruleForCell(undefined, 0, 0, rowIndex, colIndex)).toBeNull();
  });
});

describe('listChoices', () => {
  it('keeps reading order, each value once, numbers as text', () => {
    expect(listChoices(['b', 'a', 'b', 3, 1.5, 3, 'a'])).toEqual(['b', 'a', '3', '1.5']);
  });

  it('leaves out blanks, errors and non-values', () => {
    expect(listChoices(['x', '', '  ', null, undefined, { type: 'NAME', value: '#NAME?' }, true, NaN, 'y']))
      .toEqual(['x', 'y']);
  });

  it('keeps a real value that starts with #', () => {
    expect(listChoices(['#tag'])).toEqual(['#tag']);
  });

  it('stops at the cap', () => {
    const many = Array.from({ length: MAX_CHOICES + 50 }, (_, i) => `v${i}`);
    expect(listChoices(many)).toHaveLength(MAX_CHOICES);
    expect(listChoices(many, 3)).toEqual(['v0', 'v1', 'v2']);
  });
});

describe('matchChoice', () => {
  const choices = ['car:rideshare', 'Food', '1.5', '10'];

  it('returns the list\'s own spelling', () => {
    expect(matchChoice('car:rideshare', choices)).toBe('car:rideshare');
    expect(matchChoice('  food ', choices)).toBe('Food');
    expect(matchChoice('FOOD', choices)).toBe('Food');
  });

  it('matches the same number written differently', () => {
    expect(matchChoice('1.50', choices)).toBe('1.5');
    expect(matchChoice('10.0', choices)).toBe('10');
  });

  it('is null for anything else, including blank', () => {
    expect(matchChoice('car', choices)).toBeNull();
    expect(matchChoice('', choices)).toBeNull();
    expect(matchChoice('2', choices)).toBeNull();
    expect(matchChoice('x', [])).toBeNull();
  });
});

describe('dropdown changes (rebuilt from source, as the worker runs them)', () => {
  const rebuild = <T extends Function>(fn: T): T => new Function('return ' + fn.toString())() as T;
  const create = rebuild(createDropdownChange);
  const setField = rebuild(setDropdownFieldChange);
  const del = rebuild(deleteDropdownChange);
  const range = { rangeRowStart: 'r1', rangeRowEnd: 'r2', rangeColStart: 'c1', rangeColEnd: 'c1' };
  const source = { sheetId: 's2', rangeRowStart: 'r1', rangeRowEnd: 'r4', rangeColStart: 'c1', rangeColEnd: 'c1' };

  it('creates the first dropdown, then the next one above it', () => {
    const d: any = { sheets: { s1: {} } };
    create(d, 's1', 'a', { x: range }, source);
    expect(d.sheets.s1.dataValidations.a).toEqual({ index: 0, ranges: { x: range }, source });
    create(d, 's1', 'b', { y: range }, source);
    expect(d.sheets.s1.dataValidations.b.index).toBe(1);
  });

  it('replaces the cells or the source, and ignores a rule that is gone', () => {
    const d: any = { sheets: { s1: { dataValidations: { a: { index: 0, ranges: { x: range }, source } } } } };
    setField(d, 's1', 'a', 'ranges', { z: { ...range, rangeRowEnd: 'r4' } });
    expect(d.sheets.s1.dataValidations.a.ranges).toEqual({ z: { ...range, rangeRowEnd: 'r4' } });
    setField(d, 's1', 'a', 'source', { ...source, sheetId: 's1' });
    expect(d.sheets.s1.dataValidations.a.source.sheetId).toBe('s1');
    setField(d, 's1', 'gone', 'source', source);
    expect(Object.keys(d.sheets.s1.dataValidations)).toEqual(['a']);
  });

  it('deletes a dropdown, and the empty map with the last one', () => {
    const d: any = { sheets: { s1: { dataValidations: { a: { index: 0, ranges: {}, source }, b: { index: 1, ranges: {}, source } } } } };
    del(d, 's1', 'a');
    expect(Object.keys(d.sheets.s1.dataValidations)).toEqual(['b']);
    del(d, 's1', 'b');
    expect(d.sheets.s1.dataValidations).toBeUndefined();
    del(d, 's1', 'b');
    del(d, 'nope', 'b');
  });
});
