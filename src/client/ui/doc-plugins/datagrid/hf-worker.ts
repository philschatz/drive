/**
 * HyperFormula evaluation worker.
 *
 * Owns a persistent HyperFormula instance. Communicates with the automerge
 * worker via a MessageChannel port using the standard subscribe-query protocol.
 * Only subscribes to formula cells on the active sheet and their transitive
 * cross-sheet dependencies.
 */

import { CellValueDetailedType, type HyperFormula, type SimpleCellAddress } from 'hyperformula';
import { registerCustomFunctions, getDistributionRegistry, clearDistributionRegistry, buildEngine, currentDay } from './hf-functions';
import { settleDynamicArrays, onFormulaEvaluated } from './hf-lambda';
import { createProgressReporter } from './hf-progress';
import { buildSheetData, cellToHfValue, sortedEntries, internalToA1, a1ToInternal } from './helpers';
import { runMonteCarlo, type MCResults } from './monte-carlo';
import { sampleDistribution, computeStats, type DistributionInfo, type DistributionStats } from './distributions';
import { sheetStructureChanged, changedCellKeys, planMonteCarloBudget } from './hf-diff';
import { parseInternal, extractCellRefs, type FormulaAST, type CellRef } from './formula-parser';
import { listChoices, MAX_CHOICES } from './data-validation';
import { CHART_MAX_CELLS, type ChartData } from './charts';
import { createLogger } from '../../../../shared/logger';

const log = createLogger('hf-worker');

registerCustomFunctions();

const progress = createProgressReporter(p => (self as any).postMessage({ type: 'progress', progress: p }));
onFormulaEvaluated(progress.formula);

// --- Untrusted-content work caps (H9) ---
// A hostile shared sheet can contain a distribution function (=NORMAL(0,1)) or a
// customFormula conditional-format rule over a huge range; without caps these pin
// the worker. Caps bound the work and log (never silently drop) when they truncate.
const MC_SAMPLES = 500;
const MC_MAX_SAMPLED_CELLS = 2000;       // max cells tracked per Monte-Carlo iteration
const MC_MAX_TOTAL_SAMPLES = 400_000;    // max (cells × iterations) of Monte-Carlo work
const MC_MAX_DIST_CELLS = 500;           // max distinct distribution source cells
const COND_FORMAT_MAX_CELLS = 20_000;    // max cells evaluated across all customFormula rules
const VALIDATION_MAX_SOURCE_CELLS = 50_000; // max dropdown-source cells read across all rules

// --- Types ---

interface SheetInfo {
  name: string;
  rows: string[];
  cols: string[];
  cells: Record<string, { value: string }>;
}

interface CondFormatRuleMsg {
  id: string;
  conditionType: string;
  conditionValue?: string;
  ranges: { rangeRowStart: string; rangeRowEnd: string; rangeColStart: string; rangeColEnd: string }[];
}

/** A dropdown whose choices are read from a range (sheet.dataValidations). */
interface ValidationListMsg {
  id: string;
  source: { sheetId: string; rangeRowStart: string; rangeRowEnd: string; rangeColStart: string; rangeColEnd: string };
}

/** A chart whose values are read from its source (sheet.charts). */
interface ChartMsg {
  id: string;
  source: { sheetId: string; seriesIn: 'rows' | 'columns'; labelLine?: string; nameLine?: string; valueStart: string; valueEnd: string };
  /** The series' line ids, in stacking order. */
  series: string[];
}

type MainToHf =
  | { type: 'init'; port: MessagePort }
  | { type: 'watch'; docId: string; activeSheet: string }
  | { type: 'unwatch' }
  | { type: 'set-cell'; sheetId: string; rowId: string; colId: string; value: string }
  | { type: 'eval-cond-formats'; rules: CondFormatRuleMsg[] }
  | { type: 'eval-validation-lists'; rules: ValidationListMsg[] }
  | { type: 'eval-charts'; charts: ChartMsg[] };

// --- State ---

let port: MessagePort | null = null;
let hf: HyperFormula | null = null;
let docId = '';
let activeSheetId = '';

// Subscription IDs for the two automerge-worker queries
let formulaSubId = 0;
let depsSubId = 0;
let nextSubId = 1;

// Cached data from subscription 1 (formula cells on active sheet)
let formulaData: SheetInfo | null = null;

// Cached data from subscription 2 (dependency cells, any sheet)
const depsData = new Map<string, SheetInfo>();

// Set of dependency cell keys we're currently subscribed to,
// grouped by sheetId: Map<sheetId, Set<"rowId:colId">>
const depCells = new Map<string, Set<string>>();

// Cached conditional format rules with customFormula
let pendingCondFormatRules: CondFormatRuleMsg[] = [];

// The active sheet's dropdowns. Their source sheets are loaded like formula
// dependencies, so a list on another sheet (and the formulas feeding it) is
// computed here, where the main thread — which loads only the active sheet —
// cannot.
let pendingValidationRules: ValidationListMsg[] = [];

// The charts the main thread is showing. Like a dropdown's source, a chart's
// cells are usually on another sheet (often a hidden one built to feed it),
// which is loaded as a dependency while the chart is listed here.
let pendingCharts: ChartMsg[] = [];

