/**
 * Which sheet the grid shows, and what it says when it has none to show.
 * The grid itself cannot mount in jsdom (hf-bridge needs import.meta), so this
 * drives the hook that loads the document, with the bridge stubbed.
 */
jest.mock('../../worker-api');
const mockWatch = jest.fn();
jest.mock('./hf-bridge', () => ({
  createHfBridge: () => ({
    watch: mockWatch,
    onComputedValues: () => () => {}, onMCResults: () => () => {},
    onCondFormatResults: () => () => {}, onValidationLists: () => () => {},
    onChartData: () => () => {}, onProgress: () => () => {},
    destroy: () => {},
  }),
}));

import { render, act } from '@testing-library/preact';
import { useRef, useState } from 'preact/hooks';
import * as workerApi from '../../worker-api';
import { createProgressStore } from './hf-progress';
import { useDataGridDoc, META_QUERY } from './useDataGridDoc';

const mock = workerApi as any;
const DOC = 'grid-1';
const sheet = (name: string, index: number) => ({
  '@type': 'Sheet', name, index, rows: { r1: { index: 1 } }, columns: { c1: { index: 1 } }, cells: {},
});
const doc = (sheets: Record<string, any>) => ({ '@type': 'DataGrid', name: 'Budget', sheets });

let view: { sheetId: string | null; active: any; state: any; subscribeSheet: (id: string) => void };

function Host({ initialSheetId }: { initialSheetId?: string }) {
  const [sheetId, setCurrentSheetId] = useState<string | null>(null);
  const [, setRawDoc] = useState<any>(null);
  const [, setGridName] = useState('');
  const [, setMcResults] = useState<any>(null);
  const [, setTick] = useState(0);
  const refs = {
    hfBridgeRef: useRef<any>(null), computedValuesRef: useRef(new Map()), errorMessagesRef: useRef(new Map()),
    spillTargetsRef: useRef(new Set<string>()), cutOffRef: useRef({}), condFormatResultsRef: useRef<any>(null), validationListsRef: useRef(new Map()),
    chartDataRef: useRef(new Map()),
    activeSheetRef: useRef<any>(null), activeSheetUnsubRef: useRef<any>(null), docMetaRef: useRef<any>(null),
  };
  const [progress] = useState(createProgressStore);
  const { subscribeSheet, state } = useDataGridDoc({
    docId: DOC, initialSheetId, history: { onNewHeads() {} }, onHeadsUpdate() {},
    setCurrentSheetId, setRawDoc, setGridName, setMcResults, setTick, refs, progress,
  } as any);
  view = { sheetId, active: refs.activeSheetRef.current, state, subscribeSheet };
  return null;
}

const open = (sheets: Record<string, any>, initialSheetId?: string) => {
  mock.__setDoc(DOC, doc(sheets));
  render(<Host initialSheetId={initialSheetId} />);
};
const push = (sheets: Record<string, any>) => act(() => { mock.__setDoc(DOC, doc(sheets)); });

beforeEach(() => { mock.__reset(); mockWatch.mockClear(); });
afterEach(() => jest.restoreAllMocks());

it('uses the manual worker-api mock', () => expect(mock.__isMock).toBe(true));

it('shows the first sheet by index, or the one the URL names', () => {
  open({ b: sheet('B', 2), a: sheet('A', 1) });
  expect(view).toMatchObject({ sheetId: 'a', active: { name: 'A' }, state: { kind: 'ready' } });
  expect(mockWatch).toHaveBeenLastCalledWith(DOC, 'a');
});

it('honours the sheet the URL names', () => {
  open({ b: sheet('B', 2), a: sheet('A', 1) }, 'b');
  expect(view).toMatchObject({ sheetId: 'b', active: { name: 'B' } });
});

it('says a document has no sheets, and shows one as soon as it has', () => {
  // Version 1 of every import: the document is created before its sheets.
  open({});
  expect(view.state).toEqual({ kind: 'empty' });
  push({ a: sheet('A', 1) });
  expect(view).toMatchObject({ sheetId: 'a', active: { name: 'A' }, state: { kind: 'ready' } });
  expect(mockWatch).toHaveBeenCalledWith(DOC, 'a');
});

it('goes back to the same sheet after passing through a version with none', () => {
  open({ a: sheet('A', 1), b: sheet('B', 2) });
  act(() => view.subscribeSheet('b'));
  push({});
  expect(view.state).toEqual({ kind: 'empty' });
  push({ a: sheet('A', 1), b: sheet('B', 2) });
  expect(view).toMatchObject({ active: { name: 'B' }, state: { kind: 'ready' } });
});

it('picks again when the sheet it picked is gone (a stale cached sheet list)', () => {
  open({ old: sheet('Old', 1) });
  push({ a: sheet('A', 1) });
  expect(view).toMatchObject({ sheetId: 'a', active: { name: 'A' }, state: { kind: 'ready' } });
});

it('keeps a sheet the user chose, and leaves it only once it is deleted', () => {
  open({ a: sheet('A', 1), b: sheet('B', 2) });
  act(() => view.subscribeSheet('b'));
  push({ a: sheet('A', 1), b: sheet('B', 2), c: sheet('C', 0) });
  expect(view).toMatchObject({ sheetId: 'b', active: { name: 'B' } });
  push({ a: sheet('A', 1) });
  expect(view).toMatchObject({ sheetId: 'a', active: { name: 'A' } });
});

it('does not abandon a just-added sheet the metadata has not listed yet', () => {
  open({ a: sheet('A', 1) });
  act(() => view.subscribeSheet('new'));
  push({ a: sheet('A renamed', 1) });
  expect(view).toMatchObject({ sheetId: 'new', state: { kind: 'loading' } });
  push({ a: sheet('A', 1), new: sheet('New', 2) });
  expect(view).toMatchObject({ sheetId: 'new', active: { name: 'New' } });
});

it.each([['the sheet list', true], ['the sheet', false]])('reports a failed read of %s', (_what, failMeta) => {
  const real = mock.subscribeQuery;
  jest.spyOn(mock, 'subscribeQuery').mockImplementation((...args: any[]) => {
    if ((args[1] === META_QUERY) !== failMeta) return real(...args);
    args[3]?.('boom');
    return () => {};
  });
  open({ a: sheet('A', 1) });
  expect(view.state).toEqual({ kind: 'error', message: 'boom' });
});
