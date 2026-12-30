/**
 * LET, LAMBDA, REDUCE and the functions around them, on the real HyperFormula,
 * and a whole Google Sheets formula that uses them all. All data is invented.
 */
import type { HyperFormula, SimpleCellAddress } from 'hyperformula';
import { buildEngine } from './hf-functions';
import { settleDynamicArrays } from './hf-lambda';
import { a1ToInternal, buildSheetData, internalToA1 } from './helpers';

const engines: HyperFormula[] = [];
afterEach(() => engines.splice(0).forEach(hf => hf.destroy()));

type Cell = string | number | boolean | null;

function engine(sheets: Record<string, Cell[][]>): HyperFormula {
  const hf = buildEngine(sheets);
  engines.push(hf);
  settleDynamicArrays(hf);
  return hf;
}

const at = (row: number, col: number, sheet = 0): SimpleCellAddress => ({ sheet, row, col });
/** An error as its code, anything else as it is. */
const shown = (value: any) => (value !== null && typeof value === 'object' ? value.value : value);
const cell = (hf: HyperFormula, row: number, col: number, sheet = 0) => shown(hf.getCellValue(at(row, col, sheet)));

/** What a formula beside `data` (A1 onwards) comes to: its value, or the rows it spills. */
function calc(formula: string, data: Cell[][] = []): any {
  const hf = engine({ Out: [[formula]], Data: data });
  const rows = hf.getSheetValues(0).map(row => row.map(shown));
  return rows.length === 1 && rows[0].length === 1 ? rows[0][0] : rows;
}

describe('LET and LAMBDA', () => {
  it('binds names, each seeing the ones before it, in any case', () => {
    expect(calc('=LET(a, 2, b, a * 3, A + B)')).toBe(8);
  });

  it('hides an outer name inside, and has it back after', () => {
    expect(calc('=LET(a, 1, LET(a, 5, a) + a)')).toBe(6);
  });

  it('gives a lambda the names in scope where it was written', () => {
    expect(calc('=LET(a, 10, add, LAMBDA(x, x + a), LET(a, 100, add(1)))')).toBe(11);
  });

  it('passes a lambda to a lambda', () => {
    expect(calc('=LET(twice, LAMBDA(f, x, f(f(x))), triple, LAMBDA(n, n * 3), twice(triple, 2))')).toBe(18);
  });

  it('does not change a bound array by computing with it', () => {
    // HyperFormula writes `k = 1` into `k` when k is a temporary.
    expect(calc('=LET(k, Data!A1:A3 * 1, first, SUM(IF(k = 1, 1, 0)), SUM(k) + first)', [[1], [2], [3]])).toBe(7);
  });

  it('leaves an unused error alone, and passes on a used one', () => {
    expect(calc('=LET(a, 1/0, 5)')).toBe(5);
    expect(calc('=LET(a, 1/0, a + 1)')).toBe('#DIV/0!');
  });

  it('answers a mistake with an error, not a crash', () => {
    expect(calc('=LET(a, 1)')).toBe('#N/A');
    expect(calc('=LET(1, 2, 3)')).toBe('#NAME?');
    expect(calc('=LET(f, LAMBDA(x, x), f(1, 2))')).toBe('#N/A');
    expect(calc('=LAMBDA(x, x)')).toBe('#VALUE!');
    expect(calc('=SUM(LAMBDA(x, x), 1)')).toBe('#VALUE!');
    expect(calc('=nothing + 1')).toBe('#NAME?');
  });

  it('leaves no name behind in the next formula', () => {
    const hf = engine({ S: [['=LET(a, 1, a)', '=a']] });
    expect([cell(hf, 0, 0), cell(hf, 0, 1)]).toEqual([1, '#NAME?']);
  });
});

describe('REDUCE', () => {
  it('folds an array row by row', () => {
    expect(calc('=REDUCE("", Data!A1:B2, LAMBDA(acc, x, acc & x))', [['a', 'b'], ['c', 'd']])).toBe('abcd');
  });

  it('builds a table', () => {
    expect(calc('=REDUCE({"n","sq"}, {1;2;3}, LAMBDA(acc, n, VSTACK(acc, HSTACK(n, n * n))))'))
      .toEqual([['n', 'sq'], [1, 1], [2, 4], [3, 9]]);
  });

  it('needs a lambda, and an array that is not an error', () => {
    expect(calc('=REDUCE(0, {1,2}, 5)')).toBe('#VALUE!');
    expect(calc('=REDUCE(0, 1/0, LAMBDA(a, b, a))')).toBe('#DIV/0!');
  });
});