// True from asking for a new set of dependency sheets until they arrive.
// Dependencies load in rounds: a sheet that arrives may name further sheets,
// which are asked for next. HF is rebuilt after every round, so cells show
// what is known so far and correct themselves. A chart is not posted until the
// last round: on a large workbook the rounds took 90 s, and the panel drew
// one series of fourteen, then bars missing a total, as if those were the data.
let depsAwaited = false;

/** The active sheet could not be read, so nothing more is on its way. */
let loadFailed = false;

/** Handle a message, then say what is still to come: more sheets, or nothing. */
function reporting(handle: () => void) {
  try {
    handle();
  } finally {
    if (docId && !loadFailed && (!formulaData || depsAwaited)) progress.loading();
    else progress.idle();
  }
}

/** Merge formula cells and dep cells into a unified view per sheet. */
function getMergedSheetData(): Map<string, SheetInfo> {
  const merged = new Map<string, SheetInfo>();

  // Start with formula data for the active sheet
  if (formulaData) {
    merged.set(activeSheetId, { ...formulaData, cells: { ...formulaData.cells } });
  }

  // Overlay dep cells
  for (const [sid, depInfo] of depsData) {
    const existing = merged.get(sid);
    if (existing) {
      // Merge dep cells into existing sheet (formula cells + dep cells)
      for (const [key, cell] of Object.entries(depInfo.cells)) {
        if (cell) existing.cells[key] = cell;
      }
    } else {
      merged.set(sid, { ...depInfo, cells: { ...depInfo.cells } });
    }
  }

  return merged;
}

// --- Helpers ---

/** Format a HyperFormula cell value, converting date/time serial numbers to strings. */
function formatCellValue(addr: { sheet: number; col: number; row: number }): { value: string | number | null; errorMessage?: string } {
  const computed = hf!.getCellValue(addr);
  if (computed == null) return { value: '' };
  if (typeof computed === 'object' && 'value' in computed) {
    return { value: String(computed.value), errorMessage: (computed as any).message || undefined };
  }
  if (typeof computed === 'number') {
    const detailedType = hf!.getCellValueDetailedType(addr);
    if (detailedType === CellValueDetailedType.NUMBER_DATE) {
      const d = hf!.numberToDate(computed) as { year: number; month: number; day: number };
      return { value: `${String(d.month).padStart(2, '0')}/${String(d.day).padStart(2, '0')}/${d.year}` };
    }
    if (detailedType === CellValueDetailedType.NUMBER_DATETIME) {
      const dt = hf!.numberToDateTime(computed) as { year: number; month: number; day: number; hours: number; minutes: number; seconds: number };
      return { value: `${String(dt.month).padStart(2, '0')}/${String(dt.day).padStart(2, '0')}/${dt.year} ${String(dt.hours).padStart(2, '0')}:${String(dt.minutes).padStart(2, '0')}` };
    }
    if (detailedType === CellValueDetailedType.NUMBER_TIME) {
      const t = hf!.numberToTime(computed) as { hours: number; minutes: number; seconds: number };
      return { value: `${String(t.hours).padStart(2, '0')}:${String(t.minutes).padStart(2, '0')}:${String(Math.round(t.seconds)).padStart(2, '0')}` };
    }
    return { value: computed };
  }
  if (typeof computed === 'string') return { value: computed };
  return { value: String(computed) };
}

/** Extract all cell refs from an internal-format formula, grouped by sheet ID.
 *  Parses the formula with the real parser, so ref-shaped text inside string
 *  literals is ignored. An unparseable formula yields no refs. */
function extractRefs(formula: string, currentSheetId: string): Map<string, Set<string>> {
  const refs = new Map<string, Set<string>>();

  let ast: FormulaAST;
  try {
    ast = parseInternal(formula);
  } catch {
    return refs;
  }

  const addRef = (ref: CellRef) => {
    if (ref.row.id === '*' || ref.col.id === '*') {
      // Whole-row/column ref: no specific cell IDs, but a cross-sheet one
      // (S{sheetId} part) still pins the sheet dependency.
      if (ref.sheet && !refs.has(ref.sheet.id)) refs.set(ref.sheet.id, new Set());
      return;
    }
    const sheetId = ref.sheet?.id ?? currentSheetId;
    if (!refs.has(sheetId)) refs.set(sheetId, new Set());
    refs.get(sheetId)!.add(`${ref.row.id}:${ref.col.id}`);
  };

  for (const node of extractCellRefs(ast)) {
    if (node.type === 'range') {
      addRef(node.from);
      addRef(node.to);
    } else {
      addRef(node);
    }
  }

  return refs;
}

/** Build the jq query for all cells on the active sheet. */
function buildFormulaQuery(sheetId: string): string {
  // Returns all cells (not just formulas) because HyperFormula needs input values
  // that formulas reference. Cross-sheet deps are handled by subscription 2.
  return `.sheets["${sheetId}"] | { name, rows: (.rows | to_entries | sort_by(.value.index) | map(.key)), cols: (.columns | to_entries | sort_by(.value.index) | map(.key)), cells }`;
}

