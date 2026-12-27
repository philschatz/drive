import type { Dispatch, StateUpdater } from 'preact/hooks';
import { ConditionalFormatSheet } from './ConditionalFormatSheet';
import { FormatSheet } from './FormatSheet';
import { ColorSheet, type ColorTarget } from './ColorSheet';
import { PickerSheet } from '@/common/PickerSheet';
import { NUMBER_FORMAT_OPTIONS, FONT_FAMILY_OPTIONS } from './format-presets';
import { FormulaInsertSheet } from './FormulaInsertSheet';
import { HeaderContextMenu, type HeaderMenuPage } from './HeaderContextMenu';
import { ResizeSheet } from './ResizeSheet';
import { SheetListSheet } from './SheetListSheet';
import { SheetOptionsSheet } from './SheetOptionsSheet';
import { applyFreezeCount, applyItemSize } from './sheet-actions';
import { applyFormatToSelection } from './commands';
import type { GridCommandContext, GridCommandsApi } from './commands';
import type { DataGridDocMeta } from './useDataGridDoc';
import type { DataGridCellFormat, DataGridChart } from '../../../../shared/schemas/datagrid';
import type { ValidationLists } from './hf-bridge';
import { ChoicePickerSheet } from './ChoicePickerSheet';
import { DataValidationSheet } from './DataValidationSheet';
import { DataValidationEditor } from './DataValidationEditor';
import {
  formatA1Ranges, formatSourceRef,
  type CellRange, type SheetIdLookup, type SheetLinesLookup,
} from './data-validation';
import { ChartPanel } from './ChartPanel';
import { ChartListSheet } from './ChartListSheet';
import { ChartEditor, type ChartDraft } from './ChartEditor';
import { formatAnchor, formatChartRange, seriesOrder, type ChartDataMap } from './charts';

export type GridSelectionRange = { minCol: number; maxCol: number; minRow: number; maxRow: number } | null;
export type GridSheetOrder = { id: string; name: string; hidden?: boolean }[];
export type GridHeaderMenu = { kind: 'row' | 'col'; anchor: HTMLElement; page: HeaderMenuPage } | null;

/** Which dropdown surface is open: a cell's choices, the sheet's list of
 *  dropdowns, or one dropdown's editor (a freshly minted id for a new one). */
export type DropdownUi =
  | { kind: 'pick'; col: number; row: number; ruleId: string }
  | { kind: 'list' }
  | { kind: 'edit'; ruleId: string; newRanges: Record<string, CellRange> | null }
  | null;

/** Everything the dropdown sheets need, as one prop. */
export interface GridDropdown {
  ui: DropdownUi;
  setUi: (ui: DropdownUi) => void;
  /** Choices per rule id, as the HyperFormula worker last read them. */
  lists: ValidationLists;
  /** The value shown in the cell the picker is open on. */
  pickCurrent: string;
  /** Write a picked choice ('' = clear) into a cell. */
  onPick: (col: number, row: number, value: string) => void;
  /** Open a new dropdown over the selection. */
  onAdd: () => void;
  sheetName: (sheetId: string) => string | undefined;
  sheetIdLookup: SheetIdLookup;
  sheetLines: SheetLinesLookup;
}

/** Which chart surface is open: some charts (a cell's, or one picked from the
 *  list), the sheet's list of charts, or one chart's editor (a freshly minted
 *  id and a draft for a new one). */
export type ChartUi =
  /** `fresh`: just created here, so the document as this tab sees it may not
   *  hold it yet — not to be taken for a chart someone deleted. */
  | { kind: 'view'; chartIds: string[]; fresh?: boolean }
  | { kind: 'list' }
  | { kind: 'edit'; chartId: string; draft: ChartDraft | null }
  | null;

/** Everything the chart sheets need, as one prop. */
export interface GridChart {
  ui: ChartUi;
  setUi: (ui: ChartUi) => void;
  /** Values per chart id, as the HyperFormula worker last read them. */
  data: ChartDataMap;
  /** Start a new chart from the selection. */
  onAdd: () => void;
}

