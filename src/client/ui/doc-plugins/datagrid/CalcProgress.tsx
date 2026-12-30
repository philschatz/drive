import { useEffect, useState } from 'preact/hooks';
import type { CalcProgress as Progress, ProgressStore } from './hf-progress';

/** Most edits are calculated sooner than this, and would only make the bar flash. */
const SHOW_AFTER_MS = 300;

function progressText({ phase, done, total }: Progress): string {
  if (phase === 'loading') return 'Loading sheets…';
  if (phase === 'preparing') return 'Preparing formulas…';
  if (done === undefined || total === undefined) return 'Calculating…';
  return `Calculating ${done.toLocaleString()} of ${total.toLocaleString()} formulas`;
}

/**
 * What the formulas of this sheet are waiting for, while they are. The count
 * takes in the sheets it reads: they have to be calculated as well.
 */
export function CalcProgress({ store }: { store: ProgressStore }) {
  const [progress, setProgress] = useState(() => store.get());
  const [shown, setShown] = useState(false);

  useEffect(() => {
    const update = () => setProgress(store.get());
    update();
    return store.subscribe(update);
  }, [store]);

  const busy = progress !== null;
  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => setShown(true), SHOW_AFTER_MS);
    return () => { clearTimeout(timer); setShown(false); };
  }, [busy]);

  if (!progress || !shown) return null;
  const { phase, done, total } = progress;
  const percent = phase === 'calculating' && done !== undefined && total ? Math.floor((done / total) * 100) : undefined;
  const text = progressText(progress);
  return (
    <div className="calc-progress" data-testid="calc-progress">
      <div
        className="hf-sync-bar"
        role="progressbar"
        aria-label="Calculating the sheet"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={text}
      >
        {percent === undefined
          ? <div className="hf-sync-bar-fill" />
          : <div className="calc-progress-fill" style={{ width: `${percent}%` }} />}
      </div>
      <div className="calc-progress-text md-label-medium">{text}</div>
    </div>
  );
}