/** Build a jq query for cross-sheet dependency cells.
 *  Fetches ALL cells for each dependency sheet because extractRefs only captures
 *  range endpoints, but HyperFormula needs every cell within a range (e.g. SUMIFS). */
function buildDepsQuery(deps: Map<string, Set<string>>): string | null {
  if (deps.size === 0) return null;
  const parts: string[] = [];
  for (const [sheetId] of deps) {
    if (sheetId === activeSheetId) continue; // active sheet cells are in subscription 1
    parts.push(`"${sheetId}": (.sheets["${sheetId}"] | { name, rows: (.rows | to_entries | sort_by(.value.index) | map(.key)), cols: (.columns | to_entries | sort_by(.value.index) | map(.key)), cells })`);
  }
  if (parts.length === 0) return null;
  return `{ ${parts.join(', ')} }`;
}

/** Subscribe to a jq query on the automerge worker via the port. */
function subscribe(filter: string): number {
  const subId = nextSubId++;
  port!.postMessage({ type: 'subscribe-query', subId, docId, filter });
  return subId;
}

function unsubscribe(subId: number) {
  if (subId && port) {
    port.postMessage({ type: 'unsubscribe-query', subId });
  }
}

// HF sheet index i ↔ document sheetId. Set on every full rebuild; stays valid
// across incremental (non-structural) updates so evaluateAndPost can map results.
let sheetOrder: string[] = [];
/** The day the workbook was built. `TODAY()` is evaluated then, and not on every edit. */
let builtOn = '';
/** Cells that showed `#SPILL!` when results were last posted: an edit may have made room. */
let blockedSpills: SimpleCellAddress[] = [];

const sheetNameLookupFor = (merged: Map<string, SheetInfo>) => (id: string) => merged.get(id)?.name;
const sheetRowColLookupFor = (merged: Map<string, SheetInfo>) => (id: string) => {
  const s = merged.get(id);
  if (!s) return undefined;
  return { rowIds: s.rows, colIds: s.cols };
};

/**
 * Full rebuild: destroy + buildFromSheets (re-parses EVERY formula). Only needed
 * for structural changes (row/col set, sheet set, cross-sheet deps). Plain cell
 * value edits use the incremental path (applyIncrementalCells) instead — H6.
 */
function buildWorkbook(): boolean {
  if (!formulaData && depsData.size === 0) return false;
  const merged = getMergedSheetData();
  if (merged.size === 0) return false;

  let formulas = 0;
  for (const info of merged.values()) {
    for (const cell of Object.values(info.cells)) if (cell?.value?.startsWith('=')) formulas++;
  }
  progress.preparing(formulas);

  const sheetsHfData: Record<string, (string | number | boolean | null)[][]> = {};
  const order: string[] = [];
  const sheetNameLookup = sheetNameLookupFor(merged);
  const sheetRowColLookup = sheetRowColLookupFor(merged);

  // Active sheet first, then deps
  const activeInfo = merged.get(activeSheetId);
  if (activeInfo) {
    sheetsHfData[activeInfo.name] = buildSheetData(
      activeInfo.cells, activeInfo.rows, activeInfo.cols,
      sheetNameLookup, sheetRowColLookup,
    );
    order.push(activeSheetId);
  }
  for (const [sid, info] of merged) {
    if (sid === activeSheetId) continue;
    sheetsHfData[info.name] = buildSheetData(
      info.cells, info.rows, info.cols,
      sheetNameLookup, sheetRowColLookup,
    );
    order.push(sid);
  }

  hf?.destroy();
  clearDistributionRegistry();
  hf = buildEngine(sheetsHfData);
  builtOn = currentDay();
  blockedSpills = [];
  sheetOrder = order;

  // Work around HyperFormula's build-phase array analysis: formulas containing
  // SEARCH with range arguments get marked as array formulas, causing downstream
  // cells (e.g. SPLIT) to receive ranges instead of scalars. Re-setting error
  // cells forces HF to re-evaluate without the stale array marking.
  const errorAddrs: { sheet: number; col: number; row: number; formula: string }[] = [];
  for (let si = 0; si < order.length; si++) {
    const info = merged.get(order[si])!;
    for (let row = 0; row < info.rows.length; row++) {
      for (let col = 0; col < info.cols.length; col++) {
        const addr = { sheet: si, col, row };
        const val = hf.getCellValue(addr);
        if (typeof val === 'object' && val && 'type' in val && val.type === 'VALUE') {
          const formula = hf.getCellFormula(addr);
          if (formula) errorAddrs.push({ ...addr, formula });
        }
      }
    }
  }
  if (errorAddrs.length > 0) {
    hf.suspendEvaluation();
    for (const { sheet, col, row, formula } of errorAddrs) {
      hf.setCellContents({ sheet, col, row }, formula);
    }
    hf.resumeEvaluation();
  }

  return true;
}

/**
 * Apply cell-value changes to the existing HyperFormula instance via the
 * incremental setCellContents API (no destroy/rebuild → no full re-parse). All
 * changes must target the given already-built sheet. Returns false if any change
 * can't be resolved to a known HF address, so the caller can fall back to rebuild.
 * So it does once the day has changed since the build: `TODAY()` must be read again.
 */
