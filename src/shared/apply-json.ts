/**
 * Make a document match a JSON file, changing only what differs.
 *
 * `syncToTarget` does the same for a target that is itself an Automerge
 * document (a version restore). JSON has lost things that one can still read,
 * so its leaves need other rules:
 *
 * - A changed string goes through `updateText`, which writes only the
 *   characters that differ. Assigning it would recreate the text: a concurrent
 *   edit to it would be lost, and a rich-text field would lose its marks.
 * - `ImmutableString` arrives as `{ val }`, the shape the worker boundary leaves
 *   it in and so what the source editor downloads.
 * - Arrays are reconciled by position between their equal ends, not rebuilt.
 */
import { BLOCK_MARKER, type RichTextSpan } from './rich-text-ops';

type Path = (string | number)[];

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const safeKeys = (o: object) => Object.keys(o).filter(k => !UNSAFE_KEYS.has(k));
const isObject = (v: any): boolean => v !== null && typeof v === 'object';

/** The text of an ImmutableString in its JSON shape, else undefined. */
function immutableText(v: any): string | undefined {
  return isObject(v) && !Array.isArray(v) && typeof v.val === 'string' && Object.keys(v).length === 1
    ? v.val : undefined;
}

/**
 * `A` is the engine's Automerge module (injected, as for `applyRichTextOps`).
 * `d` is the document open inside `handle.change()`; `target` is parsed JSON.
 */
export function applyJson(A: any, d: any, target: Record<string, any>): void {
  /** The value to store for a piece of JSON that has no counterpart in the document. */
  const toStored = (v: any): any => {
    const text = immutableText(v);
    if (text !== undefined) return new A.ImmutableString(text);
    if (Array.isArray(v)) return v.map(toStored);
    if (!isObject(v)) return v;
    return Object.fromEntries(safeKeys(v).map(k => [k, toStored(v[k])]));
  };

  /** Whether the document's value already is what the JSON says. */
  const same = (dv: any, tv: any): boolean => {
    if (A.isImmutableString(dv)) return dv.val === (immutableText(tv) ?? tv);
    if (immutableText(tv) !== undefined) return false;
    if (!isObject(dv) || !isObject(tv)) return dv === tv;
    if (Array.isArray(dv) !== Array.isArray(tv)) return false;
    if (Array.isArray(dv)) return dv.length === tv.length && tv.every((v: any, i: number) => same(dv[i], v));
    const keys = safeKeys(tv);
    return Object.keys(dv).length === keys.length
      && keys.every(k => Object.hasOwn(dv, k) && same(dv[k], tv[k]));
  };

  /**
   * A block marker that is new in the JSON is stored as a literal character,
   * which reads as flattened rich text. Turn each into the block it stands for;
   * JSON does not say of which type, so it is a paragraph.
   */
  const repairMarkers = (value: any, path: Path): void => {
    if (isObject(value)) {
      if (immutableText(value) !== undefined) return;
      for (const k of safeKeys(value)) repairMarkers(value[k], [...path, Array.isArray(value) ? Number(k) : k]);
      return;
    }
    if (typeof value !== 'string' || !value.includes(BLOCK_MARKER)) return;
    const literal: number[] = [];
    let index = 0; // UTF-16 units, which is what Automerge counts in
    for (const span of A.spans(d, path) as RichTextSpan[]) {
      if (span.type === 'block') { index++; continue; }
      for (let i = 0; i < span.value.length; i++) {
        if (span.value[i] === BLOCK_MARKER) literal.push(index + i);
      }
      index += span.value.length;
    }
    // Each swap keeps the length, so the other indices stay right.
    for (const at of literal) {
      A.splice(d, path, at, 1, '');
      A.splitBlock(d, path, at, { type: 'paragraph', parents: [], attrs: {} });
    }
  };

  const set = (parent: any, key: string | number, tv: any, path: Path): void => {
    const dv = parent[key];
    if (same(dv, tv)) return;
    if (A.isImmutableString(dv) && typeof tv === 'string') {
      parent[key] = new A.ImmutableString(tv);
    } else if (typeof dv === 'string' && typeof tv === 'string') {
      A.updateText(d, path, tv);
      repairMarkers(tv, path);
    } else if (Array.isArray(dv) && Array.isArray(tv)) {
      syncArray(dv, tv, path);
    } else if (isObject(dv) && isObject(tv) && !Array.isArray(dv) && !Array.isArray(tv)
      && !A.isImmutableString(dv) && immutableText(tv) === undefined) {
      syncMap(dv, tv, path);
    } else {
      parent[key] = toStored(tv);
      repairMarkers(tv, path);
    }
  };

  const syncMap = (dm: any, tm: any, path: Path): void => {
    const keys = safeKeys(tm);
    const wanted = new Set(keys);
    for (const key of Object.keys(dm)) if (!wanted.has(key)) delete dm[key];
    for (const key of keys) set(dm, key, tm[key], [...path, key]);
  };

  const syncArray = (da: any, ta: any[], path: Path): void => {
    let start = 0;
    while (start < da.length && start < ta.length && same(da[start], ta[start])) start++;
    let dEnd = da.length;
    let tEnd = ta.length;
    while (dEnd > start && tEnd > start && same(da[dEnd - 1], ta[tEnd - 1])) { dEnd--; tEnd--; }

    const paired = Math.min(dEnd, tEnd);
    for (let i = start; i < paired; i++) set(da, i, ta[i], [...path, i]);
    if (dEnd > paired) da.splice(paired, dEnd - paired);
    if (tEnd > paired) {
      const added = ta.slice(paired, tEnd);
      da.splice(paired, 0, ...added.map(toStored));
      added.forEach((v, i) => repairMarkers(v, [...path, paired + i]));
    }
  };

  syncMap(d, target, []);
}
