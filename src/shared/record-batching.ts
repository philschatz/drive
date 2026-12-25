/**
 * Hand the Repo a document's incoming records in batches.
 *
 * The backend reports each record that arrives from a peer as an event of its
 * own, and the Repo applies each event with one `Automerge.loadIncremental`.
 * That is fine for a peer typing — one change, in order, a few milliseconds.
 * It is not fine for a document arriving whole. Records come in no causal
 * order, a change whose parents have not arrived yet is kept waiting inside
 * Automerge, and under keyhive every change is signed: each load checked the
 * waiting changes again. Measured (2026-12-25, automerge 3.6.0, automerge-repo
 * 3.0.0): a new member opening a document of 1,450 records spent 100 s of CPU
 * in Ed25519 verification — 69 ms per record against 3.6 ms for the same
 * records arriving in order — with the thread blocked throughout.
 *
 * Applied together the order does not matter: one load takes the lot. So the
 * records of a burst are collected and handed over as one event — when none
 * has arrived for `quietMs`, or `maxWaitMs` after the first, whichever is
 * sooner. A peer's single change is delayed by `quietMs` and no more. Only
 * `live` records are held: the local load is already applied in one piece.
 * Any other event flushes what is held first, so nothing is reordered.
 *
 * Re-check when automerge-repo or automerge is upgraded: with a Repo that
 * batches by itself, or loads that do not re-verify, this can go
 * (tests/e2ee-history.test.ts opens such a document; without this it takes
 * minutes, and the thread is blocked while it does).
 */

export interface RecordBatchTimings {
  /** Hand over once no record has arrived for this long, in ms. */
  quietMs: number;
  /** Hand over this long after the first held record at the latest, in ms. */
  maxWaitMs: number;
}

const DEFAULT_TIMINGS: RecordBatchTimings = { quietMs: 20, maxWaitMs: 400 };

/** The session events this module looks at; everything else passes through. */
interface RecordsEvent { type: 'records'; sequence: number; phase: 'initial' | 'live'; records: readonly unknown[] }
type SessionEvent = RecordsEvent | { type: string };

const isLiveRecords = (event: SessionEvent): event is RecordsEvent =>
  event.type === 'records' && (event as RecordsEvent).phase === 'live';

/** `events`, with each burst of live records merged into one event. */
export function batchRecordEvents(
  events: AsyncIterable<SessionEvent>, timings: RecordBatchTimings = DEFAULT_TIMINGS,
): AsyncIterable<SessionEvent> {
  const ready: SessionEvent[] = [];
  let held: RecordsEvent | null = null;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let latest: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | null = null;
  let ended = false;
  let failure: { error: unknown } | null = null;
  let source: AsyncIterator<SessionEvent> | null = null;

  const flush = () => {
    clearTimeout(quiet);
    clearTimeout(latest);
    quiet = latest = undefined;
    if (held) { ready.push(held); held = null; }
    wake?.();
  };

  const pump = async () => {
    source = events[Symbol.asyncIterator]();
    try {
      for (;;) {
        const next = await source.next();
        if (next.done) break;
        const event = next.value;
        if (!isLiveRecords(event)) {
          flush(); // what was held came first
          ready.push(event);
          wake?.();
          continue;
        }
        if (held) {
          // The newest sequence stands for the batch.
          held = { ...held, sequence: event.sequence, records: [...held.records, ...event.records] };
        } else {
          held = { ...event, records: [...event.records] };
          latest = setTimeout(flush, timings.maxWaitMs);
        }
        clearTimeout(quiet);
        quiet = setTimeout(flush, timings.quietMs);
      }
    } catch (error) {
      failure = { error };
    } finally {
      ended = true;
      flush();
    }
  };

  let started = false;
  return {
    [Symbol.asyncIterator](): AsyncIterator<SessionEvent> {
      if (!started) { started = true; void pump(); }
      return {
        async next(): Promise<IteratorResult<SessionEvent>> {
          for (;;) {
            const event = ready.shift();
            if (event) return { done: false, value: event };
            if (ended) {
              if (failure) throw failure.error;
              return { done: true, value: undefined };
            }
            await new Promise<void>((resolve) => { wake = resolve; });
            wake = null;
          }
        },
        // The consumer stopped early: let go of the source and of what is held.
        async return(): Promise<IteratorResult<SessionEvent>> {
          clearTimeout(quiet);
          clearTimeout(latest);
          held = null;
          ended = true;
          await source?.return?.();
          return { done: true, value: undefined };
        },
      };
    },
  };
}

/**
 * `backend`, with the records of every session it opens batched. Everything
 * else — its extensions, its signer, the session's own members — is the
 * backend's, untouched.
 */
export function batchIncomingRecords<B extends object>(backend: B, timings?: Partial<RecordBatchTimings>): B {
  const resolved = { ...DEFAULT_TIMINGS, ...timings };
  const through = (target: any, prop: string | symbol) => {
    const value = target[prop];
    // Bound to the real object: the backend and its sessions keep private state.
    return typeof value === 'function' ? value.bind(target) : value;
  };
  return new Proxy(backend, {
    get(target: any, prop) {
      if (prop !== 'open') return through(target, prop);
      return (...args: unknown[]) => {
        const session = target.open(...args);
        let events: AsyncIterable<SessionEvent> | null = null;
        return new Proxy(session, {
          get(inner: any, key) {
            if (key === 'events') return (events ??= batchRecordEvents(inner.events, resolved));
            return through(inner, key);
          },
        });
      };
    },
  }) as B;
}
