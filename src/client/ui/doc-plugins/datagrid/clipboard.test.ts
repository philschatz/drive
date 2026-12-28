import {
  parseHtmlClipboard,
  parseHtmlClipboardCells,
  buildClipboardData,
} from './clipboard';
import {
  a1ToInternal,
  internalToA1,
} from './helpers';

const rowIds = ['r0', 'r1', 'r2', 'r3', 'r4'];
const colIds = ['c0', 'c1', 'c2', 'c3', 'c4'];

/** Simulate the paste storage logic from commands.ts */
function simulatePaste(
  values: string[][],
  destRow: number,
  destCol: number,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (let dr = 0; dr < values.length; dr++) {
    for (let dc = 0; dc < values[dr].length; dc++) {
      const r = destRow + dr;
      const c = destCol + dc;
      if (r >= rowIds.length || c >= colIds.length) continue;
      const val = values[dr][dc];
      const stored = val.startsWith('=')
        ? a1ToInternal(val, r, c, rowIds, colIds)
        : val;
      result[`${rowIds[r]}:${colIds[c]}`] = stored;
    }
  }
  return result;
}

describe('parseHtmlClipboard', () => {
  it('extracts plain text values from HTML table', () => {
    const html = '<table><tr><td>10</td><td>20</td></tr><tr><td>30</td><td>40</td></tr></table>';
    expect(parseHtmlClipboard(html)).toEqual([['10', '20'], ['30', '40']]);
  });

  it('extracts formulas from data-sheets-formula attribute', () => {
    const html = `<table><tr>
      <td data-sheets-formula="=R[-1]C[0]+1">11</td>
      <td data-sheets-formula="=SUM(R1C1:R1C2)">30</td>
    </tr></table>`;
    const rows = parseHtmlClipboard(html);
    expect(rows).toEqual([['=R[-1]C[0]+1', '=SUM(R1C1:R1C2)']]);
  });

  it('prefers formula attribute over text content', () => {
    const html = `<table><tr>
      <td data-sheets-formula="=RC[-1]+RC[-2]">42</td>
    </tr></table>`;
    const rows = parseHtmlClipboard(html);
    expect(rows![0][0]).toBe('=RC[-1]+RC[-2]');
  });

  it('mixes formula and plain cells', () => {
    const html = `<table><tr>
      <td>plain</td>
      <td data-sheets-formula="=R[-1]C[0]">5</td>
    </tr></table>`;
    const rows = parseHtmlClipboard(html);
    expect(rows).toEqual([['plain', '=R[-1]C[0]']]);
  });
});

describe('parseHtmlClipboardCells', () => {
  it('says which cells are R1C1 formulas: those carrying data-sheets-formula', () => {
    // The second cell only shows text that starts with "=": nothing says it is R1C1.
    const html = `<table><tr>
      <td data-sheets-formula="=SUM(C1:C1)">6</td>
      <td>=C1</td>
      <td>plain</td>
    </tr></table>`;
    expect(parseHtmlClipboardCells(html)).toEqual({
      rows: [['=SUM(C1:C1)', '=C1', 'plain']],
      r1c1: [[true, false, false]],
    });
  });

  it('is null when there is no table', () => {
    expect(parseHtmlClipboardCells('<p>hello</p>')).toBeNull();
  });
});

describe('copying whole columns and open-ended ranges', () => {
  it('writes them as R1C1 and reads them back where they are pasted', () => {
    // A1: =SUM($C:$C)+SUM(B2:B)
    const cells: Record<string, { value: string }> = {
      'r0:c0': { value: a1ToInternal('=SUM($C:$C)+SUM(B2:B)', 0, 0, rowIds, colIds) },
    };
    const clipData = buildClipboardData(cells, null, { minRow: 0, maxRow: 0, minCol: 0, maxCol: 0 }, rowIds, colIds, 's1');
    expect(clipData!.values).toEqual([['=SUM(C3:C3)+SUM(R[1]C[1]:C[1])']]);

    const parsed = parseHtmlClipboardCells(clipData!.html)!;
    expect(parsed.r1c1).toEqual([[true]]);
    // Pasted one row down and one column right, at B2.
    const stored = a1ToInternal(parsed.rows[0][0], 1, 1, rowIds, colIds, undefined, undefined, undefined, undefined, 'r1c1');
    expect(internalToA1(stored, 1, 1, rowIds, colIds)).toBe('=SUM($C:$C)+SUM(C3:C)');
  });
});

describe('paste pipeline: HTML with formulas → stored values', () => {
  it('converts R1C1 formulas from HTML clipboard to internal format', () => {
    const html = `<table><tbody>
      <tr><td>100</td><td data-sheets-formula="=RC[-1]*2">200</td></tr>
      <tr><td data-sheets-formula="=R[-1]C[0]+1">101</td><td data-sheets-formula="=RC[-1]*2">202</td></tr>
    </tbody></table>`;

    const parsed = parseHtmlClipboard(html);
    expect(parsed).not.toBeNull();
    const result = simulatePaste(parsed!, 0, 0);

    expect(result['r0:c0']).toBe('100');

    const a1_01 = internalToA1(result['r0:c1'], 0, 1, rowIds, colIds);
    expect(a1_01).toBe('=A1*2');

    const a1_10 = internalToA1(result['r1:c0'], 1, 0, rowIds, colIds);
    expect(a1_10).toBe('=A1+1');

    const a1_11 = internalToA1(result['r1:c1'], 1, 1, rowIds, colIds);
    expect(a1_11).toBe('=A2*2');
  });

  it('roundtrips buildClipboardData → parseHtmlClipboard → paste at offset', () => {
    const cells: Record<string, { value: string }> = {
      'r0:c0': { value: a1ToInternal('=B1+C1', 0, 0, rowIds, colIds) },
      'r0:c1': { value: '42' },
    };
    const range = { minRow: 0, maxRow: 0, minCol: 0, maxCol: 1 };
    const clipData = buildClipboardData(cells, null, range, rowIds, colIds);
    expect(clipData).not.toBeNull();

    const parsed = parseHtmlClipboard(clipData!.html);
    expect(parsed).not.toBeNull();

    const result = simulatePaste(parsed!, 2, 0);

    const a1 = internalToA1(result['r2:c0'], 2, 0, rowIds, colIds);
    expect(a1).toBe('=B3+C3');
    expect(result['r2:c1']).toBe('42');
  });

  // Imported sheets share their line ids (r1, c1, …), so `r1` on another sheet
  // is also a row here. A copy carries no sheet names: a reference to another
  // sheet has always come out as #REF!, and must not turn into this sheet's cell.
  it('copies a reference to another sheet as #REF!, though this sheet has the same ids', () => {
    const cells: Record<string, { value: string }> = {
      'r0:c0': { value: '={R{r1}C{c1}S{helper}}+1' },
      'r0:c1': { value: '={R{r1}C{c1}S{data}}+1' },  // names its own sheet
    };
    const range = { minRow: 0, maxRow: 0, minCol: 0, maxCol: 1 };
    const clipData = buildClipboardData(cells, null, range, rowIds, colIds, 'data');
    expect(clipData!.values[0]).toEqual(['=#REF!+1', '=R2C2+1']);
  });
});
