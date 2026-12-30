/**
 * Transport-agnostic core of the worker request/response + subscription protocol.
 *
 * Extracted from worker-api.ts so it can be exercised without booting a real
 * `Worker` (which needs `import.meta.url`, IndexedDB, MessageChannel, …). The
 * class owns everything that must stay resilient when the worker dies or drops a
 * reply: the `pending` request map, the ready/keyhive gates, the fatal-error
 * fan-out, and the query/presence/validation subscription registries.
 *
 * worker-api.ts wires a real `Worker`'s `onmessage`/`onerror`/`onmessageerror`
 * to `route()` / `fail()` and re-exports the client's operations verbatim, so the
 * on-the-wire protocol is unchanged.
 */
import { createLogger } from '../../shared/logger';
import type { WorkerToMain, ValidationError, MarkerField, PresencePeer } from '../../shared/worker-protocol';

const log = createLogger('main');

/** Minimal surface of a Worker we depend on (so tests can supply a fake). */
export interface WorkerLike {
  postMessage(message: any, transfer?: Transferable[]): void;
}

type QueryResultCb = (
  result: any, heads: string[], lastModified?: number,
  spans?: any[],
  // Registered cursor tokens → their current flat-text position (see
  // subscribeCursors). Rides the same message as `spans` on purpose.
  cursors?: Record<string, number | null>,
  // Every marker-bearing string field of the doc (see the allRichText option).
  richTextFields?: MarkerField[],
) => void;
type QueryErrorCb = (error: string) => void;
type PresenceCb = (peers: Record<string, PresencePeer<any>>) => void;
type ValidationCb = (errors: ValidationError[]) => void;

interface PendingEntry {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  sent: number;
  type: string;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Operations that legitimately run for a long time (some have their own
 * engine-side timeout, e.g. the 120 s rendezvous wait) and would be wrongly
 * aborted by the generic request timeout backstop. Excluded from it.
 */
const NO_TIMEOUT_TYPES = new Set<string>([
  'kh-rdv-receive', 'kh-rdv-link-join',
  // Reads every document on the device straight from storage.
  'export-legacy-backup',
  // Rewrites the whole document as one change; a big spreadsheet takes a while,
  // and giving up here would report a failure the worker then goes on to finish.
  'restore-doc-to-version', 'restore-doc-to-heads', 'replace-doc',
]);

/** What the engine reported when it found old-format keyhive state. */
export interface ResetRequiredInfo {
  reason: string;
  /** Documents on this device (all still readable from storage). */
  docCount: number;
}

export interface WorkerClientOptions {
  /**
   * Backstop timeout (ms) for a request whose reply is lost — the worker is
   * alive but dropped a message. Generous by design: every legitimate op except
   * the excluded long-runners finishes well within it. The primary defence
   * against a *dead* worker is `fail()` (wired to onerror/onmessageerror), which
   * rejects everything immediately; this timeout only covers the rare lost-reply
   * case. As long as the page waits for a document (OPEN_DOC_TIMEOUT_MS): an edit
   * made while a large one loads is answered only afterwards. Set to 0 to
   * disable. `open-doc` and `query` never carry a timeout — a
   * large document can legitimately take a long time to load/decrypt.
   */
  requestTimeoutMs?: number;
}

export class WorkerClient {
  private worker: WorkerLike;
  private requestTimeoutMs: number;

  private nextId = 0;
  private nextSubId = 0;
  private pending = new Map<number, PendingEntry>();

  private queryCallbacks = new Map<number, { onResult: QueryResultCb; onError?: QueryErrorCb }>();
  private openDocProgressCallbacks = new Map<number, (pct: number, message: string) => void>();

  // Presence/validation are keyed in the worker by docId (one presence object per
  // doc). Re-key each *main-thread* subscriber by a unique subId and fan out to a
  // per-doc set, so a second subscriber can't clobber the first and unsubscribing
  // one doesn't stop the worker for the others (only the first subscribe / last
  // unsubscribe touches the worker).
  private presenceSubs = new Map<string, Map<number, PresenceCb>>();
  // Last worker emission per doc. The worker only emits on membership/state
  // transitions (steady-state heartbeats are silent), so a subscriber that
  // mounts later — e.g. an editor opened via in-app navigation — would
  // otherwise see nothing until the next transition. Replayed on subscribe.
  private lastPresence = new Map<string, Record<string, any>>();
  private validationSubs = new Map<string, Map<number, ValidationCb>>();

  // Lifecycle gates.
  readonly workerReady: Promise<void>;
  readonly keyhiveReady: Promise<void>;
  private resolveRepoReady!: () => void;
  private rejectRepoReady!: (err: Error) => void;
  private resolveKeyhiveReady!: () => void;
  private rejectKeyhiveReady!: (err: Error) => void;

