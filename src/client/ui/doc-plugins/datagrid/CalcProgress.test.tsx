import { render, screen, act } from '@testing-library/preact';
import { CalcProgress } from './CalcProgress';
import { createProgressStore } from './hf-progress';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

const wait = (ms: number) => act(() => { jest.advanceTimersByTime(ms); });
const bar = () => screen.queryByTestId('calc-progress');

function setup() {
  const store = createProgressStore();
  render(<CalcProgress store={store} />);
  return (progress: Parameters<typeof store.set>[0]) => act(() => store.set(progress));
}

it('does not show for work that is over at once, however often', () => {
  const set = setup();
  for (let i = 0; i < 3; i++) {
    set({ phase: 'calculating' });
    wait(200);
    set(null);
    wait(200);
    expect(bar()).toBeNull();
  }
});

it('says what it waits for, counts, and goes away', () => {
  const set = setup();
  set({ phase: 'loading' });
  wait(200);
  set({ phase: 'preparing', done: 0, total: 2000 }); // the wait goes on across phases
  wait(100);
  expect(bar()!.textContent).toBe('Preparing formulas…');
  expect(screen.getByRole('progressbar').hasAttribute('aria-valuenow')).toBe(false);

  set({ phase: 'calculating', done: 500, total: 2000 });
  expect(bar()!.textContent).toBe(`Calculating ${(500).toLocaleString()} of ${(2000).toLocaleString()} formulas`);
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('25');

  set({ phase: 'loading' });
  expect(bar()!.textContent).toBe('Loading sheets…');
  set({ phase: 'calculating' });
  expect(bar()!.textContent).toBe('Calculating…');
  set(null);
  expect(bar()).toBeNull();
});
