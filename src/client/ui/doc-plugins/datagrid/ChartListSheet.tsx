import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import type { DataGridChart } from '../../../../shared/schemas/datagrid';

/**
 * The active sheet's charts: the way to one whose cell is hidden or far away,
 * and where a new one is made on a phone. Tapping a chart shows it; "Add chart"
 * makes one from the current selection.
 */
export function ChartListSheet({ open, onOpenChange, charts, describe, canEdit, canAdd, onOpenChart, onAdd }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  charts: Record<string, DataGridChart> | undefined;
  /** A1 text for the cell a chart is on, and for the cells it reads. */
  describe: (chart: DataGridChart) => { cell: string; range: string };
  canEdit: boolean;
  /** A cell is selected, so a new chart has somewhere to go. */
  canAdd: boolean;
  onOpenChart: (chartId: string) => void;
  onAdd: () => void;
}) {
  // By title, then id: the same order for everyone, whoever added which.
  const entries = Object.entries(charts ?? {}).sort((a, b) =>
    (a[1].title ?? '').localeCompare(b[1].title ?? '') || (a[0] < b[0] ? -1 : 1));
  const go = (fn: () => void) => { onOpenChange(false); fn(); };
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="max-h-[85vh] p-4 overflow-y-auto">
        <div data-testid="chart-list">
          <SheetHeader>
            <SheetTitle className="pr-8">Charts</SheetTitle>
          </SheetHeader>
          {entries.length === 0 && (
            <p className="mt-2 text-sm text-on-surface-variant">
              No charts on this sheet. A chart draws a range of cells as stacked bars;
              it sits on a cell, and tapping that cell shows it.
            </p>
          )}
          <md-list style={{ background: 'transparent' }} className="mt-2">
            {entries.map(([id, chart]) => {
              const { cell, range } = describe(chart);
              return (
                <md-list-item key={id} type="button" data-testid={`chart-item-${id}`} onClick={() => go(() => onOpenChart(id))}>
                  <md-icon slot="start">bar_chart</md-icon>
                  <div slot="headline" className="truncate">{chart.title || 'Chart'}</div>
                  <div slot="supporting-text" className="truncate">On {cell} · reads {range}</div>
                </md-list-item>
              );
            })}
            {canEdit && (
              <>
                {entries.length > 0 && <md-divider role="separator" />}
                <md-list-item
                  type="button"
                  data-testid="chart-add"
                  disabled={!canAdd || undefined}
                  onClick={canAdd ? () => go(onAdd) : undefined}
                >
                  <md-icon slot="start">add</md-icon>
                  <div slot="headline">Add chart</div>
                  <div slot="supporting-text">
                    {canAdd ? 'From the selected cells' : 'Select the cells to chart first'}
                  </div>
                </md-list-item>
              </>
            )}
          </md-list>
        </div>
      </SheetContent>
    </Sheet>
  );
}