function applyIncrementalCells(sheetId: string, cellKeys: string[]): boolean {
  if (!hf || builtOn !== currentDay()) return false;
  if (cellKeys.length === 0) return true;
  progress.calculating();
  const merged = getMergedSheetData();
  const info = merged.get(sheetId);
  if (!info) return false;
  const sheetNum = hf.getSheetId(info.name);
  if (sheetNum === undefined) return false;
  const rowIdx = new Map(info.rows.map((id, i) => [id, i]));
  const colIdx = new Map(info.cols.map((id, i) => [id, i]));
  const sheetNameLookup = sheetNameLookupFor(merged);
  const sheetRowColLookup = sheetRowColLookupFor(merged);

  let ok = true;
  hf.suspendEvaluation();
  try {
    for (const key of cellKeys) {
      const sep = key.indexOf(':');
      const rowId = key.slice(0, sep);
      const colId = key.slice(sep + 1);
      const r = rowIdx.get(rowId);
      const c = colIdx.get(colId);
      if (r === undefined || c === undefined) { ok = false; break; }
      const raw = info.cells[key]?.value;
      const val = cellToHfValue(raw, r, c, info.rows, info.cols, sheetNameLookup, sheetRowColLookup);
      hf.setCellContents({ sheet: sheetNum, col: c, row: r }, val);
    }
  } finally {
    hf.resumeEvaluation();
  }
  return ok;
}

/**
 * Re-read every formula/spill cell from the current HF instance and post results.
 * Cheap relative to a rebuild (reads, no parsing). Monte Carlo is only run on a
 * full rebuild (runMC=true) because its distribution registry is populated during
 * the full evaluation pass.
 */
function evaluateAndPost(runMC: boolean) {
  if (!hf) return;
  progress.calculating();
  settleDynamicArrays(hf, blockedSpills);
  blockedSpills = [];
  const merged = getMergedSheetData();

  // Evaluate all formula cells and collect results
  const values: Record<string, string | number> = {};
  const errors: Record<string, string> = {};
  for (let si = 0; si < sheetOrder.length; si++) {
    const sid = sheetOrder[si];
    const info = merged.get(sid);
    if (!info) continue;
    for (let row = 0; row < info.rows.length; row++) {
      for (let col = 0; col < info.cols.length; col++) {
        const cellKey = `${info.rows[row]}:${info.cols[col]}`;
        const cell = info.cells[cellKey];
        if (cell?.value?.startsWith('=')) {
          const { value: computed, errorMessage } = formatCellValue({ sheet: si, col, row });
          if (computed === '#SPILL!') blockedSpills.push({ sheet: si, col, row });
          if (computed != null) {
            const fullKey = `${sid}:${cellKey}`;
            values[fullKey] = computed;
            if (errorMessage) errors[fullKey] = errorMessage;
          }
        }
      }
    }
  }

  // Detect spill targets (cells that receive array formula results).
  // Use HF's sheet dimensions since spilling can expand the grid beyond the document's row/col count.
  const spillTargetKeys: string[] = [];
  // Sheets too small for a spill on them, with the size they would need.
  const cutOff: Record<string, { rows: number; cols: number }> = {};
  for (let si = 0; si < sheetOrder.length; si++) {
    const sid = sheetOrder[si];
    const info = merged.get(sid);
    if (!info) continue;
    const { width, height } = hf.getSheetDimensions(si);
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        // Skip cells within document bounds that have formulas (already handled)
        if (row < info.rows.length && col < info.cols.length) {
          const cell = info.cells[`${info.rows[row]}:${info.cols[col]}`];
          if (cell?.value?.startsWith('=')) continue;
        }
        const cellType = hf.getCellType({ sheet: si, col, row });
        if (cellType === 'ARRAY') {
          // Map HF indices back to document IDs; skip if beyond document grid
          if (row >= info.rows.length || col >= info.cols.length) {
            // Blanks do not count, nor errors: neither is a result someone misses.
            const lost = hf.getCellValue({ sheet: si, col, row });
            if (lost !== null && lost !== '' && typeof lost !== 'object') {
              const need = (cutOff[sid] ??= { rows: info.rows.length, cols: info.cols.length });
              need.rows = Math.max(need.rows, row + 1);
              need.cols = Math.max(need.cols, col + 1);
            }
            continue;
          }
          const { value: computed, errorMessage } = formatCellValue({ sheet: si, col, row });
          if (computed != null) {
            const cellKey = `${info.rows[row]}:${info.cols[col]}`;
            const key = `${sid}:${cellKey}`;
            values[key] = computed;
            if (errorMessage) errors[key] = errorMessage;
            spillTargetKeys.push(key);
          }
        }
      }
    }
  }

  (self as any).postMessage({ type: 'computed-values', values, spillTargets: spillTargetKeys, errors, cutOff });

  // Evaluate conditional format custom formulas
  if (pendingCondFormatRules.length > 0) {
    const activeInfo = merged.get(activeSheetId);
    if (activeInfo) evaluateCondFormats(activeInfo);
  }

  if (pendingValidationRules.length > 0) evaluateValidationLists(merged);

  if (pendingCharts.length > 0) evaluateCharts(merged);

  // Auto-run Monte Carlo only after a full rebuild (registry is populated then).
  if (runMC) {
    const registry = getDistributionRegistry();
    if (registry.size > 0) maybeRunMonteCarlo(merged, registry);
  }
}

