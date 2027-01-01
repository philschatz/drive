import { formatToCss, resolveConditionalFormat, buildIndexMaps, showsAccountingSymbol } from './formatting';
import type { ConditionalFormatRule } from '../../../../shared/schemas/datagrid';

// ── M3: cell background uses backgroundColor, not the `background` shorthand ──
// The `background` shorthand accepts url(...), which the browser would fetch from
// hostile doc content. backgroundColor does not, so a url() value is inert.

describe('formatToCss background (M3 defense-in-depth)', () => {
  it('writes bgColor to backgroundColor, never the background shorthand', () => {
    const css = formatToCss({ bgColor: '#ff0000' })!;
    expect(css.backgroundColor).toBe('#ff0000');
    expect('background' in css).toBe(false);
  });

  it('a hostile url() bgColor lands in backgroundColor (no fetch surface)', () => {
    const css = formatToCss({ bgColor: 'url(https://evil.example/track.png)' })!;
    // Never in a `background` shorthand — where url() would trigger a fetch.
    expect('background' in css).toBe(false);
    expect(css.backgroundColor).toBe('url(https://evil.example/track.png)');
  });

  it('still emits other style properties', () => {
    const css = formatToCss({ bold: true, textColor: '#123456', bgColor: '#eeeeee' })!;
    expect(css.fontWeight).toBe('bold');
    expect(css.color).toBe('#123456');
    expect(css.backgroundColor).toBe('#eeeeee');
  });
});

// ── Fold-in perf: conditional format resolution via precomputed index maps ──

describe('resolveConditionalFormat with precomputed index maps', () => {
  const rules: Record<string, ConditionalFormatRule> = {
    rule1: {
      index: 1,
      ranges: { rg: { rangeRowStart: 'r0', rangeRowEnd: 'r0', rangeColStart: 'c0', rangeColEnd: 'c0' } },
      conditionType: 'gt',
      conditionValue: '5',
      format: { bgColor: '#00ff00' },
    },
  };
  const { rowIdxMap, colIdxMap } = buildIndexMaps(['r0', 'r1'], ['c0', 'c1']);

  it('matches a cell in-range that satisfies the condition', () => {
    expect(resolveConditionalFormat(rules, 'r0', 'c0', '10', rowIdxMap, colIdxMap, null))
      .toEqual({ bgColor: '#00ff00' });
  });

  it('does not match a cell outside the rule range', () => {
    expect(resolveConditionalFormat(rules, 'r1', 'c0', '10', rowIdxMap, colIdxMap, null))
      .toBeUndefined();
  });

  it('does not match when the condition is false', () => {
    expect(resolveConditionalFormat(rules, 'r0', 'c0', '3', rowIdxMap, colIdxMap, null))
      .toBeUndefined();
  });

  it('returns undefined for an unknown cell id', () => {
    expect(resolveConditionalFormat(rules, 'gone', 'c0', '10', rowIdxMap, colIdxMap, null))
      .toBeUndefined();
  });
});

import { buildCellStyle as buildCellStyleForDiff } from './formatting';

describe('buildCellStyle: history diff overlay', () => {
  const opts = (over: Partial<Parameters<typeof buildCellStyleForDiff>[0]> = {}) => ({
    format: undefined, display: '5', conditionalFormats: undefined, rowId: 'r1', colId: 'c1',
    cfRowIdxMap: new Map<string, number>(), cfColIdxMap: new Map<string, number>(), condFormatResults: null,
    peers: undefined, refInfo: undefined, clipboardSource: null, ci: 0, ri: 0,
    isFrozenCol: false, isFrozenRow: false, frozenColOffsets: [], frozenRowTop: undefined, isSpillTarget: false,
    ...over,
  });

  it('an added cell gets a ring and a fill in the diff colour, inline', () => {
    const { style } = buildCellStyleForDiff(opts({ diff: { kind: 'added' } }));
    expect(style.boxShadow).toBe(
      'inset 0 0 0 2px var(--diff-added), inset 0 0 0 100vmax color-mix(in srgb, var(--diff-added) 18%, transparent)',
    );
    expect(style.outline).toBeUndefined();
  });

  it('a changed cell gets a dashed outline instead of a ring — the non-colour cue', () => {
    const { style } = buildCellStyleForDiff(opts({ diff: { kind: 'changed' } }));
    expect(style.boxShadow).toBe('inset 0 0 0 100vmax color-mix(in srgb, var(--diff-changed) 18%, transparent)');
    expect(style.outline).toBe('2px dashed var(--diff-changed)');
  });

  it('a peer\'s ring keeps precedence over the diff ring', () => {
    const { style } = buildCellStyleForDiff(opts({ diff: { kind: 'removed' }, peers: { color: '#abc' } }));
    expect(style.boxShadow).toBe(
      'inset 0 0 0 2px #abc, inset 0 0 0 100vmax color-mix(in srgb, var(--diff-removed) 18%, transparent)',
    );
  });

  it('no diff, no overlay', () => {
    expect(buildCellStyleForDiff(opts()).style.boxShadow).toBeUndefined();
  });
});

describe('buildCellStyle: copied ranges', () => {
  it('draws a border round each piece, and none between them', () => {
    const one = (ci: number) => ({ minCol: ci, maxCol: ci, minRow: 0, maxRow: 0 });
    const border = (ci: number) => buildCellStyleForDiff({
      format: undefined, display: '5', conditionalFormats: undefined, rowId: 'r1', colId: 'c1',
      cfRowIdxMap: new Map(), cfColIdxMap: new Map(), condFormatResults: null,
      peers: undefined, refInfo: undefined, clipboardSource: [one(0), one(2)], ci, ri: 0,
      isFrozenCol: false, isFrozenRow: false, frozenColOffsets: [], frozenRowTop: undefined, isSpillTarget: false,
    }).style.borderLeft;
    expect([0, 1, 2].map(ci => border(ci)?.includes('dashed') ?? false)).toEqual([true, false, true]);
  });
});

describe('showsAccountingSymbol', () => {
  const accounting = '_($* #,##0.00_);_($* (#,##0.00);_($* "-"_);_(@_)';
  it('puts a $ beside a number, zero included', () => {
    for (const value of ['1234.5', '-12', '0']) expect([value, showsAccountingSymbol(value, accounting)]).toEqual([value, true]);
  });
  it('puts none in a blank cell, beside text or an error, or in another format', () => {
    for (const value of ['', ' ', 'Amount', '#DIV/0!']) expect([value, showsAccountingSymbol(value, accounting)]).toEqual([value, false]);
    expect(showsAccountingSymbol('12', '#,##0.00')).toBe(false);
    expect(showsAccountingSymbol('12', undefined)).toBe(false);
  });
});