/**
 * The stacked bottom sheets the datagrid can open (formatting, sheets, resize,
 * header menu, …). Pure pass-through — all open-state lives in DataGrid.
 */
export function GridSheets(props: {
  docId: string | undefined;
  dropdown: GridDropdown;
  chart: GridChart;
  mutate: GridCommandContext['mutate'];
  commands: GridCommandsApi;
  commandCtxRef: { current: GridCommandContext | null };
  canEdit: boolean;
  canEditRef: { current: boolean };
  currentSheet: any;
  currentSheetId: string | null;
  effectiveSheetId: string | null;
  meta: DataGridDocMeta | null;
  sheetOrder: GridSheetOrder;
  visibleSheetIds: string[];
  sortedRowIds: string[];
  sortedColIds: string[];
  visibleRowIds: string[];
  visibleColIds: string[];
  selectedCell: [number, number] | null;
  selectionRange: GridSelectionRange;
  currentCellFormat: DataGridCellFormat | undefined;
  frozenRowCount: number;
  frozenColCount: number;
  resizeKind: 'row' | 'col' | null;
  resizeTargetIds: string[];
  resizeCurrentSize: number | null;
  formulaNames: string[];
  headerMenu: GridHeaderMenu;
  condFormatOpen: boolean;
  sheetListOpen: boolean;
  sheetOptionsOpen: boolean;
  formatSheetOpen: boolean;
  numFmtOpen: boolean;
  fontFamilyOpen: boolean;
  colorTarget: ColorTarget | null;
  formulaInsertOpen: boolean;
  onOpenChangeCondFormat: Dispatch<StateUpdater<boolean>>;
  onOpenChangeSheetList: Dispatch<StateUpdater<boolean>>;
  onOpenChangeSheetOptions: Dispatch<StateUpdater<boolean>>;
  onOpenChangeFormat: Dispatch<StateUpdater<boolean>>;
  onOpenChangeNumFmt: Dispatch<StateUpdater<boolean>>;
  onOpenChangeFontFamily: Dispatch<StateUpdater<boolean>>;
  onOpenChangeColor: Dispatch<StateUpdater<ColorTarget | null>>;
  onOpenChangeFormulaInsert: Dispatch<StateUpdater<boolean>>;
  onHeaderMenuChange: Dispatch<StateUpdater<GridHeaderMenu>>;
  onResizeKindChange: Dispatch<StateUpdater<'row' | 'col' | null>>;
  onContextMenuClose: () => void;
  onPickSheet: (id: string) => void;
  onUnhideSheet: (id: string) => void;
  onRenameSheet: (id: string, name: string) => void;
  onMoveSheet: (id: string, dir: -1 | 1) => void;
  onHideSheet: (id: string) => void;
  onDeleteSheet: (id: string) => void;
  onInsertFunction: (name: string) => void;
}) {
  const {
    docId, dropdown, chart, mutate, commands, commandCtxRef, canEdit, canEditRef,
    currentSheet, currentSheetId, effectiveSheetId, meta,
    sheetOrder, visibleSheetIds, sortedRowIds, sortedColIds,
    visibleRowIds, visibleColIds, selectedCell, selectionRange, currentCellFormat,
    frozenRowCount, frozenColCount, resizeKind, resizeTargetIds, resizeCurrentSize,
    formulaNames, headerMenu,
    condFormatOpen, sheetListOpen, sheetOptionsOpen, formatSheetOpen,
    numFmtOpen, fontFamilyOpen, colorTarget, formulaInsertOpen,
    onOpenChangeCondFormat, onOpenChangeSheetList, onOpenChangeSheetOptions,
    onOpenChangeFormat, onOpenChangeNumFmt, onOpenChangeFontFamily,
    onOpenChangeColor, onOpenChangeFormulaInsert,
    onHeaderMenuChange, onResizeKindChange, onContextMenuClose,
    onPickSheet, onUnhideSheet, onRenameSheet,
    onMoveSheet, onHideSheet, onDeleteSheet, onInsertFunction,
  } = props;

  return (
    <>
      <ConditionalFormatSheet
        open={condFormatOpen}
        onOpenChange={onOpenChangeCondFormat}
        rules={currentSheet?.conditionalFormats}
        sortedRowIds={sortedRowIds}
        sortedColIds={sortedColIds}
        currentSheetId={currentSheetId ?? ''}
        mutate={mutate}
        selectedCell={selectedCell}
        selectionRange={selectionRange}
        visibleRowIds={visibleRowIds}
        visibleColIds={visibleColIds}
      />
      <DropdownSheets
        dropdown={dropdown}
        docId={docId}
        canEdit={canEdit}
        mutate={mutate}
        rules={currentSheet?.dataValidations}
        sheetId={effectiveSheetId}
        sortedRowIds={sortedRowIds}
        sortedColIds={sortedColIds}
        hasSelection={selectedCell !== null}
      />
      <ChartSheets
        chart={chart}
        lookups={dropdown}
        docId={docId}
        canEdit={canEdit}
        mutate={mutate}
        charts={currentSheet?.charts}
        sheetId={effectiveSheetId}
        sortedRowIds={sortedRowIds}
        sortedColIds={sortedColIds}
        hasSelection={selectedCell !== null}
      />
      <FormulaInsertSheet
        open={formulaInsertOpen}
        onOpenChange={onOpenChangeFormulaInsert}
        customFunctionNames={formulaNames}
        onInsert={onInsertFunction}
      />
      {/* Row/column header menu — long-press (touch) or right-click. */}
      <HeaderContextMenu
        kind={headerMenu?.kind ?? 'row'}
        anchor={headerMenu?.anchor ?? null}
        page={headerMenu?.page ?? 'main'}
        onPageChange={(page) => onHeaderMenuChange(m => m && { ...m, page })}
        onClose={() => { onHeaderMenuChange(null); onContextMenuClose(); }}
        resolveCommand={commands.resolveById}
        onResize={() => { const k = headerMenu?.kind ?? 'row'; onHeaderMenuChange(null); onResizeKindChange(k); }}
      />
      <ResizeSheet
        open={resizeKind !== null}
        onOpenChange={(o) => { if (!o) onResizeKindChange(null); }}
        kind={resizeKind ?? 'row'}
        count={resizeTargetIds.length}
        currentSize={resizeCurrentSize}
        onApply={(size) => {
          if (effectiveSheetId && resizeKind) {
            applyItemSize(mutate, effectiveSheetId, resizeKind, resizeTargetIds, size);
          }
        }}
      />
      <FormatSheet
        open={formatSheetOpen}
        onOpenChange={onOpenChangeFormat}
        currentFormat={currentCellFormat}
        onApply={(patch) => {
          if (commandCtxRef.current) applyFormatToSelection(commandCtxRef.current, patch);
        }}
        onClear={() => commands.resolveById('clear-formatting').execute()}
        onOpenConditional={() => onOpenChangeCondFormat(true)}
        onOpenDropdowns={() => dropdown.setUi({ kind: 'list' })}
        onOpenCharts={() => chart.setUi({ kind: 'list' })}
        onOpenColor={onOpenChangeColor}
        onOpenNumberFormat={() => onOpenChangeNumFmt(true)}
        onOpenFontFamily={() => onOpenChangeFontFamily(true)}
      />
      {/* The two long single-selects, as sibling sheets over the format sheet — same
          arrangement as the colour picker, so the format sheet stays put behind them
          and formatting remains iterative. */}
      <PickerSheet
        open={numFmtOpen}
        onOpenChange={onOpenChangeNumFmt}
        title="Number format"
        options={NUMBER_FORMAT_OPTIONS}
        value={currentCellFormat?.numFmt ?? 'auto'}
        onPick={(v) => {
          if (commandCtxRef.current) {
            applyFormatToSelection(commandCtxRef.current, { numFmt: v === 'auto' ? undefined : v });
          }
        }}
        data-testid="number-format-sheet"
      />
      <PickerSheet
        open={fontFamilyOpen}
        onOpenChange={onOpenChangeFontFamily}
        title="Font"
        options={FONT_FAMILY_OPTIONS}
        value={currentCellFormat?.fontFamily ?? 'Default'}
        onPick={(v) => {
          if (commandCtxRef.current) {
            applyFormatToSelection(commandCtxRef.current, { fontFamily: v === 'Default' ? undefined : v });
          }
        }}
        data-testid="font-family-sheet"
      />
      {/* Colour-only picker, shared by the bottom bar and the format sheet. */}
      <ColorSheet
        target={colorTarget}
        onOpenChange={(o) => { if (!o) onOpenChangeColor(null); }}
        textColor={currentCellFormat?.textColor}
        bgColor={currentCellFormat?.bgColor}
        onApply={(target, color) => {
          if (!commandCtxRef.current) return;
          applyFormatToSelection(commandCtxRef.current,
            target === 'fill' ? { bgColor: color } : { textColor: color });
        }}
        onOpenConditional={() => onOpenChangeCondFormat(true)}
      />
      <SheetListSheet
        open={sheetListOpen}
        onOpenChange={onOpenChangeSheetList}
        sheets={sheetOrder}
        currentSheetId={effectiveSheetId ?? ''}
        readOnly={!canEdit}
        onPick={onPickSheet}
      />
      {effectiveSheetId && (
        <SheetOptionsSheet
          open={sheetOptionsOpen}
          onOpenChange={onOpenChangeSheetOptions}
          sheetId={effectiveSheetId}
          sheetName={meta?.sheets?.[effectiveSheetId]?.name ?? ''}
          onRename={onRenameSheet}
          canMoveLeft={visibleSheetIds.indexOf(effectiveSheetId) > 0}
          canMoveRight={visibleSheetIds.indexOf(effectiveSheetId) >= 0 && visibleSheetIds.indexOf(effectiveSheetId) < visibleSheetIds.length - 1}
          onMove={onMoveSheet}
          canHide={visibleSheetIds.length > 1}
          onHide={onHideSheet}
          canDelete={sheetOrder.length > 1}
          onDelete={onDeleteSheet}
          frozenRows={frozenRowCount}
          frozenCols={frozenColCount}
          maxFrozenRows={Math.max(0, visibleRowIds.length - 1)}
          maxFrozenCols={Math.max(0, visibleColIds.length - 1)}
          onSetFrozen={(kind, count) => {
            if (effectiveSheetId) applyFreezeCount(mutate, effectiveSheetId, kind, count);
          }}
        />
      )}
    </>
  );
}

