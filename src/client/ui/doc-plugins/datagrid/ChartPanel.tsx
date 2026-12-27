import { useEffect, useState } from 'preact/hooks';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { SheetActions, SheetActionItem } from '../../common/SheetActionItem';
import type { DataGridChart } from '../../../../shared/schemas/datagrid';
import { StackedBarChart } from './StackedBarChart';
import { CHART_MAX_CELLS, chartCellCount, type ChartData, type ChartDataMap } from './charts';
import type { SheetLinesLookup } from './data-validation';

/** How long the wait for a chart's values may last before the panel says why. */
export const CHART_SLOW_AFTER_MS = 4000;

/**
 * The wait for a chart's values. It is usually over before it can be read. In
 * a large workbook it is not: the formula worker has to load every sheet the
 * chart's cells depend on first (90 s, on one with 26 sheets), and a line that
 * only says "working" for that long reads as stuck.
 */
function ChartLoading() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), CHART_SLOW_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <p className="mt-3 text-sm text-on-surface-variant" data-testid="chart-loading" role="status">
      Working out the chart…
      {slow && ' The sheets it reads are still loading. In a large spreadsheet that can take a minute or two.'}
    </p>
  );
}

/**
 * A cell's charts, as a bottom sheet: what tapping a chart cell opens. A chart
 * is drawn here and nowhere else, so nothing floats over the grid.
 *
 * `data` holds a chart's values once the HyperFormula worker has read its
 * cells (they may be on a sheet the grid has not loaded): until then the panel
 * says it is working, instead of showing an empty chart that looks like one
 * with no numbers. What the worker will never answer, the panel works out
 * itself from the sheet's lines: cells that are gone, or too many of them.
 */
export function ChartPanel({ open, onOpenChange, charts, pending, data, sheetLines, canEdit, onEdit }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The charts to show, as [id, chart]: those of the ones asked for that still exist. */
  charts: [string, DataGridChart][];
  /** A chart asked for was only just created: while none has arrived, the
   *  panel is waiting for it — it was not deleted. */
  pending?: boolean;
  data: ChartDataMap;
  sheetLines: SheetLinesLookup;
  canEdit: boolean;
  onEdit: (chartId: string) => void;
}) {
  const only = charts.length === 1 ? charts[0][1] : null;
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="max-h-[85vh] p-4 overflow-y-auto">
        {/* SheetContent doesn't forward extra props — testid goes on a wrapper.
            Capped, so a wide window does not stretch the bars across it. */}
        <div data-testid="chart-panel" className="mx-auto max-w-4xl">
          <SheetHeader>
            <SheetTitle className="pr-8 truncate" data-testid="chart-panel-title">
              {only ? only.title || 'Chart' : 'Charts'}
            </SheetTitle>
          </SheetHeader>
          {charts.length === 0 && (pending ? (
            <ChartLoading />
          ) : (
            <p className="mt-3 text-sm text-on-surface-variant" data-testid="chart-deleted">
              This chart was deleted.
            </p>
          ))}
          {charts.map(([id, chart]) => (
            <section key={id} className={only ? undefined : 'mt-4'} data-chart-id={id}>
              {!only && <h3 className="md-title-small">{chart.title || 'Chart'}</h3>}
              <ChartBody chart={chart} data={data.get(id)} sheetLines={sheetLines} canEdit={canEdit} />
              {canEdit && (
                <SheetActions>
                  <SheetActionItem icon="edit" label="Edit chart" data-testid="chart-edit" onClick={() => onEdit(id)} />
                </SheetActions>
              )}
            </section>
          ))}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function ChartBody({ chart, data, sheetLines, canEdit }: {
  chart: DataGridChart;
  data: ChartData | undefined;
  sheetLines: SheetLinesLookup;
  canEdit: boolean;
}) {
  const lines = sheetLines(chart.source.sheetId);
  const cells = lines ? chartCellCount(chart, lines) : null;
  if (cells === null) {
    return (
      <p className="mt-3 text-sm text-on-surface-variant" data-testid="chart-missing">
        The cells this chart reads are gone.{canEdit ? ' Give it another data range, or delete it.' : ''}
      </p>
    );
  }
  if (cells > CHART_MAX_CELLS) {
    return (
      <p className="mt-3 text-sm text-on-surface-variant" data-testid="chart-too-big">
        This chart reads too many cells to draw (more than {CHART_MAX_CELLS.toLocaleString('en-US')}).
      </p>
    );
  }
  if (!data) {
    return <ChartLoading />;
  }
  return <StackedBarChart series={chart.series} data={data} />;
}
