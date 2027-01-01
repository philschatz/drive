import {
  useGridCommands, commitReorder, commitAutofill,
  type GridCommandState, type GridCommandContext,
} from './commands';
import * as clipboard from './clipboard';

// This file runs in node, where there is no DOMParser: the one test that pastes
// HTML supplies what the parser would have returned. Nor is there an OS clipboard
// to write to. Everything else is real.
jest.mock('./clipboard', () => {
  const actual = jest.requireActual('./clipboard');
  return { ...actual, parseHtmlClipboardCells: jest.fn(actual.parseHtmlClipboardCells), writeClipboard: jest.fn() };
});

// ============================================================
// Test harness
//
// Builds a minimal in-memory document + GridCommandContext so the command
// execute() bodies can run outside of Preact. `mutate` applies the mutation
// callback directly to the plain-object doc (the same shape the worker sees),
// so we can assert on the resulting rows/cols/cells.
//
// The critical property under test (H4): selection indices are in VISIBLE
// space, but the doc's rows/columns include hidden entries. A correct command
// must resolve visible indices through visibleRowIds/visibleColIds, never index
// the full sorted list directly.
// ============================================================

interface RowSpec { id: string; index: number; hidden?: boolean }
interface ColSpec { id: string; index: number; hidden?: boolean }

function makeHarness(opts: {
  rows: RowSpec[];
  cols: ColSpec[];
  cells?: Record<string, string>;
  selectedCell?: [number, number] | null;
  selectionAnchor?: [number, number] | null;
  extraRanges?: clipboard.CellRange[];
  currentRowIndices?: number[];
  currentColIndices?: number[];
  selectedRows?: number[];
  selectedCols?: number[];
  clipboard?: GridCommandContext['clipboardRef']['current'];
  pasteEvent?: any;
}) {
  const sheetId = 's1';
  const rowMap: Record<string, any> = {};
  for (const r of opts.rows) rowMap[r.id] = { index: r.index, ...(r.hidden ? { hidden: true } : {}) };
  const colMap: Record<string, any> = {};
  for (const c of opts.cols) colMap[c.id] = { index: c.index, name: '', ...(c.hidden ? { hidden: true } : {}) };
  const cells: Record<string, any> = {};
  for (const [k, v] of Object.entries(opts.cells ?? {})) cells[k] = { value: v };

  const doc: any = {
    sheets: { [sheetId]: { '@type': 'Sheet', name: 'S', index: 1, rows: rowMap, columns: colMap, cells } },
  };

  const sortedRowIds = [...opts.rows].sort((a, b) => a.index - b.index).map(r => r.id);
  const sortedColIds = [...opts.cols].sort((a, b) => a.index - b.index).map(c => c.id);
  const visibleRowIds = sortedRowIds.filter(id => !rowMap[id].hidden);
  const visibleColIds = sortedColIds.filter(id => !colMap[id].hidden);

  const noop = () => {};
  const ctx = {
    sheet: doc.sheets[sheetId],
    sheetsMeta: null,
    computedValues: null,
    spillTargets: new Set<string>(),
    currentSheetId: sheetId,
    sortedRowIds,
    sortedColIds,
    visibleRowIds,
    visibleColIds,
    selectedCell: opts.selectedCell ?? null,
    selectionAnchor: opts.selectionAnchor ?? null,
    extraRanges: opts.extraRanges,
    currentRowIndices: opts.currentRowIndices ?? [],
    currentColIndices: opts.currentColIndices ?? [],
    selectedRows: new Set(opts.selectedRows ?? []),
    selectedCols: new Set(opts.selectedCols ?? []),
    clipboardRef: { current: opts.clipboard ?? null },
    setClipboardSource: noop,
    mutate: (fn: (d: any, ...args: any[]) => void, args: unknown[]) => { fn(doc, ...args); },
    setSelectionAnchor: noop,
    setSelectedCell: noop,
    setContextMenu: noop,
    setSelectedRows: noop,
    setSelectedCols: noop,
    undo: noop,
    redo: noop,
    pasteEvent: opts.pasteEvent,
  } as unknown as GridCommandContext;

  const state: GridCommandState = {
    canUndo: false,
    canRedo: false,
    hasSelection: !!ctx.selectedCell,
    currentRowIndices: opts.currentRowIndices ?? [],
    currentColIndices: opts.currentColIndices ?? [],
    contextScope: null,
  };

  return { doc, sheet: doc.sheets[sheetId], ctx, state };
}

function runCommand(id: string, state: GridCommandState, ctx: GridCommandContext) {
  useGridCommands(state, ctx).resolveById(id).execute();
}

// ── H4: delete-rows ───────────────────────────────────────────────────────────