/** The choice picker, the list of the sheet's dropdowns, and a dropdown's editor. */
function DropdownSheets({
  dropdown, docId, canEdit, mutate, rules, sheetId, sortedRowIds, sortedColIds, hasSelection,
}: {
  dropdown: GridDropdown;
  docId: string | undefined;
  canEdit: boolean;
  mutate: GridCommandContext['mutate'];
  rules: Record<string, any> | undefined;
  sheetId: string | null;
  sortedRowIds: string[];
  sortedColIds: string[];
  hasSelection: boolean;
}) {
  const { ui, setUi, lists, sheetName, sheetIdLookup, sheetLines } = dropdown;
  const close = (open: boolean) => { if (!open) setUi(null); };
  const pick = ui?.kind === 'pick' ? ui : null;
  const edit = ui?.kind === 'edit' ? ui : null;
  return (
    <>
      <ChoicePickerSheet
        open={pick !== null}
        onOpenChange={close}
        choices={pick ? lists.get(pick.ruleId) ?? null : null}
        current={dropdown.pickCurrent}
        canEdit={canEdit}
        onPick={(value) => { if (pick) dropdown.onPick(pick.col, pick.row, value); }}
        onEditRule={canEdit && pick ? () => setUi({ kind: 'edit', ruleId: pick.ruleId, newRanges: null }) : undefined}
      />
      <DataValidationSheet
        open={ui?.kind === 'list'}
        onOpenChange={close}
        rules={rules}
        describe={(rule) => ({
          cells: formatA1Ranges(rule.ranges, sortedRowIds, sortedColIds),
          source: formatSourceRef(rule.source, sheetName, sheetLines),
        })}
        canEdit={canEdit}
        canAdd={hasSelection}
        onOpenRule={(ruleId) => setUi({ kind: 'edit', ruleId, newRanges: null })}
        onAdd={dropdown.onAdd}
      />
      {/* Not an existing rule (deleted meanwhile, perhaps by a peer) and not a
          new one: there is nothing left to edit. */}
      {edit && sheetId && (edit.newRanges || rules?.[edit.ruleId]) && (
        <DataValidationEditor
          // A different rule is a different item: fresh panes and drafts.
          key={edit.ruleId}
          open
          docId={docId}
          sheetId={sheetId}
          ruleId={edit.ruleId}
          rule={rules?.[edit.ruleId]}
          newRanges={edit.newRanges}
          sortedRowIds={sortedRowIds}
          sortedColIds={sortedColIds}
          sheetName={sheetName}
          sheetIdLookup={sheetIdLookup}
          sheetLines={sheetLines}
          canEdit={canEdit}
          mutate={mutate}
          onClose={() => setUi(null)}
        />
      )}
    </>
  );
}

