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
}
