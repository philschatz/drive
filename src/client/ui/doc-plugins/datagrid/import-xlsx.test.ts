/**
 * The xlsx importer, run whole against an in-memory document. The workbook is
 * built here with ExcelJS and goes through real xlsx bytes, in the shapes a
 * Google Sheets export uses (seen in a real one): a frozen pane, a
 * "Dropdown (from a range)" whose choices are an array formula's spill on
 * another sheet — the spill's other cells exported as cached `#NAME?` errors —
 * and hyperlink cells. The data is invented.
 */
import ExcelJS from 'exceljs';

jest.mock('../../worker-api');
import * as api from '../../worker-api';
import { importXlsxFile, coalesceRects, cellText } from './import-xlsx';
import { validateDocument } from '../../../../shared/schemas';

const mock = api as unknown as { __reset(): void; __getDoc(id: string): any };

async function workbookFile(build: (wb: ExcelJS.Workbook) => void, name = 'Budget.xlsx'): Promise<File> {
  const wb = new ExcelJS.Workbook();
  build(wb);
  const buf = await wb.xlsx.writeBuffer() as Buffer;
  const bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return { name, arrayBuffer: async () => bytes } as unknown as File;
}

function sheetNamed(doc: any, name: string): [string, any] {
  const entry = Object.entries(doc.sheets).find(([, s]: [string, any]) => s.name === name) as [string, any] | undefined;
  if (!entry) throw new Error(`no sheet ${name}`);
  return entry;
}

/** id → 0-based position, by the sheet's own ordering. */
function positions(map: Record<string, { index: number }>): Map<string, number> {
  return new Map(Object.entries(map).sort((a, b) => a[1].index - b[1].index).map(([id], i) => [id, i]));
}

function budgetWorkbook(wb: ExcelJS.Workbook) {
  const data = wb.addWorksheet('Data', { views: [{ state: 'frozen', xSplit: 1, ySplit: 2 }] });
  data.getCell('A1').value = 'hidden title';
  data.getRow(1).hidden = true;
  data.getCell('A2').value = 'Item';
  data.getCell('B2').value = 'Category';
  data.getCell('C2').value = 'Link';
  const items = [['Taxi', 'car:rideshare'], ['Bread', 'food'], ['Bus', 'transit'], ['Apples', 'food']];
  items.forEach(([item, cat], i) => {
    data.getCell(`A${i + 3}`).value = item;
    data.getCell(`B${i + 3}`).value = cat;
  });
  data.getCell('C3').value = { text: 'receipt', hyperlink: 'https://example.com/r/1' };
  data.getCell('A8').value = { error: '#N/A' } as any;
  // One rule over B3:B9 (Google: "Dropdown (from a range)", reject input).
  const dropdown = {
    type: 'list' as const, allowBlank: true, showErrorMessage: true,
    formulae: ['Helper!$A$2:$A$20'],
  };
  for (let r = 3; r <= 9; r++) data.getCell(`B${r}`).dataValidation = dropdown;
  // A list typed as items is not supported — it must be left out, not mangled.
  data.getCell('D3').dataValidation = { type: 'list', allowBlank: true, formulae: ['"x,y"'] };

  const helper = wb.addWorksheet('Helper');
  helper.getCell('A1').value = 'Categories';
  helper.getCell('A2').value = 'car:rideshare';
  helper.getCell('A3').value = {
    formula: 'SORT(UNIQUE(Data!B3:B6))', result: { error: '#NAME?' }, shareType: 'array', ref: 'A3:A5',
  } as any;
  helper.getCell('A4').value = { error: '#NAME?' } as any;
  helper.getCell('A5').value = { error: '#NAME?' } as any;
}