  private workerPeerId = '';
  private workerDead = false;
  private fatalError: string | null = null;
  private errorListeners = new Set<(message: string) => void>();
  // Set when the engine reports old-format keyhive state (see route()).
  private resetRequired: ResetRequiredInfo | null = null;
  private resetRequiredListeners = new Set<(info: ResetRequiredInfo) => void>();
  // Debug mode only: the most-recent keyhive (Rust/WASM) call name, sent by the
  // worker's error handler ('kh-trace') just before it reports a crash. Appended to
  // the crash/data-warning banner so the trapping call is named even in production.
  private lastKeyhiveCall: string | null = null;

  /** Trace an outbound message. debug-level: this is a per-message firehose. */
  private logSend(msg: { type: string } & Record<string, any>): void {
    log.debug('→ send', msg.type, msg);
  }

  constructor(worker: WorkerLike, opts: WorkerClientOptions = {}) {
    this.worker = worker;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 60_000;

    this.workerReady = new Promise<void>((resolve, reject) => {
      this.resolveRepoReady = resolve;
      this.rejectRepoReady = reject;
    });
    this.workerReady.catch(() => { }); // callers handle the rejection

    this.keyhiveReady = new Promise<void>((resolve, reject) => {
      this.resolveKeyhiveReady = resolve;
      this.rejectKeyhiveReady = reject;
    });
    this.keyhiveReady.catch(() => { });
  }

  // ── Fatal-error surface ────────────────────────────────────────────────────

  getWorkerError(): string | null { return this.fatalError; }
  getWorkerPeerId(): string { return this.workerPeerId; }
  isDead(): boolean { return this.workerDead; }
  /** Number of requests awaiting a reply. Exposed for leak assertions in tests. */
  pendingCount(): number { return this.pending.size; }

  onWorkerError(fn: (message: string) => void): () => void {
    this.errorListeners.add(fn);
    if (this.fatalError) fn(this.fatalError); // replay for late subscribers
    return () => { this.errorListeners.delete(fn); };
  }

  /** Non-null once the engine has reported old-format keyhive state. */
  getResetRequired(): ResetRequiredInfo | null { return this.resetRequired; }
  /**
   * Called when the engine reports old-format keyhive state — immediately, if
   * it already has (the app shell mounts after the worker reported in).
   */
  onResetRequired(fn: (info: ResetRequiredInfo) => void): () => void {
    this.resetRequiredListeners.add(fn);
    if (this.resetRequired) fn(this.resetRequired);
    return () => { this.resetRequiredListeners.delete(fn); };
  }

  private notifyError(message: string): void {
    for (const fn of this.errorListeners) fn(message);
  }

  /** Append the last keyhive call (debug mode) to a banner message, if known. */
  private withKeyhiveContext(message: string): string {
    return this.lastKeyhiveCall ? `${message} (last keyhive call: ${this.lastKeyhiveCall})` : message;
  }

  /**
   * The worker crashed / became unreadable (onerror / onmessageerror). Reject
   * everything in flight so no promise hangs forever, settle the ready gates
   * (no-op if already resolved) so request()-gated UI stops waiting, mark the
   * worker dead so future requests reject immediately instead of posting into the
   * void, and surface the message to the error banner. Idempotent.
   */
  fail(message: string): void {
    if (this.workerDead) return;
    this.workerDead = true;
    // Debug mode: name the keyhive call leading up to the crash. A WASM
    // `unreachable` trap kills the worker with no indication of which Rust call
    // panicked; the last-traced call points straight at it.
    message = this.withKeyhiveContext(message);
    this.fatalError = message;

    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error(message));
    }
    this.pending.clear();
    this.openDocProgressCallbacks.clear();

    // Settle the gates so anything awaiting them (and request() itself) unblocks.
    this.rejectRepoReady(new Error(message));
    this.rejectKeyhiveReady(new Error(message));