describe('CHOOSECOLS and CHOOSEROWS', () => {
  const data = [[1, 2, 3], [4, 5, 6]];

  it('takes columns and rows by number, from the end, and by an array of numbers', () => {
    expect(calc('=CHOOSECOLS(Data!A1:C2, 3, 1)', data)).toEqual([[3, 1], [6, 4]]);
    expect(calc('=CHOOSECOLS(Data!A1:C2, -1)', data)).toEqual([[3], [6]]);
    expect(calc('=CHOOSEROWS(Data!A1:C2, SEQUENCE(2, 1, 2, -1))', data)).toEqual([[4, 5, 6], [1, 2, 3]]);
  });

  it('is an error past the end', () => {
    expect(calc('=SUM(CHOOSECOLS(Data!A1:C2, 4))', data)).toBe('#VALUE!');
    expect(calc('=SUM(CHOOSEROWS(Data!A1:C2, 0))', data)).toBe('#VALUE!');
  });
});

describe('the REGEX functions', () => {
  it('match, extract and replace', () => {
    expect(calc('=REGEXMATCH("Order 66", "\\d+")')).toBe(true);
    expect(calc('=REGEXMATCH("Order", "\\d+")')).toBe(false);
    expect(calc('=REGEXEXTRACT("Order 66", "\\d+")')).toBe('66');
    expect(calc('=REGEXEXTRACT("a-b", "(\\w)-(\\w)")')).toBe('a');
    expect(calc('=REGEXEXTRACT("abc", "x")')).toBe('#N/A');
    expect(calc('=REGEXREPLACE("A--B  C", "[^A-Z]+", " ")')).toBe('A B C');
  });

  it('write the replacement as Sheets does', () => {
    expect(calc('=REGEXREPLACE("ab", "(a)(b)", "$2$1")')).toBe('ba');
    expect(calc('=REGEXREPLACE("5", "\\d", "\\$$0$&")')).toBe('$5$&');
  });

  it('take flags at the front of the pattern, and refuse one that is not a pattern', () => {
    expect(calc('=REGEXMATCH("ABC", "(?i)abc")')).toBe(true);
    expect(calc('=REGEXMATCH("ABC", "(")')).toBe('#VALUE!');
  });

  it('go through an array', () => {
    expect(calc('=ARRAYFORMULA(REGEXREPLACE(UPPER(Data!A1:A2), "[^A-Z]", ""))', [['a1b'], ['c-d']])).toEqual([['AB'], ['CD']]);
  });
});

describe('SORT and FILTER', () => {
  const dated = [['03/01/2024', 'c'], ['01/01/2024', 'a'], ['02/01/2024', 'b']];

  it('SORT orders dates', () => {
    expect(calc('=CHOOSECOLS(SORT(Data!A1:B3, 1, TRUE), 2)', dated)).toEqual([['a'], ['b'], ['c']]);
  });

  it.each(['FALSE', '-1', '0'])('SORT with %s is descending', (order) => {
    expect(calc(`=SORT(Data!A1:A3, 1, ${order})`, [[1], [3], [2]])).toEqual([[3], [2], [1]]);
  });

  it('SORT without an order is ascending', () => {
    expect(calc('=SORT(Data!A1:A3)', [[1], [3], [2]])).toEqual([[1], [2], [3]]);
  });

  it('FILTER returns the rows that match and no more', () => {
    const data = [[1], [2], [3], [4]];
    expect(calc('=ROWS(FILTER(Data!A1:A4, Data!A1:A4 > 2))', data)).toBe(2);
    expect(calc('=INDEX(FILTER(Data!A1:A4, Data!A1:A4 > 2), 2)', data)).toBe(4);
  });

  it('FILTER reads an error in a condition as no match', () => {
    expect(calc('=SUM(FILTER(Data!A1:A3, 6 / Data!A1:A3 > 1))', [[1], [0], [2]])).toBe(3);
  });
});