/**
 * Each dropdown's choices: its source range's display values, as the grid shows
 * them (dates as dates, a spill included), errors and blanks left out.
 * A source whose sheet or lines are not (yet) loaded gets no list, and the
 * main thread then refuses nothing — it cannot tell what the choices are. So
 * does one too big to read whole (past the cell budget, or more than
 * MAX_CHOICES distinct values): a partial list would refuse real choices.
 */
function evaluateValidationLists(merged: Map<string, SheetInfo>) {
  if (!hf) return;
  const lists: Record<string, string[]> = {};
  let budget = VALIDATION_MAX_SOURCE_CELLS;
  let truncated = false;
  for (const rule of pendingValidationRules) {
    const { source } = rule;
    const sheet = sheetOrder.indexOf(source.sheetId);
    const info = merged.get(source.sheetId);
    if (sheet === -1 || !info) continue;
    const r0 = info.rows.indexOf(source.rangeRowStart);
    const r1 = info.rows.indexOf(source.rangeRowEnd);
    const c0 = info.cols.indexOf(source.rangeColStart);
    const c1 = info.cols.indexOf(source.rangeColEnd);
    if (r0 === -1 || r1 === -1 || c0 === -1 || c1 === -1) continue;
    const cells = (r1 - r0 + 1) * (c1 - c0 + 1);
    if (cells > budget) { truncated = true; continue; }
    budget -= cells;
    const values: unknown[] = [];
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        const addr = { sheet, col, row };
        const raw = hf.getCellValue(addr);
        // An error stays an object, so a real value starting with "#" survives.
        values.push(raw !== null && typeof raw === 'object' ? raw : formatCellValue(addr).value);
      }
    }
    const choices = listChoices(values, MAX_CHOICES + 1);
    if (choices.length > MAX_CHOICES) { truncated = true; continue; }
    lists[rule.id] = choices;
  }
  if (truncated) log.warn(`Dropdowns: a source over ${VALIDATION_MAX_SOURCE_CELLS} cells or ${MAX_CHOICES} choices was skipped`);
  (self as any).postMessage({ type: 'validation-lists', lists });
}

/**
 * Each chart's values: a number per series per bar, as computed (so a value
 * can be summed and scaled — the cell's display text could not), and the
 * labels and series names as the grid shows them. A cell with no number —
 * blank, text, an error — is null and draws nothing. A chart whose sheet or
 * value span is not loaded gets no entry, and the panel keeps waiting; a
 * series whose line is gone is left out. One past the cell budget is skipped.
 * Nothing is posted while dependency sheets are still on their way
 * (`depsAwaited`): the panel waits for numbers it can stand behind.
 */
function evaluateCharts(merged: Map<string, SheetInfo>) {
  if (!hf || depsAwaited) return;
  const charts: Record<string, ChartData> = {};
  let skipped = 0;
  for (const chart of pendingCharts) {
    const { source } = chart;
    const sheet = sheetOrder.indexOf(source.sheetId);
    const info = merged.get(source.sheetId);
    if (sheet === -1 || !info) continue;
    const byRows = source.seriesIn === 'rows';
    const seriesAt = new Map((byRows ? info.rows : info.cols).map((id, i) => [id, i]));
    const valueAt = new Map((byRows ? info.cols : info.rows).map((id, i) => [id, i]));
    const v0 = valueAt.get(source.valueStart);
    const v1 = valueAt.get(source.valueEnd);
    if (v0 === undefined || v1 === undefined || v1 < v0) continue;
    const bars = v1 - v0 + 1;
    if ((chart.series.length + 1) * (bars + 1) > CHART_MAX_CELLS) { skipped++; continue; }

    const addr = (line: number, across: number) => (byRows ? { sheet, row: line, col: across } : { sheet, row: across, col: line });
    const text = (line: number, across: number): string | null => {
      const a = addr(line, across);
      const raw = hf!.getCellValue(a);
      if (raw === null || typeof raw === 'object') return null;
      const shown = formatCellValue(a).value;
      return shown === null || shown === '' ? null : String(shown);
    };
    const number = (line: number, across: number): number | null => {
      const raw = hf!.getCellValue(addr(line, across));
      return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
    };

    const labelLine = source.labelLine === undefined ? undefined : seriesAt.get(source.labelLine);
    const nameLine = source.nameLine === undefined ? undefined : valueAt.get(source.nameLine);
    const labels: (string | null)[] = [];
    for (let i = 0; i < bars; i++) labels.push(labelLine === undefined ? null : text(labelLine, v0 + i));
    const series: ChartData['series'] = [];
    for (const id of chart.series) {
      const line = seriesAt.get(id);
      if (line === undefined) continue;
      const values: (number | null)[] = [];
      for (let i = 0; i < bars; i++) values.push(number(line, v0 + i));
      series.push({ id, name: nameLine === undefined ? null : text(line, nameLine), values });
    }
    charts[chart.id] = { labels, series };
  }
  if (skipped > 0) log.warn(`Charts: ${skipped} over ${CHART_MAX_CELLS} cells skipped`);
  (self as any).postMessage({ type: 'chart-data', charts });
}