describe('importXlsxFile', () => {
  beforeEach(() => mock.__reset());

  async function importBudget() {
    const docId = await importXlsxFile(await workbookFile(budgetWorkbook), jest.fn());
    return mock.__getDoc(docId);
  }

  it('freezes by visible lines on the sheet, not by flags on rows and columns', async () => {
    const doc = await importBudget();
    const [, data] = sheetNamed(doc, 'Data');
    // ySplit 2 with row 1 hidden → one visible frozen row; xSplit 1 → column A.
    expect(data.frozenRows).toBe(1);
    expect(data.frozenCols).toBe(1);
    for (const line of [...Object.values(data.rows), ...Object.values(data.columns)] as any[]) {
      expect(line).not.toHaveProperty('frozen');
    }
    const [, helper] = sheetNamed(doc, 'Helper');
    expect(helper).not.toHaveProperty('frozenRows');
    expect(helper).not.toHaveProperty('frozenCols');
  });

  it('imports the dropdown as one rule whose choices are a range on another sheet', async () => {
    const doc = await importBudget();
    const [, data] = sheetNamed(doc, 'Data');
    const [helperId, helper] = sheetNamed(doc, 'Helper');
    const rules = Object.values(data.dataValidations ?? {}) as any[];
    expect(rules).toHaveLength(1); // the "x,y" item list is skipped
    const [rule] = rules;

    const rows = positions(data.rows);
    const cols = positions(data.columns);
    const ranges = Object.values(rule.ranges) as any[];
    expect(ranges).toHaveLength(1);
    expect([rows.get(ranges[0].rangeRowStart), rows.get(ranges[0].rangeRowEnd)]).toEqual([2, 8]); // B3:B9
    expect([cols.get(ranges[0].rangeColStart), cols.get(ranges[0].rangeColEnd)]).toEqual([1, 1]);

    const hRows = positions(helper.rows);
    const hCols = positions(helper.columns);
    expect(rule.source.sheetId).toBe(helperId);
    // A2:A20 although Helper has 5 rows: the rows up to 20 are created.
    expect([hRows.get(rule.source.rangeRowStart), hRows.get(rule.source.rangeRowEnd)]).toEqual([1, 19]);
    expect(hCols.get(rule.source.rangeColStart)).toBe(0);
    expect(Object.keys(helper.rows)).toHaveLength(20);
  });

  it('leaves an array formula\'s spill to the formula, and keeps text out of value objects', async () => {
    const doc = await importBudget();
    const [, helper] = sheetNamed(doc, 'Helper');
    const hRowIds = [...positions(helper.rows).keys()];
    const hColA = [...positions(helper.columns).keys()][0];
    expect(helper.cells[`${hRowIds[2]}:${hColA}`].value).toMatch(/^=SORT\(UNIQUE\(/i);
    expect(helper.cells[`${hRowIds[3]}:${hColA}`]).toBeUndefined();
    expect(helper.cells[`${hRowIds[4]}:${hColA}`]).toBeUndefined();

    const [, data] = sheetNamed(doc, 'Data');
    const rowIds = [...positions(data.rows).keys()];
    const colIds = [...positions(data.columns).keys()];
    expect(data.cells[`${rowIds[2]}:${colIds[2]}`].value).toBe('receipt'); // hyperlink → its text
    expect(data.cells[`${rowIds[7]}:${colIds[0]}`].value).toBe('#N/A');    // a lone error cell

    const values = Object.values(doc.sheets).flatMap((s: any) => Object.values(s.cells).map((c: any) => c.value));
    expect(values.some(v => v.includes('[object Object]'))).toBe(false);
  });

  it('produces a document with no validation errors or warnings', async () => {
    const doc = await importBudget();
    expect(validateDocument(doc)).toEqual([]);
  });

  // Seen in a Google export: a sheet with ~800 rows of values and 1,000 of
  // formatting ended in a bare <row r="1048576"> carrying only a height. Taken
  // at its word, that is a million rows, one 29 MB change, and an engine that
  // stops answering.
  it('stops a sheet at its last row with a cell or a hidden flag, not at a bare row far below', async () => {
    const file = await workbookFile(wb => {
      const ws = wb.addWorksheet('Log');
      ws.getCell('A1').value = 'Date';
      ws.getCell('A2').value = 'x';
      ws.getCell('B5').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } };
      ws.getRow(7).height = 15; // ExcelJS writes no row with neither cells nor a height
      ws.getRow(7).hidden = true;
      ws.getRow(1_048_576).height = 21;
    });
    const docId = await importXlsxFile(file, jest.fn());
    const [, sheet] = sheetNamed(mock.__getDoc(docId), 'Log');
    expect(Object.keys(sheet.rows)).toHaveLength(7);
    expect(Object.values(sheet.formats ?? {})).toHaveLength(1);
  }, 60_000);

  // The picker offered .csv for months, and every one failed: it went to the
  // xlsx (zip) loader. A CSV is one sheet named after the file.
  it('imports a .csv as one sheet, keeping quoted commas and line breaks, with `=` cells as formulas', async () => {
    const csv = 'Item,Note,Amount\r\nTaxi,"Airport, late",12\r\nBread,"two\nlines",3\r\nTotal,,=SUM(C2:C3)\r\n';
    const file = { name: 'Spending [2024].csv', type: 'text/csv', text: async () => csv } as unknown as File;
    const doc = mock.__getDoc(await importXlsxFile(file, jest.fn()));
    // A name ExcelJS would refuse for a sheet (`[`), which the grid takes as it is.
    expect(doc.name).toBe('Spending [2024]');
    const [, sheet] = sheetNamed(doc, 'Spending [2024]');
    const rowIds = [...positions(sheet.rows).keys()];
    const colIds = [...positions(sheet.columns).keys()];
    expect(rowIds).toHaveLength(4);
    expect(colIds).toHaveLength(3);
    const at = (r: number, c: number) => sheet.cells[`${rowIds[r]}:${colIds[c]}`]?.value;
    expect(at(0, 0)).toBe('Item');
    expect(at(1, 1)).toBe('Airport, late');
    expect(at(2, 1)).toBe('two\nlines');
    expect(at(2, 2)).toBe('3');
    expect(at(3, 1)).toBeUndefined();
    expect(at(3, 2)).toMatch(/^=SUM\(/);
    expect(validateDocument(doc)).toEqual([]);
  });

  it('leaves no document behind when the file is not a workbook', async () => {
    const bytes = new TextEncoder().encode('not a zip').buffer;
    const file = { name: 'Broken.xlsx', arrayBuffer: async () => bytes } as unknown as File;
    await expect(importXlsxFile(file, jest.fn())).rejects.toThrow();
    expect(mock.__getDoc('doc-mock')).toBeUndefined();
  });
});

describe('coalesceRects', () => {
  it('merges runs into rectangles', () => {
    const cells = [];
    for (let r = 2; r <= 8; r++) cells.push({ r, c: 1 });
    expect(coalesceRects(cells)).toEqual([{ r0: 2, r1: 8, c0: 1, c1: 1 }]);
    expect(coalesceRects([{ r: 0, c: 0 }, { r: 0, c: 1 }, { r: 1, c: 0 }, { r: 1, c: 1 }, { r: 3, c: 0 }]))
      .toEqual([{ r0: 0, r1: 1, c0: 0, c1: 1 }, { r0: 3, r1: 3, c0: 0, c1: 0 }]);
  });

  it('takes positions in any order, duplicates included', () => {
    expect(coalesceRects([{ r: 1, c: 0 }, { r: 0, c: 0 }, { r: 0, c: 0 }])).toEqual([{ r0: 0, r1: 1, c0: 0, c1: 0 }]);
    expect(coalesceRects([])).toEqual([]);
  });
});

describe('cellText', () => {
  it('reads every value object ExcelJS hands back', () => {
    expect(cellText({ text: 'Docs', hyperlink: 'https://example.com' })).toBe('Docs');
    expect(cellText({ richText: [{ text: 'a' }, { text: 'b' }] })).toBe('ab');
    expect(cellText({ error: '#DIV/0!' })).toBe('#DIV/0!');
    expect(cellText({ formula: 'A1', result: 3 })).toBe('3');
    expect(cellText({ formula: 'A1', result: { error: '#REF!' } })).toBe('#REF!');
    expect(cellText(new Date(2024, 0, 5))).toBe('01/05/2024');
    expect(cellText(12)).toBe('12');
    expect(cellText('')).toBeNull();
    expect(cellText(null)).toBeNull();
    expect(cellText({})).toBeNull();
  });
});