describe('delete-rows with a hidden row', () => {
  it('deletes the visible target row, not the hidden one before it', () => {
    // Visible order: [r0, r2, r3]; r1 is hidden between r0 and r2.
    const { doc, state, ctx } = makeHarness({
      rows: [
        { id: 'r0', index: 1 },
        { id: 'r1', index: 2, hidden: true },
        { id: 'r2', index: 3 },
        { id: 'r3', index: 4 },
      ],
      cols: [{ id: 'c0', index: 1 }],
      cells: { 'r0:c0': 'A', 'r1:c0': 'HIDDEN', 'r2:c0': 'C', 'r3:c0': 'D' },
      currentRowIndices: [1], // visible index 1 → r2
    });

    runCommand('delete-rows', state, ctx);

    // r2 (the visible target) must be gone; the hidden r1 must survive.
    expect(doc.sheets.s1.rows.r2).toBeUndefined();
    expect(doc.sheets.s1.rows.r1).toBeDefined();
    expect(doc.sheets.s1.cells['r2:c0']).toBeUndefined();
    expect(doc.sheets.s1.cells['r1:c0']).toEqual({ value: 'HIDDEN' });
  });

  it('regression: no hidden rows — deletes the selected row', () => {
    const { doc, state, ctx } = makeHarness({
      rows: [{ id: 'r0', index: 1 }, { id: 'r1', index: 2 }, { id: 'r2', index: 3 }],
      cols: [{ id: 'c0', index: 1 }],
      cells: { 'r0:c0': 'A', 'r1:c0': 'B', 'r2:c0': 'C' },
      currentRowIndices: [1],
    });
    runCommand('delete-rows', state, ctx);
    expect(doc.sheets.s1.rows.r1).toBeUndefined();
    expect(doc.sheets.s1.cells['r1:c0']).toBeUndefined();
    expect(doc.sheets.s1.rows.r0).toBeDefined();
    expect(doc.sheets.s1.rows.r2).toBeDefined();
  });
});

// ── H4: delete-cols ───────────────────────────────────────────────────────────

describe('delete-cols with a hidden column', () => {
  it('deletes the visible target column, not the hidden one', () => {
    const { doc, state, ctx } = makeHarness({
      rows: [{ id: 'r0', index: 1 }],
      cols: [
        { id: 'c0', index: 1 },
        { id: 'c1', index: 2, hidden: true },
        { id: 'c2', index: 3 },
      ],
      cells: { 'r0:c0': 'A', 'r0:c1': 'HIDDEN', 'r0:c2': 'C' },
      currentColIndices: [1], // visible index 1 → c2
    });

    runCommand('delete-cols', state, ctx);

    expect(doc.sheets.s1.columns.c2).toBeUndefined();
    expect(doc.sheets.s1.columns.c1).toBeDefined();
    expect(doc.sheets.s1.cells['r0:c2']).toBeUndefined();
    expect(doc.sheets.s1.cells['r0:c1']).toEqual({ value: 'HIDDEN' });
  });
});

// ── H4: insert-row-below ──────────────────────────────────────────────────────

describe('insert-row-below with a hidden row before the target', () => {
  it('inserts the new row directly below the visible target', () => {
    // Visible order: [r0, r2, r3]; select visible idx 1 (r2). New row must
    // sort AFTER r2 (index 3) and before r3 (index 4).
    const before = new Set(['r0', 'r1', 'r2', 'r3']);
    const { doc, state, ctx } = makeHarness({
      rows: [
        { id: 'r0', index: 1 },
        { id: 'r1', index: 2, hidden: true },
        { id: 'r2', index: 3 },
        { id: 'r3', index: 4 },
      ],
      cols: [{ id: 'c0', index: 1 }],
      currentRowIndices: [1],
    });

    runCommand('insert-row-below', state, ctx);

    const newId = Object.keys(doc.sheets.s1.rows).find(id => !before.has(id))!;
    const newIndex = doc.sheets.s1.rows[newId].index;
    expect(newIndex).toBeGreaterThan(3); // below r2
    expect(newIndex).toBeLessThan(4);    // above r3
  });
});

// ── H4: move-rows-down ────────────────────────────────────────────────────────

describe('move-rows-down with a hidden row after the selection', () => {
  it('moves the selected visible row below the next visible row, not the hidden one', () => {
    // Visible order: [r0, r2, r3]; select visible idx 0 (r0). Moving down should
    // reorder r0 below r2 (the next VISIBLE row), i.e. r2 ends up before r0.
    const { doc, state, ctx } = makeHarness({
      rows: [
        { id: 'r0', index: 1 },
        { id: 'r1', index: 2, hidden: true },
        { id: 'r2', index: 3 },
        { id: 'r3', index: 4 },
      ],
      cols: [{ id: 'c0', index: 1 }],
      selectedRows: [0],
    });

    runCommand('move-rows-down', state, ctx);

    // r2 now sorts before r0 (r0 moved down past it). The hidden row r1 is untouched.
    expect(doc.sheets.s1.rows.r2.index).toBeLessThan(doc.sheets.s1.rows.r0.index);
    expect(doc.sheets.s1.rows.r1.index).toBe(2);
  });
});