describe('a spill sized by the data', () => {
  /** A1 lists the numbers of column F that are over 0; nothing else on the sheet. */
  const LIST = '=LET(v, F1:F5, FILTER(HSTACK(v, v * 10), v > 0))';
  const list = (values: number[]) => engine({ S: [0, 1, 2, 3, 4].map(r => [r === 0 ? LIST : null, null, null, null, null, values[r]]) });
  const spilled = (hf: HyperFormula) => [0, 1, 2, 3, 4].map(r => cell(hf, r, 0));
  const set = (hf: HyperFormula, row: number, col: number, value: Cell, blocked: SimpleCellAddress[] = []) => {
    hf.setCellContents(at(row, col), value);
    settleDynamicArrays(hf, blocked);
  };

  it('has the size of the result, and leaves the cells below free', () => {
    const hf = list([1, 0, 3, 0, 0]);
    expect(spilled(hf)).toEqual([1, 3, null, null, null]);
    expect(cell(hf, 1, 1)).toBe(30);
    expect(hf.getCellType(at(2, 0))).toBe('EMPTY');
  });

  it('grows, shrinks and grows again', () => {
    const hf = list([1, 0, 3, 0, 0]);
    set(hf, 3, 5, 4);
    expect(spilled(hf)).toEqual([1, 3, 4, null, null]);
    set(hf, 0, 5, 0);
    set(hf, 2, 5, 0);
    expect(spilled(hf)).toEqual([4, null, null, null, null]);
    expect(hf.getCellType(at(1, 0))).toBe('EMPTY');
    set(hf, 0, 5, 1);
    set(hf, 2, 5, 3);
    expect(spilled(hf)).toEqual([1, 3, 4, null, null]);
  });

  it('is one cell when the result turns into an error', () => {
    const hf = list([1, 2, 3, 0, 0]);
    for (const row of [0, 1, 2]) set(hf, row, 5, 0);
    expect(spilled(hf)).toEqual(['#N/A', null, null, null, null]);
  });

  it('is #SPILL! while a cell is in the way, and recovers', () => {
    const hf = list([1, 2, 0, 0, 0]);
    set(hf, 2, 0, 'mine');
    set(hf, 2, 5, 3);
    expect(spilled(hf)).toEqual(['#SPILL!', null, 'mine', null, null]);
    set(hf, 2, 0, null, [at(0, 0)]);
    expect(spilled(hf)).toEqual([1, 2, 3, null, null]);
  });

  it('is never cut inside another function', () => {
    const hf = list([1, 2, 3, 0, 0]);
    set(hf, 0, 3, '=SUM(LET(v, F1:F5, FILTER(v, v > 0)))');
    set(hf, 4, 5, 10);
    expect(cell(hf, 0, 3)).toBe(16);
  });

  it('feeds a formula that reads it, and one that is itself sized by it', () => {
    const hf = list([1, 2, 0, 0, 0]);
    set(hf, 0, 3, '=SUM(A1:A5)');
    set(hf, 0, 4, '=LET(v, A1:A5, FILTER(v, v > 1))');
    set(hf, 2, 5, 3);
    expect(cell(hf, 0, 3)).toBe(6);
    expect([0, 1, 2].map(r => cell(hf, r, 4))).toEqual([2, 3, null]);
  });
});

describe('COUNTIF with an array of criteria', () => {
  // COUNTIF counts plain texts from a tally of the range, COUNTIFS never does:
  // the two must agree on every kind of criterion.
  const values = ['apple', 'Apple', 'caf\u00e9', 'cafe', 'a*', 'axe', 10, '10', '10.0', true, 'TRUE', '01/02/2024', '', null, '=apple', 'x~y', '(a|b)', 'a b', 'a  b'];
  const criteria = ['APPLE', 'cafe', 'a*', 'a?e', '10', '>5', '<>apple', 'TRUE', '01/02/2024', '=apple', 'x~~y', 'a b', 'none', 'apple'];

  it.each([['a range', 'Data!A1:A19'], ['a computed array', 'FILTER(Data!A1:A19, SEQUENCE(19) > 0)']])('counts in %s as COUNTIFS does', (_name, range) => {
    const data = values.map((v, i) => [v, criteria[i] === undefined ? null : `'${criteria[i]}`]);
    const count = (fn: string) => calc(`=ARRAYFORMULA(LET(v, ${range}, REDUCE("", ${fn}(v, Data!B1:B${criteria.length}), LAMBDA(a, n, a & n & " "))))`, data);
    expect(count('COUNTIF')).toBe(count('COUNTIFS'));
    expect(count('COUNTIF')).toMatch(/^2 2 /);
  });

  it('finds a text with a bar in it, which COUNTIFS misses', () => {
    expect(calc('=SUM(COUNTIF(Data!A1:A2, Data!A1:A2))', [['x'], ['(a|b)']])).toBe(2);
  });

  it('is quick on thousands of names', () => {
    const names = Array.from({ length: 4000 }, (_, i) => [`NAME ${String.fromCharCode(65 + (i % 26), 65 + (Math.floor(i / 26) % 26), 65 + (Math.floor(i / 676) % 2))}`]);
    const start = Date.now();
    expect(calc('=LET(k, FILTER(Data!A1:A4000, Data!A1:A4000 <> ""), SUM(COUNTIF(k, UNIQUE(k))))', names)).toBe(4000);
    // Matching each name with each cell took 4 s and more, this 0.1 s.
    expect(Date.now() - start).toBeLessThan(2500);
  });
});

