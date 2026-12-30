/**
 * How far the HyperFormula worker has got. HyperFormula evaluates synchronously
 * and says nothing while it does, but a worker's messages leave it all the same,
 * so the formulas are counted as they are evaluated (`onFormulaEvaluated` in
 * `hf-lambda.ts`). Worker-free, so it can be tested.
 */

export type CalcPhase =
  /** Waiting for the cells of the sheet, or of the sheets its formulas read. */
  | 'loading'
  /** HyperFormula is parsing. Nothing can be counted yet. */
  | 'preparing'
  | 'calculating';

export interface CalcProgress {
  phase: CalcPhase;
  /** Set together, for a whole workbook only: after an edit nobody knows how many formulas follow. */
  done?: number;
  total?: number;
}

const POST_EVERY_MS = 100;

export interface ProgressReporter {
  loading(): void;
  /** A workbook with this many formulas is about to be built. */
  preparing(total: number): void;
  /** Some calculation is going on. Within a build this changes nothing. */
  calculating(): void;
  /** One formula was evaluated. */
  formula(): void;
  idle(): void;
}

/** Posts a change of phase at once and a count at most every 100 ms. */
export function createProgressReporter(
  post: (progress: CalcProgress | null) => void,
  now: () => number = () => performance.now(),
): ProgressReporter {
  let current: CalcProgress | null = null;
  let postedAt = 0;

  const show = (next: CalcProgress | null) => {
    current = next;
    postedAt = now();
    post(next);
  };

  return {
    loading() {
      if (current?.phase !== 'loading') show({ phase: 'loading' });
    },
    preparing(total) {
      show(total > 0 ? { phase: 'preparing', done: 0, total } : { phase: 'preparing' });
    },
    calculating() {
      if (current?.phase !== 'calculating' && current?.phase !== 'preparing') show({ phase: 'calculating' });
    },
    formula() {
      if (current?.total === undefined) return;
      // Some are evaluated twice (a spill laid out again), hence the limit.
      const done = Math.min(current.done! + 1, current.total);
      current = { phase: 'calculating', done, total: current.total };
      if (now() - postedAt >= POST_EVERY_MS) show(current);
    },
    idle() {
      if (current) show(null);
    },
  };
}

/** The last progress reported, for the one component that shows it: the grid does not render again for each count. */
export interface ProgressStore {
  get(): CalcProgress | null;
  set(progress: CalcProgress | null): void;
  subscribe(cb: () => void): () => void;
}

export function createProgressStore(): ProgressStore {
  let current: CalcProgress | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(progress) {
      current = progress;
      for (const cb of [...listeners]) cb();
    },
    subscribe(cb) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  };
}
