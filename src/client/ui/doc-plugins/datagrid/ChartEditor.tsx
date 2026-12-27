import { MdTextField } from '@/components/ui/md-text-field';
import { MdSelect } from '@/components/ui/md-select';
import { PropertySheet, SheetActions, SheetActionItem } from '../../common/PropertySheet';
import type { PropertyDef } from '../../common/PropertySheet';
import { FieldEditor } from '../../common/FieldEditor';
import type { DataGridChart } from '../../../../shared/schemas/datagrid';
import type { SheetIdLookup, SheetLinesLookup } from './data-validation';
import {
  parseChartRange, formatChartRange, flipChartSource, formatAnchor, parseAnchor,
  shapeOf, seriesOrder, nextSeries, NEW_CHART_SHAPE,
  createChartChange, setChartTitleChange, setChartAnchorChange, setChartDataChange, deleteChartChange,
  type ChartRangeShape,
} from './charts';

/** A chart that does not exist yet: the cells the selection suggests for it,
 *  and the cell its icon will go on. */
export interface ChartDraft {
  rangeText: string;
  anchorRow: string;
  anchorCol: string;
}

const SERIES_IN_OPTIONS = [
  { value: 'rows', label: 'Rows' },
  { value: 'columns', label: 'Columns' },
];

/** How a range is read, in words, under the field it is typed into. */
function rangeHelp(shape: ChartRangeShape): string {
  const byRows = shape.seriesIn === 'rows';
  return [
    `One series per ${byRows ? 'row' : 'column'}.`,
    shape.hasLabels ? `The first ${byRows ? 'row' : 'column'} labels the bars.` : '',
    shape.hasNames ? `The first ${byRows ? 'column' : 'row'} names the series.` : '',
  ].filter(Boolean).join(' ');
}

export interface ChartEditorProps {
  open: boolean;
  docId: string | undefined;
  sheetId: string;
  chartId: string;
  /** The stored chart; undefined while a new one has not been created yet. */
  chart: DataGridChart | undefined;
  /** For a new chart: what the selection suggests. */
  draft: ChartDraft | null;
  /** The chart's own sheet, for the cell its icon is on. */
  sortedRowIds: string[];
  sortedColIds: string[];
  sheetName: (sheetId: string) => string | undefined;
  sheetIdLookup: SheetIdLookup;
  sheetLines: SheetLinesLookup;
  canEdit: boolean;
  mutate: (fn: (d: any, ...args: any[]) => void, args: unknown[]) => void;
  onClose: () => void;
  /** A new chart was just created: show it. */
  onCreated: () => void;
  /** The chart was just deleted: there is nothing to go back to. */
  onDeleted: () => void;
}

/**
 * One chart: its title, the cells it reads, which way its series run, and the
 * cell it is shown on. Title, range and cell are single-field transactional
 * panes (one Save, one change); the direction is a dropdown. A new chart opens
 * straight on "Data range", filled in from the selection: its Save creates the
 * chart — one change — and Cancel there leaves nothing behind.
 */