describe('TODAY', () => {
  it('is not evaluated again by an edit somewhere else', () => {
    const hf = engine({ S: [['=REDUCE(TODAY(), {1,2}, LAMBDA(a, b, a))', 1]] });
    const changes = hf.setCellContents(at(0, 1), 2) as { address?: SimpleCellAddress }[];
    expect(changes.map(c => c.address)).toEqual([at(0, 1)]);
    expect(hf.getCellValueDetailedType(at(0, 0))).toBe('NUMBER_DATE');
  });
});

// If one of these fails after an update of HyperFormula, hf-lambda.ts hooks into
// something that is no longer there.
describe('the internals this relies on', () => {
  it('are where hf-lambda.ts looks for them', () => {
    const hf = engine({ S: [['=SEQUENCE(2)', 1], [null, 2]] }) as any;
    const interpreter = hf._evaluator.interpreter;
    expect(hf.dependencyGraph).toBe(interpreter.dependencyGraph);
    expect(typeof interpreter.evaluateAst).toBe('function');
    // Own properties: the wrappers are in place of the methods of the class.
    expect(Object.hasOwn(interpreter, 'evaluateAstWithoutPostprocessing')).toBe(true);
    expect(typeof Object.getPrototypeOf(interpreter).evaluateAstWithoutPostprocessing).toBe('function');
    const { arithmeticHelper } = interpreter;
    expect(typeof Object.getPrototypeOf(arithmeticHelper).normalizeString).toBe('function');
    // HyperFormula's `=` between texts has a shortcut; `compare` does not.
    const texts = ['', ' ', 'a', 'A', 'a ', 'a-b', 'ab', "a'b", 'caf\u00e9', 'cafe', 'CAFE', 'stra\u00dfe', 'strasse', '01/02/2024', '1/2/2024', '2024/01/02', '10', '10.0', 'a\u0001', '~!@', '_'];
    for (const a of texts) for (const b of texts) expect([a, b, arithmeticHelper.eq(a, b)]).toEqual([a, b, arithmeticHelper.compare(a, b) === 0]);
    expect(typeof Object.getPrototypeOf(arithmeticHelper.dateTimeHelper).dateStringToDateNumber).toBe('function');
    expect(hf.dependencyGraph.getCell(at(0, 0)).array.size).toMatchObject({ width: 1, height: 2 });
  });
});

// ─── A formula written for Google Sheets ─────────────────────────────────────