// ── H4: move-cols-right ───────────────────────────────────────────────────────

describe('move-cols-right with a hidden column after the selection', () => {
  it('moves the selected visible column past the next visible column', () => {
    const { doc, state, ctx } = makeHarness({
      rows: [{ id: 'r0', index: 1 }],
      cols: [
        { id: 'c0', index: 1 },
        { id: 'c1', index: 2, hidden: true },
        { id: 'c2', index: 3 },
        { id: 'c3', index: 4 },
      ],
      selectedCols: [0], // visible c0
    });

    runCommand('move-cols-right', state, ctx);

    expect(doc.sheets.s1.columns.c2.index).toBeLessThan(doc.sheets.s1.columns.c0.index);
    expect(doc.sheets.s1.columns.c1.index).toBe(2);
  });
});

// ── H4: internal paste ────────────────────────────────────────────────────────

describe('internal paste with a hidden row before the destination', () => {
  it('writes the pasted value into the visible target cell', () => {
    const { doc, state, ctx } = makeHarness({
      rows: [
        { id: 'r0', index: 1 },
        { id: 'r1', index: 2, hidden: true },
        { id: 'r2', index: 3 },
      ],
      cols: [{ id: 'c0', index: 1 }],
      selectedCell: [0, 1], // visible col 0, visible row 1 → r2
      clipboard: {
        values: [['X']],
        formats: [[undefined]],
        mode: 'copy',
        range: { minRow: 0, maxRow: 0, minCol: 0, maxCol: 0 },
      },
    });

    runCommand('paste', state, ctx);

    expect(doc.sheets.s1.cells['r2:c0']).toEqual({ value: 'X' });
    expect(doc.sheets.s1.cells['r1:c0']).toBeUndefined();
  });
});

// ── H5 + H4: external paste ───────────────────────────────────────────────────

describe('external paste (native ClipboardEvent)', () => {
  it('does not throw and lands the value in the visible target cell (H5)', () => {
    const { doc, state, ctx } = makeHarness({
      rows: [{ id: 'r0', index: 1 }],
      cols: [
        { id: 'c0', index: 1 },
        { id: 'c1', index: 2, hidden: true },
        { id: 'c2', index: 3 },
      ],
      selectedCell: [1, 0], // visible col 1 → c2
      clipboard: null,
      pasteEvent: {
        clipboardData: {
          getData: (type: string) => (type === 'text/plain' ? 'EXT' : ''),
        },
      },
    });

    expect(() => runCommand('paste', state, ctx)).not.toThrow();
    expect(doc.sheets.s1.cells['r0:c2']).toEqual({ value: 'EXT' });
    expect(doc.sheets.s1.cells['r0:c1']).toBeUndefined();
  });
});

// ── H4: delete-contents (Delete key) ──────────────────────────────────────────

describe('delete-contents with a hidden row before the selection', () => {
  it('clears the visible target cell, not the hidden one', () => {
    const { doc, state, ctx } = makeHarness({
      rows: [
        { id: 'r0', index: 1 },
        { id: 'r1', index: 2, hidden: true },
        { id: 'r2', index: 3 },
      ],
      cols: [{ id: 'c0', index: 1 }],
      cells: { 'r1:c0': 'HIDDEN', 'r2:c0': 'C' },
      selectedCell: [0, 1], // visible row 1 → r2
    });

    runCommand('delete-contents', state, ctx);

    expect(doc.sheets.s1.cells['r2:c0']).toBeUndefined();
    expect(doc.sheets.s1.cells['r1:c0']).toEqual({ value: 'HIDDEN' });
  });
});

// ── H4: commitReorder ─────────────────────────────────────────────────────────

describe('commitReorder with hidden rows', () => {
  it('reorders visible rows using visible indices', () => {
    // Visible: [r0, r2, r3]. Drag visible row 0 (r0) to drop position 2
    // (after r2). r0 should end up between r2 and r3 in visible order.
    const { doc, ctx } = makeHarness({
      rows: [
        { id: 'r0', index: 1 },
        { id: 'r1', index: 2, hidden: true },
        { id: 'r2', index: 3 },
        { id: 'r3', index: 4 },
      ],
      cols: [{ id: 'c0', index: 1 }],
    });

    commitReorder(ctx, 'row', [0], 2);

    // r0 now sorts after r2 and before r3; hidden r1 untouched.
    expect(doc.sheets.s1.rows.r0.index).toBeGreaterThan(doc.sheets.s1.rows.r2.index);
    expect(doc.sheets.s1.rows.r0.index).toBeLessThan(doc.sheets.s1.rows.r3.index);
    expect(doc.sheets.s1.rows.r1.index).toBe(2);
  });
});

