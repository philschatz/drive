import { createProgressReporter, createProgressStore, type CalcProgress } from './hf-progress';
import { buildEngine } from './hf-functions';
import { onFormulaEvaluated } from './hf-lambda';

function reporter() {
  const posts: (CalcProgress | null)[] = [];
  const clock = { now: 0 };
  return { posts, clock, progress: createProgressReporter(p => posts.push(p), () => clock.now) };
}

describe('createProgressReporter', () => {
  it('posts a new phase at once, and the same one only once', () => {
    const { posts, progress } = reporter();
    progress.loading();
    progress.loading();
    progress.preparing(2);
    progress.idle();
    progress.idle();
    expect(posts).toEqual([{ phase: 'loading' }, { phase: 'preparing', done: 0, total: 2 }, null]);
  });

  it('posts a count at most every 100 ms, and never past the total', () => {
    const { posts, clock, progress } = reporter();
    progress.preparing(3);
    for (let i = 0; i < 6; i++) { clock.now += 50; progress.formula(); }
    expect(posts.slice(1)).toEqual([2, 3, 3].map(done => ({ phase: 'calculating', done, total: 3 })));
  });

  it('gives no count after an edit, whose extent is unknown', () => {
    const { posts, clock, progress } = reporter();
    progress.calculating();
    clock.now = 1000;
    progress.formula();
    expect(posts).toEqual([{ phase: 'calculating' }]);
  });

  it('keeps the count of a build when its results are read', () => {
    const { posts, progress } = reporter();
    progress.preparing(5);
    progress.calculating();
    expect(posts).toHaveLength(1);
  });
});

it('counts each formula of a workbook once, with everything nested in it', () => {
  let count = 0;
  onFormulaEvaluated(() => { count++; });
  try {
    const hf = buildEngine({
      A: [['=SUM(1, ABS(B!A1))', '=LET(a, 2, a * 3)'], ['=IF(TRUE, A1, 0)', 7]],
      B: [['=1+1'], ['text']],
    });
    expect(count).toBe(4);
    hf.setCellContents({ sheet: 1, row: 0, col: 0 }, 5);
    expect(count).toBe(6); // A!A1 and A!A2
    hf.destroy();
  } finally {
    onFormulaEvaluated(null);
  }
});

it('a store tells its subscribers until they leave', () => {
  const store = createProgressStore();
  const cb = jest.fn();
  const off = store.subscribe(cb);
  store.set({ phase: 'loading' });
  off();
  store.set(null);
  expect(cb).toHaveBeenCalledTimes(1);
  expect(store.get()).toBeNull();
});