/** Full rebuild + evaluate. Use for structural changes and initial load. */
function rebuildAndEvaluate() {
  if (!buildWorkbook()) return;
  evaluateAndPost(true);
}

/** Gate/budget Monte Carlo auto-run so hostile distribution content can't pin the worker (H9). */
function maybeRunMonteCarlo(merged: Map<string, SheetInfo>, registry: Map<string, DistributionInfo>) {
  if (registry.size > MC_MAX_DIST_CELLS) {
    log.warn(`Monte Carlo skipped: ${registry.size} distribution cells exceeds cap ${MC_MAX_DIST_CELLS}`);
    return;
  }
  runMCInWorker(sheetOrder, merged, registry);
}

/**
 * Evaluate conditional format rules that use customFormula.
 * For each cell in the rule's range, evaluates the formula relative to that cell
 * using the already-built HyperFormula instance.
 */
function evaluateCondFormats(activeInfo: SheetInfo) {
  if (!hf || pendingCondFormatRules.length === 0) return;
  progress.calculating();

  const rows = activeInfo.rows;
  const cols = activeInfo.cols;
  // A rule is evaluated in the active sheet alone: a reference that names it
  // resolves, one that names another sheet is #REF! (see `resolveRef`).
  const ownLines = (id: string) => (id === activeSheetId ? { rowIds: rows, colIds: cols } : undefined);

  // Build lookup maps
  const rowIdxMap = new Map<string, number>();
  rows.forEach((id, i) => rowIdxMap.set(id, i));
  const colIdxMap = new Map<string, number>();
  cols.forEach((id, i) => colIdxMap.set(id, i));

  // results: ruleId -> list of matching "rowId:colId" keys
  const results: Record<string, string[]> = {};

  // Use a temporary cell position: one row beyond the sheet grid in sheet 0
  const tmpRow = rows.length;
  const tmpCol = 0;
  // Ensure HF has room for the temp cell by adding a row
  hf.addRows(0, [tmpRow, 1]);

  // H9: cap the total cells evaluated across all customFormula rules. A hostile
  // rule over a huge range would otherwise parse+set+eval per cell with no bound.
  let budget = COND_FORMAT_MAX_CELLS;
  let truncated = false;

  outer:
  for (const rule of pendingCondFormatRules) {
    if (rule.conditionType !== 'customFormula' || !rule.conditionValue) continue;

    const formula = rule.conditionValue; // R1C1 (relative to each target cell)
    const matches: string[] = [];

    for (const range of rule.ranges) {
      const rStart = rowIdxMap.get(range.rangeRowStart);
      const rEnd = rowIdxMap.get(range.rangeRowEnd);
      const cStart = colIdxMap.get(range.rangeColStart);
      const cEnd = colIdxMap.get(range.rangeColEnd);
      if (rStart === undefined || rEnd === undefined || cStart === undefined || cEnd === undefined) continue;

      for (let r = rStart; r <= rEnd; r++) {
        for (let c = cStart; c <= cEnd; c++) {
          if (budget <= 0) { truncated = true; results[rule.id] = matches; break outer; }
          budget--;
          // Re-anchor R1C1 offsets to this cell, then serialize to A1 for HyperFormula.
          // a1ToInternal parses R1C1 with (r, c) as anchor so R[0]C[0] resolves to the
          // current cell; internalToA1 produces the absolute A1 address to evaluate.
          const canonical = a1ToInternal(formula, r, c, rows, cols);
          const a1Formula = internalToA1(canonical, r, c, rows, cols, undefined, ownLines, true);
          try {
            hf.setCellContents({ sheet: 0, col: tmpCol, row: tmpRow }, a1Formula);
            const val = hf.getCellValue({ sheet: 0, col: tmpCol, row: tmpRow });
            // Truthy check: true, non-zero number, non-empty string
            const truthy = val === true || (typeof val === 'number' && val !== 0) || (typeof val === 'string' && val !== '');
            if (truthy) {
              matches.push(`${rows[r]}:${cols[c]}`);
            }
          } catch {
            // Formula evaluation failed for this cell — skip
          }
        }
      }
    }

    results[rule.id] = matches;
  }

  if (truncated) {
    log.warn(`Conditional formatting: customFormula evaluation truncated at ${COND_FORMAT_MAX_CELLS} cells`);
  }

  // Clear the temp row
  try { hf.removeRows(0, [tmpRow, 1]); } catch { /* ok */ }

  (self as any).postMessage({ type: 'cond-format-results', results });
}