/** Charges that come back, from a sheet `Credit` of date, amount, description and (G) category. As pasted from Sheets. */
const RECURRING = String.raw`=ARRAYFORMULA(LET(
  dates, Credit!A:A,  descs, Credit!C:C,
  amts,  Credit!B:B,  cats,  Credit!G:G,
  keyWords, 2,  minCharges, 3,  minRegular, 0.6,  showEnded, FALSE,
  sortBy, "Past 12 mo $",  sortAsc, FALSE,
  name, TRIM(REGEXREPLACE(UPPER(descs), "[^A-Z]+", " ")),
  key,  IF(keyWords = 0, name, TRIM(REGEXEXTRACT(name & " ", "^(?:\S+ ){0," & keyWords & "}"))),
  ok,   ISNUMBER(dates) * ISNUMBER(amts) * (amts > 0) * (key <> ""),
  k, FILTER(key, ok),
  t, FILTER(HSTACK(dates, amts, cats), ok),
  u, UNIQUE(k),
  keys, FILTER(u, COUNTIF(k, u) >= 2),
  header, {"Merchant","Category","Every","Days apart","Regular","Charges","Last $","Price","Last charge","Past 12 mo $","Per year $"},
  all, REDUCE(header, keys, LAMBDA(acc, x, LET(
    s, SORT(FILTER(t, k = x), 1, TRUE),  m, ROWS(s),  sd, CHOOSECOLS(s, 1),
    gaps, CHOOSEROWS(sd, SEQUENCE(m-1, 1, 2)) - CHOOSEROWS(sd, SEQUENCE(m-1)),
    g, MEDIAN(gaps),  amt, INDEX(s, m, 2),  prev, INDEX(s, m-1, 2),
    mo, ROUND(g / 30.44 * 2) / 2,
    VSTACK(acc, HSTACK(x, INDEX(s, m, 3),
      IFS(g < 1.5, "Daily",
          g < 13,  "~" & ROUND(g) & " days",
          g < 25,  "~" & ROUND(g / 7) & " weeks",
          g < 548, "~" & mo & IF(mo = 1, " month", " months"),
          TRUE,    "~" & ROUND(g / 365.25, 1) & " years"),
      g, AVERAGE(IF(ABS(gaps - g) <= MAX(3, g / 5), 1, 0)), m, amt,
      IF(ABS(amt - prev) <= 0.02 * MAX(amt, prev), "Same", "Changes"),
      INDEX(s, m, 1),
      IFERROR(SUM(FILTER(CHOOSECOLS(s, 2), sd > TODAY() - 365)), 0),
      amt * 365 / MAX(g, 1)))))),
  body, FILTER(all, SEQUENCE(ROWS(all)) > 1),
  col, LAMBDA(i, CHOOSECOLS(body, i)),
  keep, FILTER(body,
    showEnded + (TODAY() - col(9) <= 1.5 * col(4) + 7),
    (col(6) >= minCharges) * (col(5) >= minRegular) + (col(6) = 2) * (col(8) = "Same")),
  VSTACK(header, SORT(keep, MATCH(sortBy, header, 0), sortAsc))))`;