// ── H4: commitAutofill ────────────────────────────────────────────────────────

describe('commitAutofill with a hidden row in the fill span', () => {
  it('fills visible target cells, never the hidden row', () => {
    // Visible: [r0, r2, r3]. Source = visible row 0 (r0), fill down to visible
    // rows 1..2 (r2, r3). The hidden row r1 must never receive a value.
    const { doc, ctx } = makeHarness({
      rows: [
        { id: 'r0', index: 1 },
        { id: 'r1', index: 2, hidden: true },
        { id: 'r2', index: 3 },
        { id: 'r3', index: 4 },
      ],
      cols: [{ id: 'c0', index: 1 }],
      cells: { 'r0:c0': '5' },
    });

    commitAutofill(
      ctx,
      { minCol: 0, maxCol: 0, minRow: 0, maxRow: 0 }, // source: visible r0
      { minCol: 0, maxCol: 0, minRow: 1, maxRow: 2 }, // fill: visible r2, r3
    );

    expect(doc.sheets.s1.cells['r2:c0']).toEqual({ value: '5' });
    expect(doc.sheets.s1.cells['r3:c0']).toEqual({ value: '5' });
    expect(doc.sheets.s1.cells['r1:c0']).toBeUndefined();
  });
});

// ── Whole columns, whole rows and open-ended ranges through fill and paste ────