function runMCInWorker(sheetOrder: string[], mergedData: Map<string, SheetInfo>, registry: Map<string, DistributionInfo>) {
  if (!hf || registry.size === 0) return;

  const distCells: { sheet: number; col: number; row: number; info: DistributionInfo; key: string }[] = [];
  for (const [key, info] of registry) {
    const parts = key.split(':');
    distCells.push({ sheet: Number(parts[0]), col: Number(parts[1]), row: Number(parts[2]), info, key });
  }

  // Save original contents
  const originalContents = distCells.map(dc =>
    hf!.getCellSerialized({ sheet: dc.sheet, col: dc.col, row: dc.row })
  );

  const sheetNames = hf.getSheetNames();
  let allCellKeys: string[] = [];
  for (let si = 0; si < sheetNames.length; si++) {
    const { height, width } = hf.getSheetDimensions(si);
    for (let r = 0; r < height; r++) {
      for (let c = 0; c < width; c++) {
        allCellKeys.push(`${si}:${c}:${r}`);
      }
    }
  }

  // H9: bound Monte-Carlo work so a distribution in a huge sheet can't pin the worker.
  const totalCells = allCellKeys.length;
  const budget = planMonteCarloBudget(totalCells, MC_SAMPLES, {
    maxSampledCells: MC_MAX_SAMPLED_CELLS,
    maxTotalSamples: MC_MAX_TOTAL_SAMPLES,
  });
  if (budget.cellsTruncated) {
    // Always keep the distribution source cells; truncate the rest.
    const sourceKeySet = new Set(distCells.map(dc => `${dc.sheet}:${dc.col}:${dc.row}`));
    const sourceCells = allCellKeys.filter(k => sourceKeySet.has(k));
    const others = allCellKeys.filter(k => !sourceKeySet.has(k))
      .slice(0, Math.max(0, budget.sampledCells - sourceCells.length));
    log.warn(`Monte Carlo: sampling ${sourceCells.length + others.length} of ${totalCells} cells (capped at ${MC_MAX_SAMPLED_CELLS})`);
    allCellKeys = [...sourceCells, ...others];
  }
  const iterations = budget.iterations;
  if (budget.iterationsReduced) {
    log.warn(`Monte Carlo: reduced to ${iterations} iterations (cell×iteration budget ${MC_MAX_TOTAL_SAMPLES})`);
  }

  const allSamples = new Map<string, number[]>();

  for (let iter = 0; iter < iterations; iter++) {
    // Replace distribution cells with sampled values
    for (const dc of distCells) {
      hf!.setCellContents({ sheet: dc.sheet, col: dc.col, row: dc.row }, [[sampleDistribution(dc.info)]]);
    }
    // Read all cell values
    for (const cellKey of allCellKeys) {
      const [si, c, r] = cellKey.split(':').map(Number);
      const val = hf!.getCellValue({ sheet: si, col: c, row: r });
      if (typeof val === 'number') {
        if (!allSamples.has(cellKey)) allSamples.set(cellKey, []);
        allSamples.get(cellKey)!.push(val);
      }
    }
  }

  // Restore original contents
  for (let i = 0; i < distCells.length; i++) {
    const dc = distCells[i];
    hf!.setCellContents({ sheet: dc.sheet, col: dc.col, row: dc.row }, [[originalContents[i]]]);
  }

  // Compute stats and convert keys from HF indices to sheetId:rowId:colId
  const sources = new Set(distCells.map(dc => dc.key));
  const cells: [string, DistributionStats][] = [];
  const sourceKeys: string[] = [];

  for (const [key, samples] of allSamples) {
    if (samples.length < iterations * 0.5) continue;
    const stats = computeStats(samples);
    if (sources.has(key) || stats.stdev > 1e-10) {
      // Convert numeric key "si:c:r" to "sheetId:rowId:colId"
      const [si, c, r] = key.split(':').map(Number);
      const sid = sheetOrder[si];
      const info = sid ? mergedData.get(sid) : undefined;
      if (info && r < info.rows.length && c < info.cols.length) {
        const idKey = `${sid}:${info.rows[r]}:${info.cols[c]}`;
        cells.push([idKey, stats]);
        if (sources.has(key)) sourceKeys.push(idKey);
      }
    }
  }

  (self as any).postMessage({ type: 'mc-results', cells, sources: sourceKeys });
}

/** Resolve transitive cross-sheet dependencies and update subscription 2.
 *  Returns true when the set of dependency sheets changed (a structural change
 *  that forces a full rebuild once the new deps arrive). */
function resolveDeps(): boolean {
  const newDepSheets = new Set<string>();

  // Scan all formula cells in all loaded sheets for cross-sheet refs
  const merged = getMergedSheetData();
  for (const [sid, info] of merged) {
    for (const [, cell] of Object.entries(info.cells)) {
      if (cell?.value?.startsWith('=')) {
        const refs = extractRefs(cell.value, sid);
        for (const refSheet of refs.keys()) {
          if (refSheet !== activeSheetId) newDepSheets.add(refSheet);
        }
      }
    }
  }

  // A dropdown's choices are read from its source sheet as well.
  for (const rule of pendingValidationRules) {
    if (rule.source.sheetId !== activeSheetId) newDepSheets.add(rule.source.sheetId);
  }

  // So are a chart's values.
  for (const chart of pendingCharts) {
    if (chart.source.sheetId !== activeSheetId) newDepSheets.add(chart.source.sheetId);
  }

  // Check if set of dependency sheets changed
  let changed = newDepSheets.size !== depCells.size;
  if (!changed) {
    for (const sid of newDepSheets) {
      if (!depCells.has(sid)) { changed = true; break; }
    }
  }

  if (changed) {
    depCells.clear();
    for (const sid of newDepSheets) depCells.set(sid, new Set());
    // Resubscribe
    unsubscribe(depsSubId);
    depsSubId = 0;
    const query = buildDepsQuery(depCells);
    if (query) {
      depsSubId = subscribe(query);
    }
    depsAwaited = depsSubId !== 0;
  }

  return changed;
}