export function ChartEditor({
  open, docId, sheetId, chartId, chart, draft,
  sortedRowIds, sortedColIds, sheetName, sheetIdLookup, sheetLines,
  canEdit, mutate, onClose, onCreated, onDeleted,
}: ChartEditorProps) {
  const isNew = !chart;
  // A range typed for an existing chart is read the way the chart reads its cells.
  const shape = chart ? shapeOf(chart.source) : NEW_CHART_SHAPE;
  const seriesLines = chart ? seriesOrder(chart.series) : [];
  const rangeText = chart
    ? formatChartRange(chart.source, seriesLines, sheetName, sheetLines)
    : draft?.rangeText ?? '';
  const anchorText = chart ? formatAnchor(chart, sortedRowIds, sortedColIds) : '';
  const parseRange = (text: string) => parseChartRange(text, shape, sheetId, sheetIdLookup, sheetLines);
  // The other direction, when the chart's cells can be read that way at all.
  const flipped = chart ? flipChartSource(chart.source, seriesLines, sheetLines) : null;

  const properties: PropertyDef[] = [
    {
      id: 'chart-title',
      prop: 'title',
      label: 'Title',
      icon: 'title',
      summary: () => chart?.title ?? '',
      transactional: true,
      render: canEdit && !isNew ? ({ back }) => (
        <FieldEditor
          data-testid="chart-title"
          value={chart?.title ?? ''}
          onCancel={back}
          onSave={v => {
            mutate(setChartTitleChange, [sheetId, chartId, v.trim()]);
            back();
          }}
        >
          {({ value, onInput, save }) => (
            <MdTextField label="Title" data-testid="chart-title" value={value} onInput={onInput} onEnter={save} />
          )}
        </FieldEditor>
      ) : undefined,
    },
    {
      id: 'chart-range',
      prop: 'source',
      label: 'Data range',
      icon: 'table_chart',
      summary: () => rangeText,
      transactional: true,
      render: canEdit ? ({ back }) => (
        <FieldEditor
          data-testid="chart-range"
          value={rangeText}
          validate={v => parseRange(v) !== null}
          // Nothing exists yet for a new chart, so backing out closes it.
          onCancel={isNew ? onClose : back}
          onSave={v => {
            const parsed = parseRange(v);
            if (!parsed) return;
            if (!chart) {
              if (!draft) return;
              const created: DataGridChart = {
                type: 'stackedBar',
                anchorRow: draft.anchorRow,
                anchorCol: draft.anchorCol,
                source: parsed.source,
                series: nextSeries(undefined, parsed.seriesLines),
              };
              mutate(createChartChange, [sheetId, chartId, created]);
              onCreated();
              return;
            }
            // The same text is the same cells: nothing to write.
            if (v.trim() !== rangeText) {
              mutate(setChartDataChange, [sheetId, chartId, parsed.source, nextSeries(chart.series, parsed.seriesLines)]);
            }
            back();
          }}
        >
          {({ value, onInput, save }) => (
            <MdTextField
              label="Cells"
              data-testid="chart-range"
              value={value}
              supportingText={`${rangeHelp(shape)} E.g. Data!A1:H12`}
              onInput={onInput}
              onEnter={save}
            />
          )}
        </FieldEditor>
      ) : undefined,
    },
    {
      id: 'chart-series-in',
      prop: 'series',
      label: 'Series are in',
      icon: 'swap_horiz',
      summary: () => (chart?.source.seriesIn === 'columns' ? 'Columns' : 'Rows'),
      hidden: isNew,
      render: canEdit && chart && flipped ? ({ back }) => (
        <MdSelect
          label="Series are in"
          data-testid="chart-series-in"
          value={chart.source.seriesIn}
          options={SERIES_IN_OPTIONS}
          onValueChange={v => {
            // The series become other lines altogether, so none keeps a colour.
            if (v !== chart.source.seriesIn) {
              mutate(setChartDataChange, [sheetId, chartId, flipped.source, nextSeries(undefined, flipped.seriesLines)]);
            }
            back();
          }}
        />
      ) : undefined,
    },
    {
      id: 'chart-anchor',
      prop: ['anchorRow', 'anchorCol'],
      label: 'Shown on cell',
      icon: 'location_on',
      summary: () => anchorText,
      transactional: true,
      hidden: isNew,
      render: canEdit && !isNew ? ({ back }) => (
        <FieldEditor
          data-testid="chart-anchor"
          value={anchorText === '?' ? '' : anchorText}
          validate={v => parseAnchor(v, sortedRowIds, sortedColIds) !== null}
          onCancel={back}
          onSave={v => {
            const next = parseAnchor(v, sortedRowIds, sortedColIds);
            if (next) mutate(setChartAnchorChange, [sheetId, chartId, next.anchorRow, next.anchorCol]);
            back();
          }}
        >
          {({ value, onInput, save }) => (
            <MdTextField
              label="Cell"
              data-testid="chart-anchor"
              value={value}
              supportingText="A cell on this sheet, e.g. K20. Tapping it shows the chart."
              onInput={onInput}
              onEnter={save}
            />
          )}
        </FieldEditor>
      ) : undefined,
    },
  ];

  return (
    <PropertySheet
      open={open}
      title={isNew ? 'New chart' : 'Chart'}
      data-testid="chart-editor"
      // A chart not created yet is at no path in the document.
      presence={isNew ? null : { docId, path: ['sheets', sheetId, 'charts', chartId] }}
      properties={properties}
      initialDetailId={isNew ? 'chart-range' : null}
      onClose={onClose}
      footer={canEdit && !isNew ? (
        <SheetActions>
          <SheetActionItem
            icon="delete"
            label="Delete chart"
            destructive
            data-testid="chart-delete"
            onClick={() => { mutate(deleteChartChange, [sheetId, chartId]); onDeleted(); }}
          />
        </SheetActions>
      ) : undefined}
    />
  );
}
