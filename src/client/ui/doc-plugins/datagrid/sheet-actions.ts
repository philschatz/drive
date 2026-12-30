/**
 * Freeze bookkeeping.
 *
 * Freezing is a count on the sheet (`frozenRows` / `frozenCols`): the first N
 * *visible* rows/columns are pinned.
 */

/**
 * Frozen count to render for a sheet: the stored count, clamped so it can never
 * exceed the rows/columns that exist (a synced count can outlive them) and
 * always leaves one unfrozen so there is something left to scroll.
 */
export function effectiveFrozenCount(storedCount: number | undefined, visibleIds: string[]): number {
  return Math.max(0, Math.min(storedCount ?? 0, Math.max(0, visibleIds.length - 1)));
}

/** Default rendered row height / column width when none is stored (px). */
export const DEFAULT_ROW_HEIGHT = 28;
export const DEFAULT_COL_WIDTH = 100;

/**
 * Allowed size range per axis, matching the schema's `min: 0` with a usable floor.
 *
 * The row floor is DEFAULT_ROW_HEIGHT, not something smaller, because a `<tr>`
 * height is a *minimum* and `.datagrid-cell` in datagrid.css sets a hard 28px of
 * content — so every stored height below the default rendered identically to it.
 * Allowing them meant the sheet could report a change that was invisible on the
 * grid, which is worse than not offering it.
 */
export const SIZE_LIMITS = {
  row: { min: DEFAULT_ROW_HEIGHT, max: 500, step: 4 },
  col: { min: 20, max: 2000, step: 10 },
} as const;

/**
 * Set (or clear) the height/width of specific rows/columns. `size === null`
 * removes the stored value, restoring the default.
 */
export function applyItemSize(
  mutate: (fn: (d: any, ...args: any[]) => void, args: unknown[]) => void,
  sheetId: string,
  kind: 'row' | 'col',
  ids: string[],
  size: number | null,
): void {
  if (ids.length === 0) return;
  const limits = SIZE_LIMITS[kind];
  const next = size === null
    ? null
    : Math.max(limits.min, Math.min(limits.max, Math.round(size)));
  if (next !== null && isNaN(next)) return;
  mutate((d, sid, kind, ids, next) => {
    const sheet = d.sheets[sid];
    if (!sheet) return;
    const coll = kind === 'row' ? sheet.rows : sheet.columns;
    const field = kind === 'row' ? 'height' : 'width';
    for (const id of ids) {
      const item = coll[id];
      if (!item) continue;
      if (next === null) delete item[field];
      else item[field] = next;
    }
  }, [sheetId, kind, ids, next]);
}

/**
 * Set the number of frozen visible rows/columns on a sheet. The mutation
 * callback is serialized (updateDoc), so all data travels through args.
 */
export function applyFreezeCount(
  mutate: (fn: (d: any, ...args: any[]) => void, args: unknown[]) => void,
  sheetId: string,
  kind: 'row' | 'col',
  count: number,
): void {
  const next = Math.max(0, Math.floor(count));
  mutate((d, sid, kind, next) => {
    const sheet = d.sheets[sid];
    if (!sheet) return;
    const field = kind === 'row' ? 'frozenRows' : 'frozenCols';
    if (next === 0) delete sheet[field];
    else sheet[field] = next;
    // Older builds marked individual rows/columns with a `frozen` flag, which
    // is no longer part of the schema — drop any left behind.
    for (const item of Object.values(kind === 'row' ? sheet.rows : sheet.columns) as any[]) {
      if (item.frozen !== undefined) delete item.frozen;
    }
  }, [sheetId, kind, next]);
}

/**
 * Delete rows or columns of one sheet: ONE change, run as `fn.toString()` in
 * the worker against the whole document — so it is self-contained (no
 * closures, no imports; `deleteLinesChange.test` rebuilds it from source).
 *
 * Besides the lines and their cells, it keeps every stored range valid. A range
 * endpoint on a deleted line moves to the nearest surviving line inside the
 * range; a range left with no line is dropped. That covers this sheet's
 * formats, conditional formats and dropdowns, and every sheet's dropdown whose
 * choices are on this sheet. A conditional format or dropdown left with no
 * range, or a dropdown whose choices are gone, is dropped.
 *
 * So are charts, on any sheet, that read this one: a chart loses the series
 * on deleted lines, its value span is pulled off them, and a deleted label or
 * name line is forgotten; left with no series or no values, it is removed. A
 * chart shown on a deleted line of this sheet moves to the nearest line that
 * stays.
 *
 * `rewrites` are the formula cells already rewritten for the deletion
 * (`updateFormulasForDeletion`); `sortedIds` is the sheet's full ordering of
 * the deleted axis.
 */