// Fill and paste carry a formula as R1C1 text. There a whole column is `C1`,
// which is also the A1 cell C1: `=SUM($A:$A)` filled down became `=SUM(C1:C1)`,
// and `=SUM(A:A)` (`C[-2]:C[-2]`) could not be read back at all.
describe('fill and paste keep whole columns, whole rows and open-ended ranges', () => {
  const grid = (cells: Record<string, string>, extra: Partial<Parameters<typeof makeHarness>[0]> = {}) => makeHarness({
    rows: [{ id: 'r0', index: 1 }, { id: 'r1', index: 2 }, { id: 'r2', index: 3 }, { id: 'r3', index: 4 }],
    cols: [{ id: 'c0', index: 1 }, { id: 'c1', index: 2 }, { id: 'c2', index: 3 }],
    cells,
    ...extra,
  });

  it('fill down keeps $A:$A and moves the cell beside it', () => {
    // C1: =SUM($A:$A)+B1
    const { doc, ctx } = grid({ 'r0:c2': '=SUM({C{c0}}:{C{c0}})+{R[r0]C[c1]}' });
    commitAutofill(ctx, { minCol: 2, maxCol: 2, minRow: 0, maxRow: 0 }, { minCol: 2, maxCol: 2, minRow: 1, maxRow: 2 });
    expect(doc.sheets.s1.cells['r1:c2']).toEqual({ value: '=SUM({C{c0}}:{C{c0}})+{R[r1]C[c1]}' });
    expect(doc.sheets.s1.cells['r2:c2']).toEqual({ value: '=SUM({C{c0}}:{C{c0}})+{R[r2]C[c1]}' });
  });

  it('fill down moves the start of A2:A and leaves it open-ended', () => {
    // C1: =SUM(A2:A)
    const { doc, ctx } = grid({ 'r0:c2': '=SUM({R[r1]C[c0]}:{C[c0]})' });
    commitAutofill(ctx, { minCol: 2, maxCol: 2, minRow: 0, maxRow: 0 }, { minCol: 2, maxCol: 2, minRow: 1, maxRow: 1 });
    expect(doc.sheets.s1.cells['r1:c2']).toEqual({ value: '=SUM({R[r2]C[c0]}:{C[c0]})' });
  });

  it('fill right moves a relative A:A to the next column', () => {
    // B1: =SUM(A:A)
    const { doc, ctx } = grid({ 'r0:c1': '=SUM({C[c0]}:{C[c0]})' });
    commitAutofill(ctx, { minCol: 1, maxCol: 1, minRow: 0, maxRow: 0 }, { minCol: 2, maxCol: 2, minRow: 0, maxRow: 0 });
    expect(doc.sheets.s1.cells['r0:c2']).toEqual({ value: '=SUM({C[c1]}:{C[c1]})' });
  });

  it('fill down keeps a whole row where it is when it is absolute', () => {
    // C2: =SUM($1:$1)
    const { doc, ctx } = grid({ 'r1:c2': '=SUM({R{r0}}:{R{r0}})' });
    commitAutofill(ctx, { minCol: 2, maxCol: 2, minRow: 1, maxRow: 1 }, { minCol: 2, maxCol: 2, minRow: 2, maxRow: 3 });
    expect(doc.sheets.s1.cells['r3:c2']).toEqual({ value: '=SUM({R{r0}}:{R{r0}})' });
  });

  it('copy then paste inside the grid: the clipboard holds R1C1', () => {
    // Copied from C1: =SUM($A:$A)+B1 and =SUM(A:A), as buildClipboardData writes them.
    const { doc, state, ctx } = grid({}, {
      selectedCell: [2, 2], // C3
      clipboard: {
        values: [['=SUM(C1:C1)+RC[-1]'], ['=SUM(C[-2]:C[-2])']],
        formats: [[undefined], [undefined]],
        mode: 'copy',
        range: { minRow: 0, maxRow: 1, minCol: 2, maxCol: 2 },
      },
    });
    runCommand('paste', state, ctx);
    expect(doc.sheets.s1.cells['r2:c2']).toEqual({ value: '=SUM({C{c0}}:{C{c0}})+{R[r2]C[c1]}' });
    expect(doc.sheets.s1.cells['r3:c2']).toEqual({ value: '=SUM({C[c0]}:{C[c0]})' });
  });

  it('pasted HTML: a cell carrying data-sheets-formula is R1C1, a cell that only shows text is A1', () => {
    (clipboard.parseHtmlClipboardCells as jest.Mock).mockReturnValueOnce({
      rows: [['=SUM(C1:C1)', '=C1']],
      r1c1: [[true, false]],
    });
    const { doc, state, ctx } = grid({}, {
      selectedCell: [0, 3], // A4
      clipboard: null,
      pasteEvent: { clipboardData: { getData: (type: string) => (type === 'text/html' ? '<table>…</table>' : '') } },
    });
    runCommand('paste', state, ctx);
    expect(doc.sheets.s1.cells['r3:c0']).toEqual({ value: '=SUM({C{c0}}:{C{c0}})' });
    expect(doc.sheets.s1.cells['r3:c1']).toEqual({ value: '={R[r0]C[c2]}' });
  });

  it('pasted plain text is read as A1', () => {
    const { doc, state, ctx } = grid({}, {
      selectedCell: [0, 3],
      clipboard: null,
      pasteEvent: { clipboardData: { getData: (type: string) => (type === 'text/plain' ? '=SUM(C1:C1)' : '') } },
    });
    runCommand('paste', state, ctx);
    expect(doc.sheets.s1.cells['r3:c0']).toEqual({ value: '=SUM({R[r0]C[c2]}:{R[r0]C[c2]})' });
  });

  const pasteText = (text: string, sheetsMeta: any = null) => {
    const { doc, state, ctx } = grid({}, {
      selectedCell: [0, 0],
      clipboard: null,
      pasteEvent: { clipboardData: { getData: (type: string) => (type === 'text/plain' ? text : '') } },
    });
    ctx.sheetsMeta = sheetsMeta;
    runCommand('paste', state, ctx);
    return doc.sheets.s1.cells;
  };

  it('a formula written over several lines is one cell', () => {
    expect(pasteText('=LET(\r\n\ta, B1,\r\n\ta + 1)\r\n')).toEqual({
      'r0:c0': { value: '=LET(\n\ta, {R[r0]C[c1]},\n\ta + 1)' },
    });
  });

  it('a column of formulas is still a column', () => {
    expect(pasteText('=B1\n=SUM(B2)')).toEqual({
      'r0:c0': { value: '={R[r0]C[c1]}' }, 'r1:c0': { value: '=SUM({R[r1]C[c1]})' },
    });
  });

  it('a pasted formula finds the sheet it names', () => {
    const meta = { s1: { name: 'S', index: 1 }, s2: { name: 'Credit', index: 2, rows: ['x0'], cols: ['y0'] } };
    expect(pasteText('=SUM(credit!A:A)', meta)).toEqual({ 'r0:c0': { value: '=SUM({C[y0]S{s2}}:{C[y0]S{s2}})' } });
  });

  it('a formula that cannot be read is kept as it was pasted', () => {
    expect(pasteText('=SUM(B1\tnext')).toEqual({ 'r0:c0': { value: '=SUM(B1' }, 'r0:c1': { value: 'next' } });
  });
});

// ── linePlugin factory (4.1) ─────────────────────────────────────────────────

// The row/column/visibility plugins were merged into one linePlugin(axis)
// factory. These tests pin the observable surface it must reproduce exactly:
// every command id, and the slot lists in their exact merged order.

