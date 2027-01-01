import { forEachCell, inRanges, joinedLines, removeCell } from './selection';
import type { CellRange } from './clipboard';

/** A range from its corners, as [col, row]. */
const range = (c0: number, r0: number, c1 = c0, r1 = r0): CellRange => ({ minCol: c0, maxCol: c1, minRow: r0, maxRow: r1 });
const cellsOf = (ranges: CellRange[]) => {
  const seen: string[] = [];
  forEachCell(ranges, (c, r) => { seen.push(`${c}:${r}`); });
  return seen;
};

describe('removeCell', () => {
  it.each([
    ['a corner', 0, 0, 2], ['an edge', 1, 0, 3], ['the middle', 1, 1, 4],
  ])('takes out %s and nothing else', (_, col, row, pieces) => {
    const rest = removeCell([range(0, 0, 2, 2)], col, row);
    expect(rest).toHaveLength(pieces);
    expect(inRanges(rest, col, row)).toBe(false);
    const expected = cellsOf([range(0, 0, 2, 2)]).filter(k => k !== `${col}:${row}`);
    expect(cellsOf(rest).sort()).toEqual(expected.sort());
  });

  it('takes the cell out of every range that holds it', () => {
    expect(cellsOf(removeCell([range(0, 0, 1), range(1, 0, 2)], 1, 0))).toEqual(['0:0', '2:0']);
  });

  it('leaves nothing of a single cell', () => {
    expect(removeCell([range(3, 3)], 3, 3)).toEqual([]);
  });
});

describe('forEachCell', () => {
  it('visits a cell in two ranges once', () => {
    expect(cellsOf([range(0, 0, 1), range(1, 0, 2)])).toEqual(['0:0', '1:0', '2:0']);
  });

  it('stops when told to', () => {
    let n = 0;
    forEachCell([range(0, 0, 9, 9), range(20, 20)], () => ++n < 5);
    expect(n).toBe(5);
  });
});

describe('joinedLines', () => {
  it('joins ranges over the same rows, in sheet order', () => {
    expect(joinedLines([range(4, 1, 5, 2), range(0, 1, 0, 2)])).toEqual({ rows: [1, 2], cols: [0, 4, 5] });
  });

  it('joins ranges over the same columns', () => {
    expect(joinedLines([range(0, 0, 1), range(0, 3, 1, 4)])).toEqual({ rows: [0, 3, 4], cols: [0, 1] });
  });

  it('joins a block picked cell by cell, overlaps included', () => {
    expect(joinedLines([range(0, 0), range(2, 0), range(0, 5), range(2, 5), range(0, 0, 0, 0)]))
      .toEqual({ rows: [0, 5], cols: [0, 2] });
  });

  it('refuses any other shape', () => {
    expect(joinedLines([range(0, 0), range(1, 1)])).toBeNull();
    expect(joinedLines([range(0, 0, 0, 2), range(1, 2)])).toBeNull();
    expect(joinedLines([])).toBeNull();
  });
});
