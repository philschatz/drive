/**
 * A cell selection made of several separate rectangles (Ctrl+click).
 * Ranges are in VISIBLE space and may overlap. Pure: no DOM.
 */
import type { CellRange } from './clipboard';

export function inRanges(ranges: CellRange[], col: number, row: number): boolean {
  return ranges.some(r => col >= r.minCol && col <= r.maxCol && row >= r.minRow && row <= r.maxRow);
}

/** The ranges without one cell. Each range that holds it is split into up to four. */
export function removeCell(ranges: CellRange[], col: number, row: number): CellRange[] {
  return ranges.flatMap(r => {
    if (!inRanges([r], col, row)) return [r];
    return [
      { ...r, maxRow: row - 1 },
      { ...r, minRow: row, maxRow: row, maxCol: col - 1 },
      { ...r, minRow: row, maxRow: row, minCol: col + 1 },
      { ...r, minRow: row + 1 },
    ].filter(p => p.minRow <= p.maxRow && p.minCol <= p.maxCol);
  });
}

/** Visit every selected cell once, overlaps included. `fn` returns false to stop. */
export function forEachCell(ranges: CellRange[], fn: (col: number, row: number) => boolean | void): void {
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    const earlier = ranges.slice(0, i);
    for (let row = r.minRow; row <= r.maxRow; row++) {
      for (let col = r.minCol; col <= r.maxCol; col++) {
        if (inRanges(earlier, col, row)) continue;
        if (fn(col, row) === false) return;
      }
    }
  }
}

/** The sorted `[start, end]` stretches between the ranges' edges that some range covers. */
function bands(spans: [number, number][]): [number, number][] {
  const edges = [...new Set(spans.flatMap(([min, max]) => [min, max + 1]))].sort((a, b) => a - b);
  const result: [number, number][] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    if (spans.some(([min, max]) => edges[i] >= min && edges[i] <= max)) result.push([edges[i], edges[i + 1] - 1]);
  }
  return result;
}

const lines = (list: [number, number][]): number[] =>
  list.flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, i) => from + i));

/**
 * The rows and columns of a selection that closes up into one rectangle when
 * the lines between its pieces are left out: every selected row has the same
 * columns selected. Null for any other shape.
 */
export function joinedLines(ranges: CellRange[]): { rows: number[]; cols: number[] } | null {
  if (ranges.length === 0) return null;
  const rowBands = bands(ranges.map(r => [r.minRow, r.maxRow]));
  const colBands = bands(ranges.map(r => [r.minCol, r.maxCol]));
  // No range edge falls inside a band, so one cell stands for its whole block.
  if (!rowBands.every(([row]) => colBands.every(([col]) => inRanges(ranges, col, row)))) return null;
  return { rows: lines(rowBands), cols: lines(colBands) };
}