describe('linePlugin factory', () => {
  const harness = () => makeHarness({
    rows: [{ id: 'r0', index: 1 }, { id: 'r1', index: 2 }],
    cols: [{ id: 'c0', index: 1 }, { id: 'c1', index: 2 }],
    selectedCell: [0, 0],
  });

  it('registers every row/column/visibility command id', () => {
    const { state, ctx } = harness();
    const api = useGridCommands(state, ctx);
    for (const id of [
      'autofill-rows', 'insert-row-above', 'insert-row-below', 'move-rows-up', 'move-rows-down',
      'delete-rows', 'set-row-height', 'hide-rows', 'freeze-rows', 'unfreeze-rows',
      'autofill-cols', 'insert-col-left', 'insert-col-right', 'move-cols-left', 'move-cols-right',
      'delete-cols', 'set-col-width', 'hide-cols', 'freeze-cols', 'unfreeze-cols',
    ]) {
      expect(() => api.resolveById(id)).not.toThrow();
    }
  });

  it('keeps the cell-ctx slot list in the exact merged order', () => {
    const { state, ctx } = harness();
    const ids = useGridCommands(state, ctx).cellCtx.map(e => (e.kind === 'separator' ? null : e.id));
    expect(ids).toEqual([
      'cut', 'copy', 'paste',
      null, 'insert-row-above',
      'insert-col-left', null, 'delete-rows', 'delete-cols',
      null, 'clear-formatting', 'edit-dropdown', 'chart',
    ]);
  });

  it('keeps the row-ctx and col-ctx slot lists in the exact merged order', () => {
    const { state, ctx } = harness();
    const api = useGridCommands(state, ctx);
    expect(api.rowCtx.map(e => (e.kind === 'separator' ? null : e.id))).toEqual([
      'cut', 'copy', 'autofill-rows', 'delete-contents', null,
      'insert-row-above', 'insert-row-below', null,
      'move-rows-up', 'move-rows-down', null,
      'set-row-height', null,
      'delete-rows', null,
      'hide-rows', 'freeze-rows', 'unfreeze-rows',
    ]);
    expect(api.colCtx.map(e => (e.kind === 'separator' ? null : e.id))).toEqual([
      'cut', 'copy', 'autofill-cols', 'delete-contents', null,
      'insert-col-left', 'insert-col-right', null,
      'move-cols-left', 'move-cols-right', null,
      'set-col-width', null,
      'delete-cols', null,
      'hide-cols', 'freeze-cols', 'unfreeze-cols',
    ]);
  });

  it('calls deleting the contents "Clear" in a header menu, beside its "Delete row"', () => {
    const { state, ctx } = harness();
    const label = (contextScope: GridCommandState['contextScope']) =>
      useGridCommands({ ...state, contextScope }, ctx).resolveById('delete-contents').label;
    expect(label({ type: 'row', indices: [0] })).toBe('Clear');
    expect(label(null)).toBe('Delete');
  });

  it('insert-col-left creates a column entry with name: "" (the col branch)', () => {
    const { doc, state, ctx } = makeHarness({
      rows: [{ id: 'r0', index: 1 }],
      cols: [{ id: 'c0', index: 1 }],
      currentColIndices: [0],
    });
    runCommand('insert-col-left', state, ctx);
    const newId = Object.keys(doc.sheets.s1.columns).find(id => id !== 'c0')!;
    expect(doc.sheets.s1.columns[newId].name).toBe('');
    expect(doc.sheets.s1.columns[newId].index).toBeLessThan(1);
  });
});

// ── Ctrl+V must reach the paste command ─────────────────────────────────

describe('dispatchKey: paste', () => {
  const ctrlV = () => {
    let prevented = false;
    return {
      event: {
        key: 'v', shiftKey: false, altKey: false, ctrlKey: true, metaKey: false,
        preventDefault() { prevented = true; },
      } as unknown as KeyboardEvent,
      wasPrevented: () => prevented,
    };
  };

  const harness = () => {
    const h = makeHarness({
      rows: [{ id: 'r0', index: 1 }, { id: 'r1', index: 2 }],
      cols: [{ id: 'c0', index: 1 }, { id: 'c1', index: 2 }],
      cells: { 'r0:c0': 'Src' },
      selectedCell: [1, 1], // paste destination B2
      clipboard: {
        values: [['Src']],
        formats: [[undefined]],
        mode: 'copy',
        range: { minRow: 0, maxRow: 0, minCol: 0, maxCol: 0 },
      },
    });
    h.state.canEdit = true;
    return h;
  };

  it('Ctrl+V requests a paste instead of being dropped on the floor', () => {
    // `executePaste` used to be reachable ONLY from the grid's native paste-event
    // listener, and dispatchKey skipped the paste command outright. In any browser
    // or focus state where that event is not dispatched (Firefox fires no clipboard
    // event at a non-editable element; the listener is bound to a conditionally
    // rendered container), Ctrl+V therefore did nothing at all — while Ctrl+C,
    // handled entirely in keydown, kept working. That asymmetry is the bug.
    const { state, ctx } = harness();
    const onPasteShortcut = jest.fn();
    (ctx as any).onPasteShortcut = onPasteShortcut;
    const { event, wasPrevented } = ctrlV();

    const handled = useGridCommands(state, ctx).dispatchKey(event, true);

    expect(handled).toBe(true);
    expect(onPasteShortcut).toHaveBeenCalledTimes(1);
    // Must NOT preventDefault: that would suppress the browser's own paste event,
    // which is the better source when it is dispatched.
    expect(wasPrevented()).toBe(false);
  });

  it('the requested paste actually writes cells', () => {
    // What onPasteShortcut defers to, once no native event has shown up.
    const { doc, state, ctx } = harness();
    useGridCommands(state, ctx).executePaste();
    expect(doc.sheets.s1.cells['r1:c1']).toEqual({ value: 'Src' });
  });

  it('does nothing on Ctrl+V when the grid is read-only', () => {
    const { doc, state, ctx } = harness();
    state.canEdit = false;
    const onPasteShortcut = jest.fn();
    (ctx as any).onPasteShortcut = onPasteShortcut;
    const handled = useGridCommands(state, ctx).dispatchKey(ctrlV().event, true);
    expect(handled).toBe(false);
    expect(onPasteShortcut).not.toHaveBeenCalled();
    expect(doc.sheets.s1.cells['r1:c1']).toBeUndefined();
  });
});