// --- Port message handler (from automerge worker) ---

function handlePortMessage(e: MessageEvent) {
  const msg = e.data;
  if (msg.type !== 'query-result') return;

  if (msg.subId === formulaSubId) {
    // Active sheet formula cells
    if (msg.error || !msg.result) {
      loadFailed = !formulaData;
      return;
    }
    loadFailed = false;
    const prev = formulaData;
    const next = msg.result as SheetInfo;
    formulaData = next;
    const depsChanged = resolveDeps();
    // Structural change (or new deps, or no HF yet) → full rebuild. Otherwise apply
    // only the changed cells incrementally so a plain value edit doesn't re-parse the
    // whole workbook (H6). For a local edit already applied via `set-cell`, the diff
    // is empty here → just re-post (no rebuild).
    if (depsChanged || !hf || sheetStructureChanged(prev, next)) {
      rebuildAndEvaluate();
    } else {
      const changes = changedCellKeys(prev!, next);
      if (changes.length === 0) {
        evaluateAndPost(false);
      } else if (applyIncrementalCells(activeSheetId, changes)) {
        evaluateAndPost(false);
      } else {
        rebuildAndEvaluate();
      }
    }
  } else if (msg.subId === depsSubId) {
    // Dependency cells (any sheet, including active)
    depsAwaited = false;
    if (msg.error || !msg.result) {
      // The sheets are not coming: a chart is drawn from what there is.
      if (hf && formulaData) evaluateCharts(getMergedSheetData());
      return;
    }
    const sheets = msg.result as Record<string, SheetInfo>;
    let newRefsFound = false;
    for (const [sid, info] of Object.entries(sheets)) {
      const prev = depsData.get(sid);
      depsData.set(sid, info);
      if (!prev) newRefsFound = true;
    }
    if (newRefsFound) resolveDeps();
    rebuildAndEvaluate();
  }
}

// --- Main message handler (from main thread) ---

function unsubscribeAll() {
  unsubscribe(formulaSubId);
  unsubscribe(depsSubId);
  formulaSubId = 0;
  depsSubId = 0;
  depsAwaited = false;
  loadFailed = false;
  formulaData = null;
  depsData.clear();
  depCells.clear();
  hf?.destroy();
  hf = null;
}

self.onmessage = (e: MessageEvent<MainToHf>) => reporting(() => handleMainMessage(e));

function handleMainMessage(e: MessageEvent<MainToHf>) {
  const msg = e.data;

  if (msg.type === 'init') {
    port = msg.port;
    port.onmessage = e => reporting(() => handlePortMessage(e));
  }

  if (msg.type === 'watch') {
    unsubscribeAll();
    docId = msg.docId;
    activeSheetId = msg.activeSheet;
    formulaSubId = subscribe(buildFormulaQuery(activeSheetId));
  }

  if (msg.type === 'unwatch') {
    unsubscribeAll();
    docId = '';
    activeSheetId = '';
  }

  if (msg.type === 'set-cell') {
    // Incremental local edit — update cached formula/dep data and re-evaluate.
    const info = msg.sheetId === activeSheetId ? formulaData : depsData.get(msg.sheetId);
    if (info) {
      const cellKey = `${msg.rowId}:${msg.colId}`;
      if (msg.value === '') {
        delete info.cells[cellKey];
      } else {
        info.cells[cellKey] = { value: msg.value };
      }
      // A new cross-sheet ref changes the dependency set → full rebuild (structural).
      const depsChanged = msg.value.startsWith('=') ? resolveDeps() : false;
      if (depsChanged || !hf) {
        // No HF yet, or deps changed — rebuild (deps data will also arrive and rebuild).
        rebuildAndEvaluate();
      } else if (applyIncrementalCells(msg.sheetId, [cellKey])) {
        // Fast path: patch the single edited cell, no full re-parse (H6).
        evaluateAndPost(false);
      } else {
        rebuildAndEvaluate();
      }
    }
  }

  if (msg.type === 'eval-cond-formats') {
    pendingCondFormatRules = msg.rules;
    // Re-evaluate if HF is already built
    if (hf && formulaData) {
      evaluateCondFormats(formulaData);
    }
  }

  if (msg.type === 'eval-validation-lists') {
    pendingValidationRules = msg.rules;
    // A new source sheet subscribes it; its data arriving rebuilds and evaluates.
    // Otherwise the lists can be read from what HF already holds.
    if (formulaData && !resolveDeps() && hf) evaluateValidationLists(getMergedSheetData());
  }

  if (msg.type === 'eval-charts') {
    // No charts before and none now (every sheet says so when it opens):
    // nothing to read, and nothing to tell.
    if (msg.charts.length === 0 && pendingCharts.length === 0) return;
    pendingCharts = msg.charts;
    // As for dropdowns: a source sheet not loaded yet is subscribed, and its
    // data arriving rebuilds and evaluates.
    if (formulaData && !resolveDeps() && hf) evaluateCharts(getMergedSheetData());
  }
}
