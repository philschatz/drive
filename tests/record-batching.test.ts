/**
 * Record batching (src/shared/record-batching.ts): a burst of incoming records
 * reaches the Repo as one event, and nothing else about a session changes.
 *
 * What it is for — a new member opening a long document in seconds, not
 * minutes — is tests/e2ee-history.test.ts's to show, on the real stack.
 */
import { batchRecordEvents, batchIncomingRecords } from '../src/shared/record-batching';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const TIMINGS = { quietMs: 20, maxWaitMs: 120 };

/** An event source a test pushes into, the way the backend's session does. */
function source<T>() {
  const queue: T[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  let failure: Error | null = null;
  let returned = false;
  const iterator: AsyncIterator<T> = {
    async next() {
      for (;;) {
        if (queue.length) return { done: false, value: queue.shift()! };
        if (failure) throw failure;
        if (done) return { done: true, value: undefined };
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    },
    async return() { returned = true; done = true; wake?.(); return { done: true, value: undefined }; },
  };
  return {
    events: { [Symbol.asyncIterator]: () => iterator } as AsyncIterable<T>,
    push: (...events: T[]) => { queue.push(...events); wake?.(); },
    end: () => { done = true; wake?.(); },
    fail: (error: Error) => { failure = error; wake?.(); },
    get returned() { return returned; },
  };
}

const live = (sequence: number, ...records: string[]) => ({ type: 'records' as const, sequence, phase: 'live' as const, records });
const initial = (sequence: number, ...records: string[]) => ({ type: 'records' as const, sequence, phase: 'initial' as const, records });

/** Collect what comes out, with the time each event arrived. */
function collect(events: AsyncIterable<any>) {
  const out: any[] = [];
  const at: number[] = [];
  const started = Date.now();
  const finished = (async () => {
    for await (const event of events) { out.push(event); at.push(Date.now() - started); }
  })();
  return { out, at, finished };
}

describe('batchRecordEvents', () => {
  it('hands a burst of live records over as one event, once it has gone quiet', async () => {
    const src = source<any>();
    const { out, finished } = collect(batchRecordEvents(src.events, TIMINGS));
    src.push(live(1, 'a'), live(2, 'b'));
    await sleep(5);
    src.push(live(3, 'c', 'd'));
    expect(out).toEqual([]); // still held
    await sleep(60);
    // One event, every record in arrival order, under the newest sequence.
    expect(out).toEqual([live(3, 'a', 'b', 'c', 'd')]);

    // A later burst is its own event.
    src.push(live(4, 'e'));
    await sleep(60);
    expect(out).toEqual([live(3, 'a', 'b', 'c', 'd'), live(4, 'e')]);
    src.end();
    await finished;
  });

  it('delays a single change by the quiet time and no more', async () => {
    const src = source<any>();
    const { out, at, finished } = collect(batchRecordEvents(src.events, TIMINGS));
    src.push(live(1, 'a'));
    await sleep(80);
    expect(out).toEqual([live(1, 'a')]);
    expect(at[0]).toBeLessThan(70);
    src.end();
    await finished;
  });

  it('does not wait for quiet forever: records that keep coming are handed over after the longest wait', async () => {
    const src = source<any>();
    const { out, finished } = collect(batchRecordEvents(src.events, TIMINGS));
    // One every 10 ms, never 20 ms apart, for 300 ms.
    for (let i = 1; i <= 30; i++) { src.push(live(i, `r${i}`)); await sleep(10); }
    await sleep(60);
    src.end();
    await finished;
    expect(out.length).toBeGreaterThan(1);
    expect(out.flatMap((e) => e.records)).toEqual(Array.from({ length: 30 }, (_, i) => `r${i + 1}`));
    // Sequences still rise.
    const sequences = out.map((e) => e.sequence);
    expect([...sequences].sort((a, b) => a - b)).toEqual(sequences);
  });

  it('passes everything else straight through, after whatever was held', async () => {
    const src = source<any>();
    const { out, finished } = collect(batchRecordEvents(src.events, TIMINGS));
    const loaded = { type: 'local-load-complete' };
    const heads = { type: 'remote-heads', sequence: 9, remote: 'p', heads: [] };
    src.push(initial(1, 'x'), initial(2, 'y'), loaded);
    await sleep(5);
    // The local load is not held or merged: it is applied in one piece already.
    expect(out).toEqual([initial(1, 'x'), initial(2, 'y'), loaded]);

    src.push(live(3, 'a'), live(4, 'b'), heads, live(5, 'c'));
    await sleep(5);
    // The held records were flushed first, so nothing overtook them.
    expect(out.slice(3)).toEqual([live(4, 'a', 'b'), heads]);
    await sleep(60);
    expect(out.slice(5)).toEqual([live(5, 'c')]);
    src.end();
    await finished;
  });

  it('hands over what it holds when the session ends, and reports a failure after it', async () => {
    const ended = source<any>();
    const first = collect(batchRecordEvents(ended.events, TIMINGS));
    ended.push(live(1, 'a'));
    await sleep(2);
    ended.end();
    await first.finished;
    expect(first.out).toEqual([live(1, 'a')]);

    const failed = source<any>();
    const second = collect(batchRecordEvents(failed.events, TIMINGS));
    failed.push(live(1, 'a'));
    await sleep(2);
    failed.fail(new Error('the session broke'));
    await expect(second.finished).rejects.toThrow('the session broke');
    expect(second.out).toEqual([live(1, 'a')]);
  });

  it('lets go of the session when the reader stops', async () => {
    const src = source<any>();
    const iterator = batchRecordEvents(src.events, TIMINGS)[Symbol.asyncIterator]();
    src.push(initial(1, 'x'), live(2, 'held'));
    expect((await iterator.next()).value).toEqual(initial(1, 'x'));
    await iterator.return!();
    expect(src.returned).toBe(true);
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    await sleep(40); // the held record's timers are gone: nothing fires into a closed reader
  });
});

describe('batchIncomingRecords', () => {
  /** A backend the way the real ones are built: private state, which a method must be called on its own object to reach. */
  class Session {
    #closed = false;
    constructor(readonly events: AsyncIterable<any>) {}
    async close() { this.#closed = true; }
    get closed() { return this.#closed; }
  }
  class Backend {
    #opened: string[] = [];
    readonly handleExtensions = { name: 'extensions' };
    src = source<any>();
    open(id: string) { this.#opened.push(id); return new Session(this.src.events); }
    opened() { return this.#opened; }
  }

  it('batches the records of the sessions it opens and leaves the rest of the backend alone', async () => {
    const real = new Backend();
    const backend = batchIncomingRecords(real, TIMINGS);

    // Members are the backend's own, called on the backend itself.
    expect(backend.handleExtensions).toBe(real.handleExtensions);
    const session = backend.open('doc-1');
    expect(backend.opened()).toEqual(['doc-1']);

    // One batched stream per session, however often it is read.
    expect(session.events).toBe(session.events);
    const { out, finished } = collect(session.events);
    real.src.push(live(1, 'a'), live(2, 'b'));
    await sleep(60);
    expect(out).toEqual([live(2, 'a', 'b')]);

    await session.close();
    expect(session.closed).toBe(true);
    real.src.end();
    await finished;
  });
});
