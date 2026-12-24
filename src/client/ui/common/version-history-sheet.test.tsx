/**
 * The version list as a scrubber: scrolling it selects a version, and the
 * slider scrolls it. jsdom has no layout, so the list is given its geometry by
 * hand — eight 40px rows in a 120px viewport — and `scrollTop` is set directly
 * (jsdom forwards it as a plain property).
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/preact';
import { useEffect } from 'preact/hooks';

jest.mock('../worker-api');
import * as api from '../worker-api';
import { useDocumentHistory } from './useDocumentHistory';
import { HistorySlider } from './HistorySlider';

const mock = api as any;

it('uses the manual worker-api mock', () => expect(mock.__isMock).toBe(true));

const DOC = 'doc-history';
const T = 1_770_000_000;
const HISTORY = Array.from({ length: 8 }, (_, v) => ({ version: v, time: T - (8 - v) * 60 }));

function Host() {
  const history = useDocumentHistory(DOC);
  useEffect(() => { history.toggleHistory(); }, []);
  return <HistorySlider history={history} />;
}

const rows = () => Array.from(document.querySelectorAll('[data-testid="history-row"]')) as HTMLElement[];
const current = () => rows().find(r => r.className.includes('bg-muted'))?.getAttribute('data-version');
const slider = () => document.querySelector('input[type="range"]') as HTMLInputElement;

async function open() {
  mock.__setHistory(DOC, HISTORY);
  render(<Host />);
  const list = await waitFor(() => screen.getByTestId('history-versions'));
  await waitFor(() => expect(rows().length).toBe(8));
  rows().forEach((r, i) => {
    Object.defineProperty(r, 'offsetTop', { value: i * 40, configurable: true });
    Object.defineProperty(r, 'offsetHeight', { value: 40, configurable: true });
  });
  Object.defineProperty(list, 'clientHeight', { value: 120, configurable: true });
  Object.defineProperty(list, 'scrollHeight', { value: 320, configurable: true });
  return list;
}

const scrollTo = (list: HTMLElement, top: number) => { list.scrollTop = top; fireEvent.scroll(list); };

beforeEach(() => mock.__reset());

describe('version history sheet', () => {
  it('opens at the latest version, newest first, list at the top', async () => {
    const list = await open();
    expect(mock.__getPinnedVersion()).toBe(7);
    expect(current()).toBe('7');
    expect(rows().map(r => r.getAttribute('data-version'))).toEqual(['7', '6', '5', '4', '3', '2', '1', '0']);
    expect(list.scrollTop).toBe(0);
  });

  it('scrolling down selects the row at the top edge, and does not snap the list back', async () => {
    const list = await open();
    scrollTo(list, 80);
    await waitFor(() => expect(mock.__getPinnedVersion()).toBe(5));
    expect(current()).toBe('5');
    expect(list.scrollTop).toBe(80);
  });

  it('keeps the selection while its row is visible; the top selects the newest', async () => {
    const list = await open();
    scrollTo(list, 80);
    await waitFor(() => expect(mock.__getPinnedVersion()).toBe(5));
    scrollTo(list, 60);
    expect(mock.__getPinnedVersion()).toBe(5);
    scrollTo(list, 0);
    await waitFor(() => expect(mock.__getPinnedVersion()).toBe(7));
  });

  it('the bottom selects the oldest', async () => {
    const list = await open();
    scrollTo(list, 200);
    await waitFor(() => expect(mock.__getPinnedVersion()).toBe(0));
    expect(current()).toBe('0');
  });

  it('the slider brings a row below the viewport to the top edge, and that scroll is not a user scroll', async () => {
    const list = await open();
    fireEvent.input(slider(), { target: { value: '2' } });
    await waitFor(() => expect(mock.__getPinnedVersion()).toBe(2));
    // Version 2 is the sixth row (top 200); 200 is also the end of the list, so
    // the scroll event this causes must not trip the "bottom ⇒ oldest" rule.
    expect(list.scrollTop).toBe(200);
    fireEvent.scroll(list);
    expect(mock.__getPinnedVersion()).toBe(2);
    expect(current()).toBe('2');
  });

  it('the slider brings a row above the viewport to the bottom edge', async () => {
    const list = await open();
    scrollTo(list, 200);
    await waitFor(() => expect(mock.__getPinnedVersion()).toBe(0));
    // Version 4 is the fourth row (120–160): bottom edge ⇒ scrollTop 40.
    fireEvent.input(slider(), { target: { value: '4' } });
    await waitFor(() => expect(list.scrollTop).toBe(40));
    expect(mock.__getPinnedVersion()).toBe(4);
  });

  it('the slider leaves a visible row where it is', async () => {
    const list = await open();
    fireEvent.input(slider(), { target: { value: '6' } });
    await waitFor(() => expect(mock.__getPinnedVersion()).toBe(6));
    expect(list.scrollTop).toBe(0);
  });

  it('shows what the version on screen changed once its description lands', async () => {
    mock.__setVersionChanges(DOC, 7, [
      { path: ['tasks', 'a'], kind: 'added', action: 'put' },
      { path: ['tasks', 'b', 'title'], kind: 'changed', action: 'put' },
      { path: ['tasks', 'c'], kind: 'removed', action: 'del', before: {} },
    ]);
    await open();
    const legend = screen.getByTestId('history-legend');
    await waitFor(() => expect(legend.textContent).toMatch(/1 added.*1 changed.*1 removed/));
    expect(legend.getAttribute('aria-busy')).toBe('false');

    // Moving the version clears the description; the line stays put with its
    // last counts, dimmed, until the next one lands (unseeded here: all zero).
    fireEvent.input(slider(), { target: { value: '6' } });
    expect(screen.getByTestId('history-legend')).toBe(legend);
    expect(legend.getAttribute('aria-busy')).toBe('true');
    expect(legend.textContent).toMatch(/1 added.*1 changed.*1 removed/);
    await waitFor(() => expect(legend.textContent).toMatch(/0 added.*0 changed.*0 removed/));
    expect(legend.getAttribute('aria-busy')).toBe('false');
  });

  describe('Restore', () => {
    const restoreButton = (version: number) =>
      document.querySelector(`[data-version="${version}"] button:last-child`) as HTMLButtonElement;
    beforeEach(() => { window.confirm = () => true; });
    afterEach(() => jest.restoreAllMocks());

    it('says it is working, and closes when done', async () => {
      let done!: () => void;
      jest.spyOn(mock, 'restoreDocToVersion').mockReturnValue(new Promise<void>(r => { done = r; }));
      await open();
      fireEvent.click(restoreButton(3));
      await waitFor(() => expect(restoreButton(3).textContent).toBe('Restoring…'));
      expect(rows().every(r => (r.querySelector('button:last-child') as HTMLButtonElement).disabled)).toBe(true);
      done();
      await waitFor(() => expect(screen.queryByTestId('history-versions')).toBeNull());
    });

    it('a failure is shown, and the sheet stays open to try again', async () => {
      jest.spyOn(mock, 'restoreDocToVersion').mockRejectedValue(new Error('Version 3 not found'));
      await open();
      fireEvent.click(restoreButton(3));
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Version 3 not found'));
      expect(rows().length).toBe(8);
      expect(restoreButton(3).disabled).toBe(false);
    });
  });

  it('tapping a row previews it', async () => {
    await open();
    fireEvent.click(rows()[3].querySelector('button')!);
    await waitFor(() => expect(mock.__getPinnedVersion()).toBe(4));
    expect(current()).toBe('4');
  });
});

describe('with a mouse: the version is the row last under the pointer', () => {
  // jsdom has no matchMedia; a hover-capable pointer is declared for these tests.
  const win = window as any;
  const saved = { matchMedia: win.matchMedia, elementFromPoint: (document as any).elementFromPoint };
  beforeEach(() => {
    mock.__reset();
    win.matchMedia = (q: string) => ({ matches: q.includes('hover: hover'), media: q, addEventListener() {}, removeEventListener() {} });
  });
  afterEach(() => {
    win.matchMedia = saved.matchMedia;
    (document as any).elementFromPoint = saved.elementFromPoint;
  });
  const rowOf = (version: number) => document.querySelector(`[data-version="${version}"]`) as HTMLElement;

  it('moving onto a row previews it, and leaving the list keeps it', async () => {
    const list = await open();
    fireEvent.mouseMove(rowOf(5).querySelector('button')!, { clientX: 10, clientY: 100 });
    await waitFor(() => expect(mock.__getPinnedVersion()).toBe(5));
    expect(list.scrollTop).toBe(0);                      // a hovered row is visible: no scroll
    fireEvent.mouseLeave(list);
    expect(mock.__getPinnedVersion()).toBe(5);
  });

  it('a wheel scroll under a resting pointer previews the row now under it, not the edge rule\'s', async () => {
    const list = await open();
    fireEvent.mouseMove(rowOf(7), { clientX: 10, clientY: 20 });
    (document as any).elementFromPoint = () => rowOf(3);  // what slid under the pointer
    scrollTo(list, 80);                                   // the edge rule alone would say 5
    await waitFor(() => expect(mock.__getPinnedVersion()).toBe(3));
  });

  it('falls back to the edge rule once the pointer has left the list', async () => {
    const list = await open();
    fireEvent.mouseMove(rowOf(7), { clientX: 10, clientY: 20 });
    fireEvent.mouseLeave(list);
    (document as any).elementFromPoint = () => rowOf(3);
    scrollTo(list, 80);
    await waitFor(() => expect(mock.__getPinnedVersion()).toBe(5));
  });
});

describe('without a hover-capable pointer, moving the mouse does nothing', () => {
  it('a synthetic mouse move (touch devices send those after a tap) is ignored', async () => {
    mock.__reset();
    await open();
    fireEvent.mouseMove(document.querySelector('[data-version="4"]')!, { clientX: 10, clientY: 50 });
    expect(mock.__getPinnedVersion()).toBe(7);
  });
});