    this.notifyError(message);
  }

  // ── Inbound message router ─────────────────────────────────────────────────

  /**
   * Handle the message types this client owns (lifecycle gates, request results,
   * and query/presence/validation subscription deliveries). Returns true if the
   * message was consumed; worker-api.ts handles the remaining app-level types.
   */
  route(msg: WorkerToMain): boolean {
    switch (msg.type) {
      case 'ready':
        this.workerPeerId = msg.peerId;
        this.resolveRepoReady();
        return true;
      case 'kh-ready':
        this.resolveKeyhiveReady();
        return true;
      case 'kh-error':
        log.error('Keyhive init failed:', msg.message);
        this.rejectKeyhiveReady(new Error(msg.message));
        return true;
      case 'reset-required': {
        // The saved keyhive state is from an older version the engine cannot
        // read. It booted neither keyhive nor the repo, but it IS answering: it
        // serves the reset screen's requests and errors everything else. So open
        // the request gate, fail the keyhive gate (nothing keyhive-gated may sit
        // waiting), and tell the app — which swaps in the reset screen. No
        // banner: this is not a crash.
        const info = { reason: msg.reason, docCount: msg.docCount };
        log.warn('Keyhive state needs a reset:', msg.reason);
        this.resetRequired = info;
        this.resolveRepoReady();
        this.rejectKeyhiveReady(new Error('This device needs a reset: its saved sharing keys are from an older version.'));
        for (const fn of this.resetRequiredListeners) fn(info);
        return true;
      }
      case 'error':
        // Fatal worker-init error (e.g. a dangling user-group). Settle the gates
        // so request()-gated UI stops hanging and surface a banner.
        log.error('Automerge worker error:', msg.message);
        this.fatalError = msg.message;
        this.rejectRepoReady(new Error(msg.message));
        this.rejectKeyhiveReady(new Error(msg.message));
        this.notifyError(msg.message);
        return true;
      case 'data-warning': {
        // Non-fatal: the worker is up but local data has a problem. Banner only.
        const m = this.withKeyhiveContext(msg.message);
        log.warn('Worker data warning:', m);
        this.fatalError = m;
        this.notifyError(m);
        return true;
      }
      case 'kh-trace':
        // Debug mode only: the most-recent keyhive call, sent by the worker's error
        // handler just before it reports a crash. Recorded for the banner append.
        this.lastKeyhiveCall = msg.method;
        return true;

      case 'result': {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (p.timer) clearTimeout(p.timer);
          const elapsed = performance.now() - p.sent;
          if (elapsed > 100) log.debug(`⏱ ${p.type} took ${Math.round(elapsed).toLocaleString()}ms`);
          if (msg.error) p.reject(new Error(msg.error));
          else p.resolve(msg.result);
        }
        return true;
      }
      case 'query-result': {
        const cb = this.queryCallbacks.get(msg.subId);
        if (cb) {
          if (msg.error) {
            // Deliver the error so the UI can render an error/retry state instead
            // of looking like it is loading forever.
            if (cb.onError) cb.onError(msg.error);
            else log.warn(`query-result error subId=${msg.subId}:`, msg.error);
          } else {
            cb.onResult(msg.result, msg.heads, msg.lastModified, msg.spans, msg.cursors, msg.richTextFields);
          }
        }
        return true;
      }
      case 'update-presence': {
        this.lastPresence.set(msg.docId, msg.peers);
        const subs = this.presenceSubs.get(msg.docId);
        if (subs) for (const cb of subs.values()) cb(msg.peers);
        return true;
      }
      case 'open-doc-progress': {
        const cb = this.openDocProgressCallbacks.get(msg.id);
        if (cb) cb(msg.pct, msg.message);
        return true;
      }
      case 'update-validation': {
        const subs = this.validationSubs.get(msg.docId);
        if (subs) for (const cb of subs.values()) cb(msg.errors);
        return true;
      }
    }
    return false;
  }

  // ── Request/response ───────────────────────────────────────────────────────

  request<T>(type: string, payload: Record<string, any> = {}): Promise<T> {
    return this.workerReady.then(() => {
      if (this.workerDead) throw new Error(this.fatalError ?? 'The document engine is not available.');
      const id = ++this.nextId;
      return new Promise<T>((resolve, reject) => {
        const entry: PendingEntry = { resolve, reject, sent: performance.now(), type };
        this.pending.set(id, entry);
        if (this.requestTimeoutMs > 0 && !NO_TIMEOUT_TYPES.has(type)) {
          entry.timer = setTimeout(() => {
            // Only fire if still pending (the reply never came).
            if (this.pending.get(id) === entry) {
              this.pending.delete(id);
              reject(new Error(`The document engine did not respond to "${type}" within ${Math.round(this.requestTimeoutMs / 1000)}s.`));
            }
          }, this.requestTimeoutMs);
        }
        const msg = { type, id, ...payload };
        this.logSend(msg);
        try {
          this.worker.postMessage(msg);
        } catch (err) {
          // postMessage threw (e.g. a non-cloneable arg → DataCloneError) — the
          // reply will never come, so clean up the entry we just inserted.
          this.pending.delete(id);
          if (entry.timer) clearTimeout(entry.timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  fire(type: string, payload: Record<string, any> = {}): void {
    this.workerReady.then(() => {
      if (this.workerDead) return;
      const msg = { type, ...payload };
      this.logSend(msg);
      try {
        this.worker.postMessage(msg);
      } catch (err) {
        log.error('fire postMessage failed:', err);
      }
    }).catch(() => { }); // worker never became ready — nothing to send
  }

  /** Keyhive requests gate on keyhiveReady (which implies workerReady). */
  khRequest<T>(type: string, payload: Record<string, any> = {}): Promise<T> {
    return this.keyhiveReady.then(() => this.request<T>(type, payload));
  }

  // ── Explicit doc open (own path: progress + no request-timeout) ────────────

  openDoc(
    docId: string,
    opts?: { onProgress?: (pct: number, message: string) => void },
  ): Promise<{ docId: string }> {
    const { onProgress } = opts ?? {};
    return this.workerReady.then(() => {
      if (this.workerDead) throw new Error(this.fatalError ?? 'The document engine is not available.');
      const id = ++this.nextId;
      if (onProgress) this.openDocProgressCallbacks.set(id, onProgress);
      return new Promise<{ docId: string }>((resolve, reject) => {
        this.pending.set(id, {
          resolve: (v) => { this.openDocProgressCallbacks.delete(id); resolve(v); },
          reject: (e) => { this.openDocProgressCallbacks.delete(id); reject(e); },
          sent: performance.now(), type: 'open-doc',
        });
        const msg = { type: 'open-doc' as const, id, docId };
        this.logSend(msg);
        try {
          this.worker.postMessage(msg);
        } catch (err) {
          this.pending.delete(id);
          this.openDocProgressCallbacks.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  queryDoc(docId: string, filter: string, opts?: { peek?: boolean }): Promise<{ result: any; heads: string[] }> {
    return this.workerReady.then(() => {
      if (this.workerDead) throw new Error(this.fatalError ?? 'The document engine is not available.');
      const id = ++this.nextId;
      return new Promise<{ result: any; heads: string[] }>((resolve, reject) => {
        this.pending.set(id, { resolve, reject, sent: performance.now(), type: 'query' });
        const msg = { type: 'query' as const, id, docId, filter, peek: opts?.peek };
        this.logSend(msg);
        try {
          this.worker.postMessage(msg);
        } catch (err) {
          this.pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  // ── Subscriptions ──────────────────────────────────────────────────────────

  subscribeQuery(
    docId: string,
    filter: string,
    onResult: QueryResultCb,
    onError?: QueryErrorCb,
    opts?: { peek?: boolean; meta?: boolean; spansPath?: (string | number)[]; allRichText?: boolean },
  ): () => void {
    const subId = ++this.nextSubId;
    this.queryCallbacks.set(subId, { onResult, onError });
    this.fire('subscribe-query', {
      subId, docId, filter,
      peek: opts?.peek, meta: opts?.meta, spansPath: opts?.spansPath, allRichText: opts?.allRichText,
    });
    return () => {
      this.queryCallbacks.delete(subId);
      this.fire('unsubscribe-query', { subId });
    };
  }

  /** Replace the cursor tokens resolved into positions on every query-result. */
  subscribeCursors(docId: string, path: (string | number)[], tokens: string[]): void {
    this.fire('subscribe-cursors', { docId, path, tokens });
  }

  subscribePresence(docId: string, onUpdate: PresenceCb): () => void {
    const subId = ++this.nextSubId;
    let subs = this.presenceSubs.get(docId);
    const first = !subs || subs.size === 0;
    if (!subs) { subs = new Map(); this.presenceSubs.set(docId, subs); }
    subs.set(subId, onUpdate);
    if (first) this.fire('subscribe-presence', { docId });
    const cached = this.lastPresence.get(docId);
    if (cached) {
      // Deliver asynchronously so the caller finishes wiring up first.
      queueMicrotask(() => { if (this.presenceSubs.get(docId)?.has(subId)) onUpdate(cached); });
    }
    return () => {
      const s = this.presenceSubs.get(docId);
      if (!s) return;
      s.delete(subId);
      if (s.size === 0) {
        this.presenceSubs.delete(docId);
        this.lastPresence.delete(docId); // presence stops; states go stale
        this.fire('unsubscribe-presence', { docId });
      }
    };
  }

  subscribeValidation(docId: string, onResult: ValidationCb): () => void {
    const subId = ++this.nextSubId;
    let subs = this.validationSubs.get(docId);
    const first = !subs || subs.size === 0;
    if (!subs) { subs = new Map(); this.validationSubs.set(docId, subs); }
    subs.set(subId, onResult);
    if (first) this.fire('subscribe-validation', { docId });
    return () => {
      const s = this.validationSubs.get(docId);
      if (!s) return;
      s.delete(subId);
      if (s.size === 0) {
        this.validationSubs.delete(docId);
        this.fire('unsubscribe-validation', { docId });
      }
    };
  }
}