describe('the recurring charges formula from Sheets', () => {
  interface Charge { day: number; amount: number; desc: string; cat: string }
  const EPOCH = Date.UTC(1899, 11, 30);
  const now = new Date();
  const today = Math.round((Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - EPOCH) / 86_400_000);
  const written = (day: number) => {
    const d = new Date(EPOCH + day * 86_400_000);
    return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}/${d.getUTCFullYear()}`;
  };

  /** About 300 rows: subscriptions of several intervals, some ended or changed in price, among one-off purchases. */
  function charges(): Charge[] {
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const rows: Charge[] = [];
    const every = (desc: string, cat: string, gap: number, count: number, amount: number, opts: { ended?: number; wobble?: number; rise?: number } = {}) => {
      for (let i = 0; i < count; i++) {
        const day = today - 3 - (opts.ended ?? 0) - i * gap - Math.round(random() * (opts.wobble ?? 0));
        rows.push({ day, amount: i === 0 ? amount + (opts.rise ?? 0) : amount, desc: `${desc} #${100 + i}`, cat });
      }
    };
    every('Tubely Premium', 'fun:video', 30, 14, 11.99);
    every('CLOUD-BOX storage', 'home:it', 31, 20, 2.5, { rise: 1, wobble: 2 });
    every('Gym & Pool', 'health', 14, 25, 20, { wobble: 1 });
    every('Daily Paper', 'news', 1, 40, 1.25);
    every('Domain names', 'home:it', 365, 3, 15);
    every('Old Magazine', 'news', 30, 12, 6, { ended: 400 });
    every('Insurer Mutual', 'car', 182, 2, 310);
    every('Two Prices', 'misc', 60, 2, 10, { rise: 5 });
    every('Corner Shop', 'food', 5, 60, 18, { wobble: 4 });
    for (let i = 0; i < 110; i++) {
      const place = 'ABCDEFGHJK'[Math.floor(random() * 10)] + 'ARM ' + 'KLMNPQRSTU'[Math.floor(random() * 10)] + 'TORE';
      rows.push({ day: today - Math.floor(random() * 700), amount: Math.round(random() * 9000) / 100, desc: `${place} ${i}`, cat: 'shop' });
    }
    rows.push({ day: today - 9, amount: -40, desc: 'Tubely Premium refund', cat: 'fun:video' }, { day: today - 8, amount: 5, desc: '12345', cat: '' });
    return rows.sort((a, b) => (a.day * 7919) % 1009 - (b.day * 7919) % 1009);
  }

  /** The same answer, worked out in JavaScript. */
  function expected(rows: Charge[]): (string | number)[][] {
    const groups = new Map<string, Charge[]>();
    for (const row of rows) {
      const key = row.desc.toUpperCase().replace(/[^A-Z]+/g, ' ').trim().split(' ').slice(0, 2).join(' ');
      if (row.amount > 0 && key) groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const table: (string | number)[][] = [];
    for (const [key, group] of groups) {
      const m = group.length;
      if (m < 2) continue;
      const s = [...group].sort((a, b) => a.day - b.day);
      const gaps = s.slice(1).map((row, i) => row.day - s[i].day);
      const sorted = [...gaps].sort((a, b) => a - b);
      const mid = sorted.length >> 1;
      const g = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
      const amount = s[m - 1].amount;
      const previous = s[m - 2].amount;
      const months = Math.round(g / 30.44 * 2) / 2;
      const every = g < 1.5 ? 'Daily' : g < 13 ? `~${Math.round(g)} days` : g < 25 ? `~${Math.round(g / 7)} weeks`
        : g < 548 ? `~${months}${months === 1 ? ' month' : ' months'}` : `~${Math.round(g / 365.25 * 10) / 10} years`;
      const regular = gaps.filter(gap => Math.abs(gap - g) <= Math.max(3, g / 5)).length / gaps.length;
      const same = Math.abs(amount - previous) <= 0.02 * Math.max(amount, previous);
      const last = s[m - 1].day;
      if (today - last > 1.5 * g + 7) continue;
      if (!((m >= 3 && regular >= 0.6) || (m === 2 && same))) continue;
      const year = s.filter(row => row.day > today - 365).reduce((sum, row) => sum + row.amount, 0);
      table.push([key, s[m - 1].cat, every, g, regular, m, amount, same ? 'Same' : 'Changes', last, year, amount * 365 / Math.max(g, 1)]);
    }
    return table.sort((a, b) => (b[9] as number) - (a[9] as number));
  }

  const rows = charges();
  const creditRows = ['h', ...rows.map((_, i) => `r${i}`)];
  const creditCols = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const outIds = { rowIds: ['x0'], colIds: ['y0'] };
  const linesOf = (id: string) => (id === 'credit' ? { rowIds: creditRows, colIds: creditCols } : outIds);
  const nameOf = (id: string) => (id === 'credit' ? 'Credit' : 'Out');
  const stored = a1ToInternal(RECURRING, 0, 0, outIds.rowIds, outIds.colIds, name => (name === 'Credit' ? 'credit' : undefined), linesOf);

  it('is stored and shown again as it was written', () => {
    expect(stored).toContain('{C[a]S{credit}}:{C[a]S{credit}}');
    expect(internalToA1(stored, 0, 0, outIds.rowIds, outIds.colIds, nameOf, linesOf)).toBe(RECURRING);
  });

  it('finds what the same rules find in JavaScript', () => {
    const credit: Record<string, { value: string }> = {
      'h:a': { value: 'Date' }, 'h:b': { value: 'Amount' }, 'h:c': { value: 'Description' }, 'h:g': { value: 'Category' },
    };
    rows.forEach((row, i) => {
      credit[`r${i}:a`] = { value: written(row.day) };
      credit[`r${i}:b`] = { value: String(row.amount) };
      credit[`r${i}:c`] = { value: row.desc };
      if (row.cat) credit[`r${i}:g`] = { value: row.cat };
    });
    const hf = engine({
      Out: buildSheetData({ 'x0:y0': { value: stored } }, outIds.rowIds, outIds.colIds, nameOf, linesOf) as Cell[][],
      Credit: buildSheetData(credit, creditRows, creditCols, nameOf, linesOf) as Cell[][],
    });
    const [header, ...body] = hf.getSheetValues(0).map(row => row.map(shown));
    const want = expected(rows);
    expect(want.length).toBeGreaterThan(6);
    expect(header.slice(0, 3)).toEqual(['Merchant', 'Category', 'Every']);
    expect(body.map(row => row[0])).toEqual(want.map(row => row[0]));
    body.forEach((row, i) => row.forEach((value, c) => {
      const right = want[i][c];
      if (typeof right === 'number') expect(value).toBeCloseTo(right, 6);
      else expect(value).toBe(right);
    }));
    expect(hf.getCellValueDetailedType(at(1, 8))).toBe('NUMBER_DATE');
  });
});