// ── Dropdowns: Alt+Down picks a choice, and only on a dropdown cell ────────

describe('dropdown commands', () => {
  const altDown = () => {
    let prevented = false;
    return {
      event: {
        key: 'ArrowDown', shiftKey: false, altKey: true, ctrlKey: false, metaKey: false,
        preventDefault() { prevented = true; },
      } as unknown as KeyboardEvent,
      wasPrevented: () => prevented,
    };
  };
  const harness = (selectedHasDropdown: boolean) => {
    const h = makeHarness({
      rows: [{ id: 'r0', index: 1 }],
      cols: [{ id: 'c0', index: 1 }],
      selectedCell: [0, 0],
    });
    h.state.canEdit = true;
    h.state.selectedHasDropdown = selectedHasDropdown;
    const openChoicePicker = jest.fn();
    const openDropdownEditor = jest.fn();
    Object.assign(h.ctx, { openChoicePicker, openDropdownEditor });
    return { ...h, openChoicePicker, openDropdownEditor };
  };

  it('Alt+Down opens the picker on a dropdown cell', () => {
    const { state, ctx, openChoicePicker } = harness(true);
    const { event, wasPrevented } = altDown();
    expect(useGridCommands(state, ctx).dispatchKey(event, false)).toBe(true);
    expect(openChoicePicker).toHaveBeenCalledTimes(1);
    expect(wasPrevented()).toBe(true);
  });

  it('Alt+Down is left alone elsewhere, so it still moves down', () => {
    const { state, ctx, openChoicePicker } = harness(false);
    const { event, wasPrevented } = altDown();
    expect(useGridCommands(state, ctx).dispatchKey(event, false)).toBe(false);
    expect(openChoicePicker).not.toHaveBeenCalled();
    expect(wasPrevented()).toBe(false);
  });

  it('the context-menu entry names what it will do, and opens the editor', () => {
    for (const has of [false, true]) {
      const { state, ctx, openDropdownEditor } = harness(has);
      const entry = useGridCommands(state, ctx).resolveById('edit-dropdown');
      expect(entry.label).toBe(has ? 'Edit dropdown…' : 'Dropdown…');
      entry.execute();
      expect(openDropdownEditor).toHaveBeenCalledTimes(1);
    }
  });

  it('read-only: no picker from the keyboard, no editor from the menu', () => {
    const { state, ctx, openChoicePicker } = harness(true);
    state.canEdit = false;
    expect(useGridCommands(state, ctx).dispatchKey(altDown().event, false)).toBe(false);
    expect(openChoicePicker).not.toHaveBeenCalled();
    expect(useGridCommands(state, ctx).resolveById('edit-dropdown').isEnabled).toBe(false);
  });
});

describe('chart command', () => {
  const harness = (selectedHasChart: boolean, canEdit = true) => {
    const h = makeHarness({
      rows: [{ id: 'r0', index: 1 }],
      cols: [{ id: 'c0', index: 1 }],
      selectedCell: [0, 0],
    });
    h.state.canEdit = canEdit;
    h.state.selectedHasChart = selectedHasChart;
    const openChart = jest.fn();
    Object.assign(h.ctx, { openChart });
    return { ...h, openChart };
  };

  it('names what it will do: show the cell\'s chart, or start a new one', () => {
    for (const has of [false, true]) {
      const { state, ctx, openChart } = harness(has);
      const entry = useGridCommands(state, ctx).resolveById('chart');
      expect(entry.label).toBe(has ? 'Show chart' : 'Chart…');
      expect(entry.isEnabled).toBe(true);
      entry.execute();
      expect(openChart).toHaveBeenCalledTimes(1);
    }
  });

  it('read-only: a chart can be shown, but not started', () => {
    const shown = harness(true, false);
    expect(useGridCommands(shown.state, shown.ctx).resolveById('chart').isEnabled).toBe(true);
    const none = harness(false, false);
    expect(useGridCommands(none.state, none.ctx).resolveById('chart').isEnabled).toBe(false);
  });
});

