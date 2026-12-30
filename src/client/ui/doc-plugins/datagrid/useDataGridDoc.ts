import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { Dispatch, StateUpdater } from 'preact/hooks';
import { subscribeQuery } from '../../worker-api';
import { createHfBridge } from './hf-bridge';
import type { HfBridge, MCResults, CondFormatResults, ValidationLists, SheetSizes } from './hf-bridge';
import { sortedEntries } from './helpers';
import type { ChartDataMap } from './charts';
import type { ProgressStore } from './hf-progress';

// Lightweight metadata query — returns doc name and each sheet's name/index/hidden plus row/col ordering (no cell data)
export const META_QUERY = '{ "@type": .["@type"], name: (.name // "Spreadsheet"), sheets: (.sheets | to_entries | map({ key: .key, value: { name: .value.name, index: .value.index, hidden: .value.hidden, rows: (.value.rows | to_entries | sort_by(.value.index) | map(.key)), cols: (.value.columns | to_entries | sort_by(.value.index) | map(.key)) } }) | from_entries) }';

// Active sheet query template — returns the full sheet object for the current sheet
export function sheetQuery(sheetId: string): string {
  return `.sheets["${sheetId}"]`;
}

export type DataGridDocMeta = {
  '@type': string;
  name: string;
  sheets: Record<string, { name: string; index: number; hidden?: boolean; rows?: string[]; cols?: string[] }>;
};

export type DataGridDocRefs = {
  hfBridgeRef: { current: HfBridge | null };
  computedValuesRef: { current: Map<string, string | number> };
  errorMessagesRef: { current: Map<string, string> };
  spillTargetsRef: { current: Set<string> };
  cutOffRef: { current: SheetSizes };
  condFormatResultsRef: { current: CondFormatResults | null };
  /** ruleId → choices, from the worker (sheet.dataValidations). */
  validationListsRef: { current: ValidationLists };
  /** chartId → values, from the worker (sheet.charts), for the charts being shown. */
  chartDataRef: { current: ChartDataMap };
  activeSheetRef: { current: any };
  activeSheetUnsubRef: { current: (() => void) | null };
  docMetaRef: { current: DataGridDocMeta | null };
};

/** What there is to show; the grid draws only when `ready`. */
export type DataGridState =
  | { kind: 'loading' }
  /** The document has no sheets — version 1 of every import, before its sheets are added. */
  | { kind: 'empty' }
  | { kind: 'error'; message: string }
  | { kind: 'ready' };

/**
 * Load the document: set up the HyperFormula bridge, subscribe to the
 * lightweight metadata (doc name + sheet list), and show a sheet. `subscribeSheet`
 * is the one way to change sheet, here and in the sheet-management handlers: it
 * moves the active-sheet subscription, the HF worker and `currentSheetId` together.
 *
 * A sheet is picked whenever the metadata has one and none is showing, not just
 * on the first result: that one can be a stale cached list, or a version of the
 * document from before it had any sheets.
 */