/** A cell's charts, the list of the sheet's charts, and a chart's editor. */
function ChartSheets({
  chart, lookups, docId, canEdit, mutate, charts, sheetId, sortedRowIds, sortedColIds, hasSelection,
}: {
  chart: GridChart;
  lookups: Pick<GridDropdown, 'sheetName' | 'sheetIdLookup' | 'sheetLines'>;
  docId: string | undefined;
  canEdit: boolean;
  mutate: GridCommandContext['mutate'];
  charts: Record<string, DataGridChart> | undefined;
  sheetId: string | null;
  sortedRowIds: string[];
  sortedColIds: string[];
  hasSelection: boolean;
}) {
  const { ui, setUi, data } = chart;
  const { sheetName, sheetIdLookup, sheetLines } = lookups;
  const close = (open: boolean) => { if (!open) setUi(null); };
  const view = ui?.kind === 'view' ? ui : null;
  const edit = ui?.kind === 'edit' ? ui : null;
  const shown = (view?.chartIds ?? []).flatMap(
    (id): [string, DataGridChart][] => (charts?.[id] ? [[id, charts[id]]] : []),
  );
  return (
    <>
      <ChartPanel
        open={view !== null}
        onOpenChange={close}
        charts={shown}
        pending={!!view?.fresh}
        data={data}
        sheetLines={sheetLines}
        canEdit={canEdit}
        onEdit={(chartId) => setUi({ kind: 'edit', chartId, draft: null })}
      />
      <ChartListSheet
        open={ui?.kind === 'list'}
        onOpenChange={close}
        charts={charts}
        describe={(c) => ({
          cell: formatAnchor(c, sortedRowIds, sortedColIds),
          range: formatChartRange(c.source, seriesOrder(c.series), sheetName, sheetLines),
        })}
        canEdit={canEdit}
        canAdd={hasSelection}
        onOpenChart={(chartId) => setUi({ kind: 'view', chartIds: [chartId] })}
        onAdd={chart.onAdd}
      />
      {/* Not an existing chart (deleted meanwhile, perhaps by a peer) and not a
          new one: there is nothing left to edit. */}
      {edit && sheetId && (edit.draft || charts?.[edit.chartId]) && (
        <ChartEditor
          // A different chart is a different item: fresh panes and drafts.
          key={edit.chartId}
          open
          docId={docId}
          sheetId={sheetId}
          chartId={edit.chartId}
          chart={charts?.[edit.chartId]}
          draft={edit.draft}
          sortedRowIds={sortedRowIds}
          sortedColIds={sortedColIds}
          sheetName={sheetName}
          sheetIdLookup={sheetIdLookup}
          sheetLines={sheetLines}
          canEdit={canEdit}
          mutate={mutate}
          // Closing the editor of a chart goes back to the chart, to see what
          // the edit did; a new one never created has nothing to go back to.
          onClose={() => setUi(charts?.[edit.chartId] ? { kind: 'view', chartIds: [edit.chartId] } : null)}
          onCreated={() => setUi({ kind: 'view', chartIds: [edit.chartId], fresh: true })}
          onDeleted={() => setUi(null)}
        />
      )}
    </>
  );
}