// ── Separate pieces (Ctrl+click) ──────────────────────────────────────────────

describe('a selection of separate pieces', () => {
  const at = (col: number, row: number) => ({ minCol: col, maxCol: col, minRow: row, maxRow: row });

  /** 4 rows (r1 hidden) × 3 columns, each cell holding its own key. The visible rows are r0, r2, r3. */
  const harness = (extraRanges: clipboard.CellRange[], selectedCell: [number, number]) => {
    const rows = [0, 1, 2, 3].map(i => ({ id: `r${i}`, index: i + 1, hidden: i === 1 }));
    const cols = [0, 1, 2].map(i => ({ id: `c${i}`, index: i + 1 }));
    const cells = Object.fromEntries(rows.flatMap(r => cols.map(c => [`${r.id}:${c.id}`, `${r.id}${c.id}`])));
    const h = makeHarness({ rows, cols, cells, extraRanges, selectedCell });
    const mutate = jest.spyOn(h.ctx, 'mutate');
    return { ...h, mutate };
  };

  it('Delete clears every piece in one change, and nothing between them', () => {
    const { sheet, state, ctx, mutate } = harness([at(0, 0)], [2, 2]);
    runCommand('delete-contents', state, ctx);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(sheet.cells['r0:c0']).toBeUndefined();
    expect(sheet.cells['r3:c2']).toBeUndefined();
    expect(Object.keys(sheet.cells)).toHaveLength(10);
  });

  it('formatting gives each piece its own range in one change, and clearing removes them in one', () => {
    const { sheet, state, ctx, mutate } = harness([at(0, 0)], [2, 2]);
    runCommand('toggle-bold', state, ctx);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(Object.values(sheet.formats)).toEqual([
      { index: 1, rangeRowStart: 'r0', rangeRowEnd: 'r0', rangeColStart: 'c0', rangeColEnd: 'c0', format: { bold: true } },
      { index: 2, rangeRowStart: 'r3', rangeRowEnd: 'r3', rangeColStart: 'c2', rangeColEnd: 'c2', format: { bold: true } },
    ]);

    // Again, over the same pieces: the ranges are reused.
    runCommand('align-left', state, ctx);
    expect(Object.values(sheet.formats).map((f: any) => f.format)).toEqual([
      { bold: true, hAlign: 'left' }, { bold: true, hAlign: 'left' },
    ]);

    mutate.mockClear();
    runCommand('clear-formatting', state, ctx);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(sheet.formats).toEqual({});
  });

  describe('copy and cut', () => {
    const write = clipboard.writeClipboard as jest.Mock;
    beforeEach(() => write.mockClear());

    it('copies pieces that line up as one block, without the lines between', () => {
      // Columns A and C of the first two visible rows; r1 between them is hidden.
      const { state, ctx } = harness([{ minCol: 2, maxCol: 2, minRow: 0, maxRow: 1 }, at(0, 0)], [0, 1]);
      runCommand('copy', state, ctx);
      expect(write.mock.calls[0][0]).toBe('r0c0\tr0c2\nr2c0\tr2c2');
      expect(ctx.clipboardRef.current?.values).toEqual([['r0c0', 'r0c2'], ['r2c0', 'r2c2']]);
    });

    it('copies nothing when they do not, even from the shortcut', () => {
      const { state, ctx } = harness([at(0, 0)], [1, 1]);
      runCommand('copy', state, ctx);
      expect(write).not.toHaveBeenCalled();
      expect(ctx.clipboardRef.current).toBeNull();
    });

    it('never cuts separate pieces, even ones that line up', () => {
      const { state, ctx } = harness([at(0, 0)], [2, 0]);
      runCommand('cut', state, ctx);
      expect(write).not.toHaveBeenCalled();
      expect(ctx.clipboardRef.current).toBeNull();
    });
  });

  it('offers no cut or new chart, and a copy only when it can be made', () => {
    const { state, ctx } = harness([at(0, 0)], [1, 1]);
    const enabled = (over: Partial<GridCommandState>) => {
      const api = useGridCommands({ ...state, canEdit: true, ...over }, ctx);
      return ['copy', 'cut', 'chart'].map(id => api.resolveById(id).isEnabled);
    };
    expect(enabled({})).toEqual([true, true, true]);
    expect(enabled({ hasSeparateRanges: true, canCopy: true })).toEqual([true, false, false]);
    expect(enabled({ hasSeparateRanges: true, canCopy: false })).toEqual([false, false, false]);
  });
});