export function useDataGridDoc(opts: {
  docId?: string;
  initialSheetId: string | undefined;
  history: { onNewHeads(heads: string[]): void };
  onHeadsUpdate: (heads: string[]) => void;
  setCurrentSheetId: Dispatch<StateUpdater<string | null>>;
  setRawDoc: Dispatch<StateUpdater<any>>;
  setGridName: Dispatch<StateUpdater<string>>;
  setMcResults: Dispatch<StateUpdater<MCResults | null>>;
  setTick: Dispatch<StateUpdater<number>>;
  progress: ProgressStore;
  refs: DataGridDocRefs;
}): { subscribeSheet: (id: string) => void; state: DataGridState } {
  const { docId, initialSheetId, history, onHeadsUpdate } = opts;
  const { setCurrentSheetId, setRawDoc, setGridName, setMcResults, setTick, progress } = opts;
  const {
    hfBridgeRef, computedValuesRef, errorMessagesRef, spillTargetsRef, cutOffRef,
    condFormatResultsRef, validationListsRef, chartDataRef, activeSheetRef, activeSheetUnsubRef, docMetaRef,
  } = opts.refs;

  const [error, setError] = useState<string | null>(null);
  /** The sheet being shown, and whether the metadata has listed it yet — one
   *  just added has not been, which must not read as deleted. */
  const shownRef = useRef<{ id: string; listed: boolean } | null>(null);

  const subscribeSheet = useCallback((id: string) => {
    if (!docId) return;
    activeSheetUnsubRef.current?.();
    activeSheetRef.current = null;
    shownRef.current = { id, listed: !!docMetaRef.current?.sheets[id] };
    setError(null);
    setCurrentSheetId(id);
    hfBridgeRef.current?.watch(docId, id);
    activeSheetUnsubRef.current = subscribeQuery(docId, sheetQuery(id), (sheetResult) => {
      activeSheetRef.current = sheetResult;
      setError(null);
      setTick(t => t + 1);
    }, setError);
  }, [docId, activeSheetUnsubRef, activeSheetRef, docMetaRef, hfBridgeRef, setCurrentSheetId, setTick]);

  useEffect(() => {
    if (!docId) return;

    let mounted = true;

    // Set up HF bridge for formula evaluation
    const bridge = createHfBridge(subscribeQuery);
    hfBridgeRef.current = bridge;
    const unsubValues = bridge.onComputedValues((values, spillTargets, errors, cutOff) => {
      computedValuesRef.current = values;
      errorMessagesRef.current = errors;
      spillTargetsRef.current = spillTargets;
      cutOffRef.current = cutOff;
      if (mounted) setTick(t => t + 1);
    });
    const unsubMC = bridge.onMCResults((results) => {
      if (mounted) setMcResults(results);
    });
    const unsubCF = bridge.onCondFormatResults((results) => {
      condFormatResultsRef.current = results;
      if (mounted) setTick(t => t + 1);
    });
    const unsubDV = bridge.onValidationLists((lists) => {
      validationListsRef.current = lists;
      if (mounted) setTick(t => t + 1);
    });
    const unsubCharts = bridge.onChartData((charts) => {
      chartDataRef.current = charts;
      if (mounted) setTick(t => t + 1);
    });
    const unsubProgress = bridge.onProgress(progress.set);

    // Subscription 1: lightweight metadata (doc name + sheet list)
    const unsubMeta = subscribeQuery(docId, META_QUERY, (result, heads) => {
      if (!mounted || !result) return;

      setRawDoc(result);
      docMetaRef.current = result;
      setError(null);

      const shown = shownRef.current;
      if (shown && result.sheets[shown.id]) {
        shown.listed = true;
      } else if (!shown || shown.listed) {
        // Nothing showing, or what was is gone from this version. With no sheet
        // to go to, stay subscribed: a later version may bring it back.
        const next = initialSheetId && result.sheets[initialSheetId]
          ? initialSheetId
          : (sortedEntries(result.sheets) as [string, unknown][])[0]?.[0];
        if (next) subscribeSheet(next);
      }

      if (result.name) setGridName(result.name);
      document.title = (result.name || 'Spreadsheet') + ' - Spreadsheet';
      history.onNewHeads(heads);
      onHeadsUpdate(heads);
      setTick(t => t + 1);
    }, (message) => { if (mounted) setError(message); });

    return () => {
      mounted = false;
      shownRef.current = null;
      unsubMeta();
      activeSheetUnsubRef.current?.();
      activeSheetUnsubRef.current = null;
      unsubValues();
      unsubMC();
      unsubCF();
      unsubDV();
      unsubCharts();
      unsubProgress();
      progress.set(null);
      bridge.destroy();
      hfBridgeRef.current = null;
    };
  }, [docId]);

  const meta = docMetaRef.current;
  const state: DataGridState = error !== null ? { kind: 'error', message: error }
    : !meta ? { kind: 'loading' }
    : Object.keys(meta.sheets).length === 0 ? { kind: 'empty' }
    : !activeSheetRef.current ? { kind: 'loading' }
    : { kind: 'ready' };
  return { subscribeSheet, state };
}