export function deleteLinesChange(
  d: any, sheetId: string, axis: 'row' | 'col',
  rewrites: Record<string, string>, idsToDelete: string[], sortedIds: string[],
): void {
  const ms = d.sheets[sheetId];
  if (!ms) return;
  const map = axis === 'row' ? ms.rows : ms.columns;
  for (const [key, newVal] of Object.entries(rewrites)) {
    if (ms.cells[key] && ms.cells[key].value !== newVal) ms.cells[key].value = newVal;
  }
  const gone = new Set(idsToDelete);
  for (const id of idsToDelete) {
    delete map[id];
    for (const key of Object.keys(ms.cells)) {
      if (axis === 'row' ? key.startsWith(`${id}:`) : key.endsWith(`:${id}`)) delete ms.cells[key];
    }
  }

  const startKey = axis === 'row' ? 'rangeRowStart' : 'rangeColStart';
  const endKey = axis === 'row' ? 'rangeRowEnd' : 'rangeColEnd';
  const pos = new Map<string, number>();
  sortedIds.forEach((id, i) => pos.set(id, i));
  /** Pull a range's endpoints off deleted lines; false when nothing of it survives. */
  const repair = (range: any): boolean => {
    if (!gone.has(range[startKey]) && !gone.has(range[endKey])) return true;
    const i0 = pos.get(range[startKey]);
    const i1 = pos.get(range[endKey]);
    if (i0 === undefined || i1 === undefined) return true; // already dangling: validation reports it
    let a = i0;
    while (a <= i1 && gone.has(sortedIds[a])) a++;
    let b = i1;
    while (b >= a && gone.has(sortedIds[b])) b--;
    if (a > b) return false;
    if (range[startKey] !== sortedIds[a]) range[startKey] = sortedIds[a];
    if (range[endKey] !== sortedIds[b]) range[endKey] = sortedIds[b];
    return true;
  };
  /** Repair a rule's `ranges` in place; false when none is left. */
  const repairRanges = (ranges: any): boolean => {
    for (const id of Object.keys(ranges ?? {})) if (!repair(ranges[id])) delete ranges[id];
    return Object.keys(ranges ?? {}).length > 0;
  };

  for (const id of Object.keys(ms.formats ?? {})) {
    if (!repair(ms.formats[id])) delete ms.formats[id];
  }
  for (const id of Object.keys(ms.conditionalFormats ?? {})) {
    if (!repairRanges(ms.conditionalFormats[id].ranges)) delete ms.conditionalFormats[id];
  }
  for (const sid of Object.keys(d.sheets)) {
    const rules = d.sheets[sid].dataValidations;
    if (!rules) continue;
    for (const id of Object.keys(rules)) {
      const rule = rules[id];
      const keep = (sid !== sheetId || repairRanges(rule.ranges))
        && (rule.source?.sheetId !== sheetId || repair(rule.source));
      if (!keep) delete rules[id];
    }
  }

  /** The line that stays nearest a deleted one: the next, else the one before. */
  const nearest = (id: string): string | undefined => {
    const i = pos.get(id);
    if (i === undefined) return undefined;
    for (let a = i + 1; a < sortedIds.length; a++) if (!gone.has(sortedIds[a])) return sortedIds[a];
    for (let b = i - 1; b >= 0; b--) if (!gone.has(sortedIds[b])) return sortedIds[b];
    return undefined;
  };
  for (const sid of Object.keys(d.sheets)) {
    const charts = d.sheets[sid].charts;
    if (!charts) continue;
    for (const id of Object.keys(charts)) {
      const chart = charts[id];
      const src = chart.source;
      let keep = true;
      if (src?.sheetId === sheetId) {
        // The deleted lines run the way the chart's series do, or across them.
        if ((src.seriesIn === 'rows') === (axis === 'row')) {
          for (const line of Object.keys(chart.series ?? {})) {
            if (gone.has(line)) delete chart.series[line];
          }
          if (src.labelLine !== undefined && gone.has(src.labelLine)) delete src.labelLine;
          keep = Object.keys(chart.series ?? {}).length > 0;
        } else {
          if (src.nameLine !== undefined && gone.has(src.nameLine)) delete src.nameLine;
          const span = { [startKey]: src.valueStart, [endKey]: src.valueEnd };
          keep = repair(span);
          if (keep && src.valueStart !== span[startKey]) src.valueStart = span[startKey];
          if (keep && src.valueEnd !== span[endKey]) src.valueEnd = span[endKey];
        }
      }
      // Its own cell: on this sheet, and perhaps on a deleted line.
      const anchorKey = axis === 'row' ? 'anchorRow' : 'anchorCol';
      if (keep && sid === sheetId && gone.has(chart[anchorKey])) {
        const to = nearest(chart[anchorKey]);
        if (to === undefined) keep = false;
        else chart[anchorKey] = to;
      }
      if (!keep) delete charts[id];
    }
    if (Object.keys(charts).length === 0) delete d.sheets[sid].charts;
  }
}

/**
 * Delete a sheet. Formulas on other sheets that named it now name `#REF!`, and
 * a chart on another sheet that drew its cells goes with it: there is nothing
 * left for it to draw. Self-contained: `updateDoc` runs it in the worker.
 */
export function deleteSheetChange(d: any, deletedId: string): void {
  const pattern = new RegExp(`S\\{${deletedId}\\}`, 'g');
  for (const [sheetId, sheet] of Object.entries(d.sheets) as [string, any][]) {
    if (sheetId === deletedId) continue;
    for (const [, cell] of Object.entries(sheet.cells || {}) as [string, any][]) {
      if (cell.value?.includes(`S{${deletedId}}`)) {
        cell.value = cell.value.replace(pattern, 'S{#REF!}');
      }
    }
    if (sheet.charts) {
      for (const id of Object.keys(sheet.charts)) {
        if (sheet.charts[id].source?.sheetId === deletedId) delete sheet.charts[id];
      }
      if (Object.keys(sheet.charts).length === 0) delete sheet.charts;
    }
  }
  delete d.sheets[deletedId];
}

/** Document change: lines added after a sheet's last row and last column. */
export function appendLinesChange(d: any, sheetId: string, rowIds: string[], colIds: string[]): void {
  const sheet = d.sheets[sheetId];
  if (!sheet) return;
  const append = (lines: Record<string, any>, ids: string[], extra: object) => {
    let last = 0;
    for (const line of Object.values(lines)) last = Math.max(last, line.index);
    ids.forEach((id, i) => { lines[id] = { index: last + i + 1, ...extra }; });
  };
  append(sheet.rows, rowIds, {});
  append(sheet.columns, colIds, { name: '' });
}
