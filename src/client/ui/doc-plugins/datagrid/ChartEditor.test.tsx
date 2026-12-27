/**
 * The chart surfaces that need no grid: the chart itself, the panel a chart
 * cell opens, and the editor.
 *
 * The editor's harness keeps the document in component state and applies each
 * change the way the worker does — rebuilt from the function's source text —
 * so a change that leans on a closure or an import fails here, not only in the
 * app. md-* elements are unregistered under jsdom: rows are addressed by
 * testid, MdTextField is a plain <input> and MdSelect a plain <select>.
 */
import { render, screen, fireEvent, within, act } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import * as workerApi from '../../worker-api';
import { ChartEditor, type ChartDraft } from './ChartEditor';
import { ChartPanel, CHART_SLOW_AFTER_MS } from './ChartPanel';
import { ChartListSheet } from './ChartListSheet';
import { StackedBarChart } from './StackedBarChart';
import { CHART_MAX_CELLS, type ChartData } from './charts';
import type { DataGridChart } from '../../../../shared/schemas/datagrid';

jest.mock('../../worker-api');
const mock = workerApi as any;

const DOC = 'doc-chart-editor';
// The chart's own sheet, and the sheet its cells are on (6 rows × 5 columns).
const ownLines = { rowIds: ['x1', 'x2', 'x3'], colIds: ['y1', 'y2', 'y3'] };
const dataLines = { rowIds: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'], colIds: ['c1', 'c2', 'c3', 'c4', 'c5'] };
const names: Record<string, string> = { s1: 'Summary', s2: 'Month Data' };
const lines = (id: string) => (id === 's1' ? ownLines : id === 's2' ? dataLines : undefined);
const sheetIdLookup = (name: string) => Object.keys(names).find(id => names[id].toLowerCase() === name.toLowerCase());

/** Labels in row 1, names in column A, values B..D; rows 2, 3 and 5 (4 is left out), 5 stacked first. */
const CHART: DataGridChart = {
  type: 'stackedBar',
  title: 'Costs',
  anchorRow: 'x2',
  anchorCol: 'y3',
  source: { sheetId: 's2', seriesIn: 'rows', labelLine: 'r1', nameLine: 'c1', valueStart: 'c2', valueEnd: 'c4' },
  series: { r5: { index: 1, color: '#112233' }, r2: { index: 2 }, r3: { index: 3 } },
};

const DATA: ChartData = {
  labels: ['Jan', 'Feb', null],
  series: [
    { id: 'r5', name: 'Refunds', values: [-50, null, -20] },
    { id: 'r2', name: 'Rent', values: [800, 800, 800] },
    { id: 'r3', name: null, values: [300, 350, 250] },
  ],
};

/** `chart: null` is a chart that does not exist yet (a new one, with a draft). */
function setupEditor({ chart = CHART as DataGridChart | null, draft = null as ChartDraft | null, canEdit = true } = {}) {
  const changes: string[] = [];
  let current: any;
  const onClose = jest.fn();
  const onCreated = jest.fn();
  const onDeleted = jest.fn();
  function Harness() {
    const [doc, setDoc] = useState<any>({ sheets: { s1: chart ? { charts: { ch1: chart } } : {}, s2: {} } });
    current = doc;
    const mutate = (fn: (d: any, ...args: any[]) => void, args: unknown[]) => {
      changes.push(fn.name);
      const next = JSON.parse(JSON.stringify(doc));
      (new Function('return ' + fn.toString())())(next, ...JSON.parse(JSON.stringify(args)));
      setDoc(next);
    };
    return (
      <ChartEditor
        open
        docId={DOC}
        sheetId="s1"
        chartId="ch1"
        chart={doc.sheets.s1.charts?.ch1}
        draft={draft}
        sortedRowIds={ownLines.rowIds}
        sortedColIds={ownLines.colIds}
        sheetName={id => names[id]}
        sheetIdLookup={sheetIdLookup}
        sheetLines={lines}
        canEdit={canEdit}
        mutate={mutate}
        onClose={onClose}
        onCreated={onCreated}
        onDeleted={onDeleted}
      />
    );
  }
  render(<Harness />);
  return { changes, onClose, onCreated, onDeleted, doc: () => current, chart: () => current.sheets.s1.charts?.ch1 };
}

const input = (id: string) => screen.getByTestId(id) as HTMLInputElement;
const type = (id: string, value: string) => fireEvent.input(input(id), { target: { value } });
const saveButton = (id: string) => screen.getByTestId(`${id}-save`) as HTMLButtonElement;

describe('ChartEditor', () => {
  beforeEach(() => mock.__reset());

  it('describes the chart: title, cells (with the row it leaves out), direction, cell', () => {
    setupEditor();
    expect(screen.getByTestId('chart-title-row').textContent).toContain('Costs');
    expect(screen.getByTestId('chart-range-row').textContent).toContain("'Month Data'!A1:D3, A5:D5");
    expect(screen.getByTestId('chart-series-in-row').textContent).toContain('Rows');
    expect(screen.getByTestId('chart-anchor-row').textContent).toContain('C2');
  });

  it('creates a new chart with one change, from its "Data range" pane filled in from the selection', () => {
    const draft = { rangeText: "'Month Data'!A1:D3", anchorRow: 'x1', anchorCol: 'y2' };
    const { changes, chart, onCreated, onClose } = setupEditor({ chart: null, draft });
    // Opens straight on the range, already filled in.
    expect(input('chart-range').value).toBe("'Month Data'!A1:D3");
    fireEvent.click(saveButton('chart-range'));
    expect(changes).toEqual(['createChartChange']);
    expect(chart()).toEqual({
      type: 'stackedBar',
      anchorRow: 'x1',
      anchorCol: 'y2',
      source: { sheetId: 's2', seriesIn: 'rows', labelLine: 'r1', nameLine: 'c1', valueStart: 'c2', valueEnd: 'c4' },
      series: { r2: { index: 1 }, r3: { index: 2 } },
    });
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('cancelling a new chart closes it without a change', () => {
    const { changes, onClose } = setupEditor({ chart: null, draft: { rangeText: '', anchorRow: 'x1', anchorCol: 'y1' } });
    type('chart-range', "'Month Data'!A1:D3");
    fireEvent.click(screen.getByTestId('chart-range-cancel'));
    expect(changes).toEqual([]);
    expect(onClose).toHaveBeenCalled();
  });

  it('will not save a range that is not a chart', () => {
    const { changes } = setupEditor({ chart: null, draft: { rangeText: '', anchorRow: 'x1', anchorCol: 'y1' } });
    for (const bad of [
      '',                              // a single selected cell suggests nothing
      'Nowhere!A1:D3',                 // no such sheet
      "'Month Data'!A1:D9",            // past the sheet
      "'Month Data'!A1:D1",            // labels, and no series
      "'Month Data'!A1:A3",            // names, and no values
      "'Month Data'!A1:D2, A3:C3",     // parts over different columns
    ]) {
      type('chart-range', bad);
      expect(saveButton('chart-range').disabled).toBe(true);
    }
    type('chart-range', 'A1:C3');      // no sheet name: this sheet
    expect(saveButton('chart-range').disabled).toBe(false);
    expect(changes).toEqual([]);
  });

  it('changes the cells with one change: series that stay keep their place and colour', () => {
    const { changes, chart } = setupEditor();
    fireEvent.click(screen.getByTestId('chart-range-row'));
    expect(input('chart-range').value).toBe("'Month Data'!A1:D3, A5:D5");
    type('chart-range', "'Month Data'!A1:E2, A4:E6");
    fireEvent.click(saveButton('chart-range'));
    expect(changes).toEqual(['setChartDataChange']);
    expect(chart().source).toEqual({ sheetId: 's2', seriesIn: 'rows', labelLine: 'r1', nameLine: 'c1', valueStart: 'c2', valueEnd: 'c5' });
    // r5 and r2 as they were; r3 gone; r4 and r6 after them, in sheet order.
    expect(chart().series).toEqual({ r5: { index: 1, color: '#112233' }, r2: { index: 2 }, r4: { index: 3 }, r6: { index: 4 } });
    expect(screen.getByTestId('chart-range-row').textContent).toContain("'Month Data'!A1:E2, A4:E6");
  });

  it('saving the range untouched writes nothing', () => {
    const { changes } = setupEditor();
    fireEvent.click(screen.getByTestId('chart-range-row'));
    fireEvent.click(saveButton('chart-range'));
    expect(changes).toEqual([]);
    expect(screen.getByTestId('chart-range-row')).toBeTruthy();   // back on the list
  });

  it('sets and removes the title with one change each', () => {
    const { changes, chart } = setupEditor();
    fireEvent.click(screen.getByTestId('chart-title-row'));
    type('chart-title', '  Costs by month ');
    fireEvent.click(saveButton('chart-title'));
    expect(chart().title).toBe('Costs by month');
    fireEvent.click(screen.getByTestId('chart-title-row'));
    type('chart-title', '');
    fireEvent.click(saveButton('chart-title'));
    expect('title' in chart()).toBe(false);
    expect(changes).toEqual(['setChartTitleChange', 'setChartTitleChange']);
  });

  it('moves the chart to another cell of its sheet, and refuses one off it', () => {
    const { changes, chart } = setupEditor();
    fireEvent.click(screen.getByTestId('chart-anchor-row'));
    expect(input('chart-anchor').value).toBe('C2');
    type('chart-anchor', 'D9');
    expect(saveButton('chart-anchor').disabled).toBe(true);
    type('chart-anchor', 'a3');
    fireEvent.click(saveButton('chart-anchor'));
    expect(changes).toEqual(['setChartAnchorChange']);
    expect([chart().anchorRow, chart().anchorCol]).toEqual(['x3', 'y1']);
  });

  it('turns the series from rows to columns over the same cells, with one change', () => {
    const { changes, chart } = setupEditor();
    fireEvent.click(screen.getByTestId('chart-series-in-row'));
    fireEvent.input(screen.getByTestId('chart-series-in'), { target: { value: 'columns' } });
    expect(changes).toEqual(['setChartDataChange']);
    // A1:D5 turned: columns B..D are the series (named by row 1), column A labels rows 2..5.
    expect(chart().source).toEqual({ sheetId: 's2', seriesIn: 'columns', labelLine: 'c1', nameLine: 'r1', valueStart: 'r2', valueEnd: 'r5' });
    expect(chart().series).toEqual({ c2: { index: 1 }, c3: { index: 2 }, c4: { index: 3 } });
    expect(screen.getByTestId('chart-series-in-row').textContent).toContain('Columns');
  });

  it('picking the direction it already has writes nothing', () => {
    const { changes } = setupEditor();
    fireEvent.click(screen.getByTestId('chart-series-in-row'));
    fireEvent.input(screen.getByTestId('chart-series-in'), { target: { value: 'rows' } });
    expect(changes).toEqual([]);
  });

  it('deletes the chart with one change', () => {
    const { changes, doc, onDeleted, onClose } = setupEditor();
    fireEvent.click(screen.getByTestId('chart-delete'));
    expect(changes).toEqual(['deleteChartChange']);
    expect('charts' in doc().sheets.s1).toBe(false);
    expect(onDeleted).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('read-only: the rows describe the chart and open nothing, and there is no delete', () => {
    const { changes } = setupEditor({ canEdit: false });
    for (const id of ['chart-title', 'chart-range', 'chart-series-in', 'chart-anchor']) {
      fireEvent.click(screen.getByTestId(`${id}-row`));
      expect(screen.queryByTestId(`${id}-save`)).toBeNull();
    }
    expect(screen.queryByTestId('chart-series-in')).toBeNull();
    expect(screen.queryByTestId('chart-delete')).toBeNull();
    expect(changes).toEqual([]);
  });

  it('a chart whose cells are gone says so, and can still be given new ones', () => {
    const gone = { ...CHART, source: { ...CHART.source, valueEnd: 'zz' } };
    const { changes, chart } = setupEditor({ chart: gone });
    expect(screen.getByTestId('chart-range-row').textContent).toContain('?');
    // Nothing to turn round.
    fireEvent.click(screen.getByTestId('chart-series-in-row'));
    expect(screen.queryByTestId('chart-series-in')).toBeNull();
    fireEvent.click(screen.getByTestId('chart-range-row'));
    type('chart-range', "'Month Data'!A1:C3");
    fireEvent.click(saveButton('chart-range'));
    expect(changes).toEqual(['setChartDataChange']);
    expect(chart().source.valueEnd).toBe('c3');
  });
});

describe('ChartPanel', () => {
  const panel = (over: Partial<Parameters<typeof ChartPanel>[0]> = {}) => {
    const onEdit = jest.fn();
    const onOpenChange = jest.fn();
    render(
      <ChartPanel
        open
        onOpenChange={onOpenChange}
        charts={[['ch1', CHART]]}
        data={new Map([['ch1', DATA]])}
        sheetLines={lines}
        canEdit
        onEdit={onEdit}
        {...over}
      />,
    );
    return { onEdit, onOpenChange };
  };

  it('shows the chart under its title, and opens its editor', () => {
    const { onEdit } = panel();
    expect(screen.getByTestId('chart-panel-title').textContent).toBe('Costs');
    expect(screen.getByTestId('chart')).toBeTruthy();
    fireEvent.click(screen.getByTestId('chart-edit'));
    expect(onEdit).toHaveBeenCalledWith('ch1');
  });

  it('says it is working until the values arrive', () => {
    panel({ data: new Map() });
    expect(screen.getByTestId('chart-loading')).toBeTruthy();
    expect(screen.queryByTestId('chart')).toBeNull();
  });

  it('says why, once the wait has gone on for a while', () => {
    jest.useFakeTimers();
    try {
      panel({ data: new Map() });
      expect(screen.getByTestId('chart-loading').textContent).toBe('Working out the chart…');
      act(() => { jest.advanceTimersByTime(CHART_SLOW_AFTER_MS); });
      expect(screen.getByTestId('chart-loading').textContent).toContain('still loading');
    } finally {
      jest.useRealTimers();
    }
  });

  it('a viewer sees the chart and no way to edit it', () => {
    panel({ canEdit: false });
    expect(screen.getByTestId('chart')).toBeTruthy();
    expect(screen.queryByTestId('chart-edit')).toBeNull();
  });

  it('says so when the cells are gone, or are too many to draw', () => {
    panel({ charts: [['ch1', { ...CHART, source: { ...CHART.source, valueStart: 'zz' } }]] });
    expect(screen.getByTestId('chart-missing')).toBeTruthy();
    expect(screen.getByTestId('chart-edit')).toBeTruthy();     // still the way to fix it
  });

  it('says so when there are too many cells to draw', () => {
    const many = Array.from({ length: CHART_MAX_CELLS }, (_, i) => `v${i}`);
    panel({
      charts: [['ch1', { ...CHART, source: { ...CHART.source, valueStart: 'v0', valueEnd: `v${CHART_MAX_CELLS - 1}` } }]],
      sheetLines: () => ({ rowIds: dataLines.rowIds, colIds: many }),
    });
    expect(screen.getByTestId('chart-too-big')).toBeTruthy();
  });

  it('tells a chart that was deleted from one that has not arrived yet', () => {
    panel({ charts: [] });
    expect(screen.getByTestId('chart-deleted')).toBeTruthy();
  });

  it('waits for a chart that was only just created', () => {
    panel({ charts: [], pending: true });
    expect(screen.getByTestId('chart-loading')).toBeTruthy();
    expect(screen.queryByTestId('chart-deleted')).toBeNull();
  });

  it('shows every chart of a cell, each under its own title', () => {
    panel({
      charts: [['ch1', CHART], ['ch2', { ...CHART, title: undefined }]],
      data: new Map([['ch1', DATA], ['ch2', DATA]]),
    });
    expect(screen.getByTestId('chart-panel-title').textContent).toBe('Charts');
    expect(screen.getAllByTestId('chart')).toHaveLength(2);
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['Costs', 'Chart']);
  });
});

describe('ChartListSheet', () => {
  const list = (over: Partial<Parameters<typeof ChartListSheet>[0]> = {}) => {
    const onOpenChart = jest.fn();
    const onAdd = jest.fn();
    const onOpenChange = jest.fn();
    render(
      <ChartListSheet
        open
        onOpenChange={onOpenChange}
        charts={{ b: { ...CHART, title: 'Zebra' }, a: { ...CHART, title: 'Apple' } }}
        describe={() => ({ cell: 'C2', range: 'Data!A1:D5' })}
        canEdit
        canAdd
        onOpenChart={onOpenChart}
        onAdd={onAdd}
        {...over}
      />,
    );
    return { onOpenChart, onAdd, onOpenChange };
  };

  it('lists the sheet\'s charts by title, and opens one', () => {
    const { onOpenChart, onOpenChange } = list();
    const items = within(screen.getByTestId('chart-list')).getAllByTestId(/^chart-item-/);
    expect(items.map(i => i.getAttribute('data-testid'))).toEqual(['chart-item-a', 'chart-item-b']);
    expect(items[0].textContent).toContain('On C2');
    fireEvent.click(items[1]);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onOpenChart).toHaveBeenCalledWith('b');
  });

  it('adds a chart from the selection, and only with one', () => {
    const { onAdd } = list();
    fireEvent.click(screen.getByTestId('chart-add'));
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it('does not add without a selection, or for a viewer', () => {
    const none = list({ canAdd: false });
    fireEvent.click(screen.getByTestId('chart-add'));
    expect(none.onAdd).not.toHaveBeenCalled();
    expect(screen.getByTestId('chart-add').textContent).toContain('Select the cells');
  });

  it('offers a viewer no way to add', () => {
    list({ canEdit: false });
    expect(screen.queryByTestId('chart-add')).toBeNull();
  });
});

describe('StackedBarChart', () => {
  const draw = (data: ChartData = DATA, series = CHART.series) => render(<StackedBarChart series={series} data={data} />);
  const segs = () => screen.getAllByTestId('chart-seg') as HTMLElement[];
  const readout = () => screen.getByTestId('chart-readout').textContent;

  it('draws a segment per number: negatives left of zero, positives right, blanks not at all', () => {
    draw();
    // Jan: -50, 800, 300. Feb: 800, 350 (no refund). Third bar: -20, 800, 250.
    expect(segs().map(s => `${s.dataset.bar}:${s.dataset.series}`)).toEqual([
      '0:0', '0:1', '0:2', '1:1', '1:2', '2:0', '2:1', '2:2',
    ]);
    const left = (s: HTMLElement) => parseFloat(s.style.left);
    const right = (s: HTMLElement) => parseFloat(s.style.left) + parseFloat(s.style.width);
    const [refund, rent, food] = segs();
    // The refund ends where the rent begins — the zero line — and food follows rent.
    expect(right(refund)).toBeCloseTo(left(rent), 5);
    expect(right(rent)).toBeCloseTo(left(food), 5);
    expect(left(refund)).toBeLessThan(left(rent));
    // 800 is 16 times 50.
    expect(parseFloat(rent.style.width) / parseFloat(refund.style.width)).toBeCloseTo(16, 5);
  });

  it('totals each bar: the sum of its numbers, refunds taken off', () => {
    draw();
    expect(screen.getAllByTestId('chart-total').map(t => t.textContent)).toEqual(['1,050', '1,150', '1,030']);
  });

  it('labels the bars, numbering one whose label cell is empty', () => {
    draw();
    const plot = document.querySelector('.dg-chart-plot')!;
    expect(Array.from(plot.querySelectorAll('.dg-chart-label')).map(l => l.textContent)).toEqual(['Jan', 'Feb', '3']);
  });

  it('colours by the series\' place in the chart: a stored colour, else the palette\'s', () => {
    draw();
    const fill = (s: HTMLElement) => s.style.getPropertyValue('--seg');
    const [refund, rent, food] = segs();
    expect(fill(refund)).toBe('#112233');
    expect(fill(rent)).toBe('var(--chart-series-2)');
    expect(fill(food)).toBe('var(--chart-series-3)');
  });

  it('a series whose row is gone does not repaint the others', () => {
    // r5 (the first slot) has no data any more: the worker left it out.
    draw({ labels: DATA.labels, series: DATA.series.slice(1) });
    const fills = [...new Set(segs().map(s => s.style.getPropertyValue('--seg')))];
    expect(fills).toEqual(['var(--chart-series-2)', 'var(--chart-series-3)']);
  });

  it('names the series in a legend, in stacking order, numbering one with no name', () => {
    draw();
    expect(screen.getAllByTestId('chart-legend-item').map(i => i.textContent)).toEqual(['Refunds', 'Rent', 'Series 3']);
  });

  it('tapping a bar names the segment, its value and its share', () => {
    draw();
    expect(readout()).toContain('Point at or tap');
    // jsdom lays nothing out, so a track has no width: the first segment answers.
    fireEvent.click(screen.getAllByTestId('chart-track')[1]);
    expect(readout()).toContain('800');
    expect(readout()).toContain('Rent · Feb');
    expect(readout()).toContain('70% of 1,150');
    // Every segment but that one steps back.
    expect(segs().filter(s => !s.classList.contains('dim')).map(s => `${s.dataset.bar}:${s.dataset.series}`)).toEqual(['1:1']);
  });

  it('pointing at a bar names the segment only while the pointer is there', () => {
    draw();
    const plot = document.querySelector('.dg-chart-plot')!;
    fireEvent.mouseMove(screen.getAllByTestId('chart-track')[1]);
    expect(readout()).toContain('Rent · Feb');
    fireEvent.mouseLeave(plot);
    expect(readout()).toContain('Point at or tap');
  });

  it('a tap holds the segment after the pointer has gone, and a second tap lets go', () => {
    draw();
    const plot = document.querySelector('.dg-chart-plot')!;
    const track = screen.getAllByTestId('chart-track')[1];
    // What Chrome sends for one touch tap: the mouse a tap stands in for
    // moves there, clicks and at once leaves.
    fireEvent.mouseMove(track);
    fireEvent.click(track);
    fireEvent.mouseLeave(plot);
    expect(readout()).toContain('Rent · Feb');
    fireEvent.mouseMove(track);
    fireEvent.click(track);
    fireEvent.mouseLeave(plot);
    expect(readout()).toContain('Point at or tap');
  });

  it('a tap on another bar moves the readout there', () => {
    draw();
    const plot = document.querySelector('.dg-chart-plot')!;
    const [jan, feb] = screen.getAllByTestId('chart-track');
    fireEvent.click(feb);
    fireEvent.mouseLeave(plot);
    fireEvent.mouseMove(jan);
    fireEvent.click(jan);
    fireEvent.mouseLeave(plot);
    expect(readout()).toContain('Refunds · Jan');
  });

  it('gives no share for a bar with a negative part', () => {
    draw();
    fireEvent.click(screen.getAllByTestId('chart-track')[0]);
    expect(readout()).toContain('-50');
    expect(readout()).toContain('Refunds · Jan');
    expect(readout()).not.toContain('%');
  });

  it('tapping a legend entry picks that series out across the bars, and again lets go', () => {
    draw();
    const rent = screen.getAllByTestId('chart-legend-item')[1];
    fireEvent.click(rent);
    expect(rent.getAttribute('aria-pressed')).toBe('true');
    expect(readout()).toContain('2,400');
    expect(readout()).toContain('Rent, all bars');
    expect(segs().filter(s => !s.classList.contains('dim')).every(s => s.dataset.series === '1')).toBe(true);
    fireEvent.click(rent);
    expect(rent.getAttribute('aria-pressed')).toBe('false');
    expect(segs().some(s => s.classList.contains('dim'))).toBe(false);
  });

  it('carries every value in a table', () => {
    draw();
    const table = within(screen.getByTestId('chart-table'));
    const rows = table.getAllByRole('row').map(r => Array.from(r.children).map(c => c.textContent));
    expect(rows).toEqual([
      ['', 'Jan', 'Feb', '3'],
      ['Refunds', '-50', '', '-20'],
      ['Rent', '800', '800', '800'],
      ['Series 3', '300', '350', '250'],
      ['Total', '1,050', '1,150', '1,030'],
    ]);
  });

  it('says so when the cells hold no numbers', () => {
    draw({ labels: ['Jan'], series: [{ id: 'r2', name: 'Rent', values: [null] }] });
    expect(screen.getByTestId('chart-empty')).toBeTruthy();
    expect(screen.queryByTestId('chart')).toBeNull();
  });
});
