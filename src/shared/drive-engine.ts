/**
 * DriveEngine — the app's entire sync/keyhive/document engine, extracted from the
 * browser Web Worker so it can run unchanged in a Web Worker (browser) or
 * in-process (the Node CLI). It performs no direct browser I/O: storage, network,
 * key-value persistence, and event delivery are all supplied by an `EngineHost`.
 *
 * The browser worker shell (automerge-worker.ts) and the Node CLI (cli.ts) each
 * build a host and drive the engine — the worker via `handleMessage`, the CLI via
 * `init()` / `rendezvousLinkJoin()` / `startWatching()` directly.
 *
 * The class is composed from a core base plus one mixin per subsystem:
 *   EngineCore → EngineSettings → EnginePresence → EngineRendezvous → EngineWatch
 * Each mixin exposes a late-bound `*Surface` hook (set in its constructor to
 * `this`) so the core can reach INTO the subsystem for state that the subsystem
 * owns — e.g. archive-doc's presence teardown, update-doc's settings validation.
 */
import { buildHistoryIndex, headsKeyOf, type HistoryIndex } from './history-index';
import { describeVersionChanges } from './version-changes';
import { deepAssign } from './deep-assign';
import { syncToTarget } from './sync-to-target';
import { validateDocument, markerFieldsFor, type MarkerField, DRIVE_SETTINGS_TYPE } from './schemas';
import { KeyhiveOps, bytesToBase64, base64ToBytes, errMsg } from './keyhive-ops';
import { LRU } from './lru-cache';
import {
  KEYS, CACHE_PREFIX, PEER_LAST_SEEN_KEY, queryCacheKey, validationCacheKey, docCachePrefix, hashStr,
  type QueryCacheEntry,
} from './storage-keys';
import { PeerLastSeen } from './peer-last-seen';
import { createKeyhiveRepo, type KeyhiveRepo } from './keyhive-repo';
import { KeyhiveResetRequiredError, KEYHIVE_STORAGE_GENERATION } from './keyhive-format';
import { buildBackupDocEntry } from './legacy-backup';
import { EngineRecovery } from './engine-recovery';
import { RELAY_PEER_ID } from './relay-identity';
import type { EngineHost } from './engine-host';
import type { MainToWorker, WorkerToMain } from './worker-protocol';
import { BLOCK_MARKER, applyRichTextOps, richTextAwareStringSync, type RichTextOp, type RichTextSpan } from './rich-text-ops';
import { EngineSettings, type EngineSettingsSurface } from './engine-settings';
import { EnginePresence, type EnginePresenceSurface } from './engine-presence';
import { EngineRendezvous, type EngineRendezvousSurface } from './engine-rendezvous';
import { EngineWatch, type EngineWatchSurface } from './engine-watch';
import type {
  BackupPayload, BackupTier, BackupResult, BackupDocEntry, BackupSettings,
} from './backup';
import { createLogger, setLogLevel } from './logger';

const log = createLogger('engine');

/** JSON with recursively sorted object keys — for value comparisons where the
 * producer's key order is nondeterministic (e.g. Automerge span block values). */
function stableJson(v: any): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
}

type StoredDocEntry = { id: string; type?: string; name?: string; sharingGroupId?: string;[k: string]: any };

interface SubInfo {
  filter: string;
  post: (msg: any) => void; // where to send results (host.emit or an hf-port poster)
  peek?: boolean; // true = this read doesn't count as the user viewing the doc
  // true = also deliver a result carrying fresh heads/lastModified when the doc
  // changes but this jq projection does not (Home's relative-time). Off for the
  // editor, HyperFormula bridge, and source-viewer subs.
  meta?: boolean;
  // Peritext field whose rich-text spans (marks + block markers) ride along
  // with every result. Mark-only edits don't change the jq projection, so a
  // spans sub also posts whenever the serialized spans change.
  spansPath?: (string | number)[];
  lastSpansJson?: string;
  lastCursorsJson?: string;
  // Deliver every marker-bearing string field of the doc, found by asking
  // Automerge about each string rather than by schema declaration — the source
  // inspector's option, since only it cares about undeclared fields.
  allRichText?: boolean;
  lastRichTextJson?: string;
  /**
   * The projection this subscriber was last sent. The query cache is keyed by
   * (docId, filter), NOT by subId, so with two subscriptions sharing a filter the
   * first one to be pushed writes the cache and every later one is told the result
   * is unchanged. That happens whenever two tabs view the same document, so
   * "changed" is decided per subscriber against this instead.
   */
  lastJson?: string;
}

interface DocEntry {
  handle: any;
  pinnedVersion: number | null; // null = live view
  subscriptions: Map<number, SubInfo>; // subId → filter + poster
  validationSubscribed: boolean;
}

/** See OPEN_DOCS_IN_BACKGROUND in the original worker. */
const OPEN_DOCS_IN_BACKGROUND = true;

/**
 * How long something that is itself being waited on waits for a document to
 * load (see `getOrLoadHandle`). Long enough for a link to come up and keyhive
 * to sync on a slow connection; short enough that a document which is not
 * coming does not look like a hang.
 */
const DOC_LOAD_WAIT_MS = 20_000;

/** Order-insensitive head-set equality. A missing record never equals. */
export function headsEqual(a: string[] | undefined, b: string[]): boolean {
  if (!a || a.length !== b.length) return false;
  const sa = [...a].sort(), sb = [...b].sort();
  return sa.every((h, i) => h === sb[i]);
}

/**
 * Peers to surface as connected devices/contacts in the UI (counts + dots).
 *
 * The stateless relay completes the automerge-repo handshake with a real peerId
 * (RELAY_PEER_ID, which decodes to a valid keyhive Identifier nobody holds — see
 * relay-identity.ts), so keyhive's network adapter registers it as a peer-candidate
 * and it lands in `repo.peers` like any device. It is a message router, not a
 * device or contact, so it must be excluded from user-facing peer counts and dots.
 */
export function visiblePeerIds(repoPeers: readonly string[]): string[] {
  return repoPeers.filter((p) => p !== RELAY_PEER_ID);
}

/** How often the connected devices' last-heard times are stored (peer-last-seen.ts). */
const PEER_LAST_SEEN_FLUSH_MS = 60_000;

export class EngineCore {
  protected host: EngineHost;

  // Populated by init() via createKeyhiveRepo. Protected (not private) so the
  // mixins can read them; null until init() runs.
  protected repo: any = null;
  /** Everything createKeyhiveRepo returned — the parts below, plus the channel, links and relations. */
  protected khRepo: KeyhiveRepo | null = null;
  protected khIntegration: any = null;
  protected khOps: KeyhiveOps | null = null;
  protected bridge: any = null;
  protected Automerge: any = null;
  /** A handle's heads (as pushes carry them) → Automerge change hashes. See KeyhiveRepo. */
  protected decodeHeads: ((heads: string[]) => string[]) | null = null;
  protected PresenceClass: any = null;
  protected amDocIdFromBytes: ((bytes: Uint8Array) => string) | null = null;
  protected khDocIdFromAm: ((docId: string) => any) | null = null;
  protected setNextDocId: ((bytes: Uint8Array) => void) | null = null;

  /**
   * Set by init() when the stored keyhive state is in an older, unreadable
   * format: keyhive and the repo were NOT booted, and stay that way until the
   * state is reset. While set, engine-recovery.ts answers every request itself
   * and only the reset screen's two requests do anything.
   */
  resetRequired: { reason: string; docCount: number } | null = null;

  // Doc registry + subscriptions.
  protected docRegistry = new Map<string, DocEntry>();
  private subIdToDocId = new Map<number, string>();
  private pendingSubs = new Map<string, Map<number, SubInfo>>();
  // Cursor tokens to resolve into positions on every push: docId → stableJson(path)
  // → tokens (peers' carets plus the local one). Set wholesale by
  // 'subscribe-cursors'. Deliberately NOT on DocEntry: a registration routinely
  // arrives before the doc handle has loaded (same reason pendingSubs exists), and
  // hanging it off the entry would silently drop it on a cold page load.
  protected cursorSubs = new Map<string, Map<string, string[]>>();

  // Query caching.
  private jqCache = new LRU<string, (input: any) => any>(64);
  private queryResultCache = new LRU<string, QueryCacheEntry>(256);
  // Per-doc version heads + times, rebuilt when the live heads change (history-index.ts).
  private historyIndexes = new Map<string, HistoryIndex>();
  private debugEnabled = false;
  /**
   * Debug mode only: the name of the most-recent keyhive (Rust/WASM) call, set
   * just before it runs. The worker's error handler reads this to name the call
   * that trapped when a WASM `unreachable` panic kills the worker.
   */
  lastKeyhiveCall: string | null = null;

  // Reconcile coalescing.
  private reconcileInFlight = false;
  private reconcilePending = false;

  // "New changes since last viewed" — device-local seen state: docId → sorted heads
  // when a viewing query last saw the doc. Persisted to KEYS.lastViewedHeads in IDB
  // (loaded in init()). Deliberately NOT synced: it changes on every doc edit, so
  // syncing that churn would bloat keyhive on every change.
  private lastViewedHeads: Record<string, string[]> | null = null; // null until init() loads it
  private unseenChanges: Record<string, boolean> = {};             // last computed state (what we emit)

  // Late-bound hooks into the mixin classes (each mixin's constructor assigns
  // `this.<name>Surface = this as any`, so the core can reach subsystem state
  // that the core class no longer declares). Assigned after super() in the
  // composed constructor chain, i.e. before any message can arrive.
  protected settingsSurface!: EngineSettingsSurface;
  protected presenceSurface!: EnginePresenceSurface;
  protected rendezvousSurface!: EngineRendezvousSurface;
  protected watchSurface!: EngineWatchSurface;

  // How often (ms) keyhive requests a sync round; undefined ⇒ keyhive-repo's
  // 2000ms default. Only the browser worker sets this (from a build-time env, to
  // speed up the E2E convergence floor); the CLI/CalDAV leave it at the default.
  private syncRequestInterval?: number;

  constructor(host: EngineHost, opts?: { syncRequestInterval?: number }) {
    this.host = host;
    this.syncRequestInterval = opts?.syncRequestInterval;
  }

  // ── small accessors ────────────────────────────────────────────────────────
  get peerId(): string { return this.repo?.peerId; }
  get keyhiveOps(): KeyhiveOps | null { return this.khOps; }
  get automergeRepo(): any { return this.repo; }

  protected emit(event: WorkerToMain): void { this.host.emit(event); }
  private getRepo(): any {
    if (!this.repo) throw new Error('Secure repo not initialized');
    return this.repo;
  }

  /**
   * Run a request handler and emit the single `{result}`/`{error}` envelope the
   * main thread awaits. `errLabel` (if given) is the message the error-level log
   * leads with for the handlers that want one — a plain string, NOT a logger, and
   * without an `[engine]` prefix, which the logger adds. `error` is always
   * emitted so callers see the failure.
   */
  protected async respond(id: number, fn: () => Promise<unknown> | unknown, errLabel?: string): Promise<void> {
    try {
      this.host.emit({ type: 'result', id, result: await fn() });
    } catch (err: any) {
      if (errLabel) log.error(errLabel, errMsg(err));
      this.host.emit({ type: 'result', id, error: errMsg(err) });
    }
  }

  /** Mint a keyhive-backed automerge doc (keyhive doc, next-doc-id, create, enable-sharing). */
  protected async createKeyhiveDocHandle(initialJson: any): Promise<any> {
    const { docIdBytes } = await this.khOps!.createKeyhiveDoc();
    this.setNextDocId!(docIdBytes);
    const handle = await this.repo!.create2(initialJson);
    await this.khOps!.enableSharing(handle.documentId, docIdBytes);
    return handle;
  }

  /**
   * Mint a keyhive-backed automerge doc from a lossless binary (an Automerge.save
   * payload). `create2`'s `Automerge.from` JSON hydration would flatten Peritext
   * fields, so the empty minted handle adopts the loaded binary directly — the
   * same adoption pattern Repo.import uses — preserving marks and block markers.
   */
  protected async createKeyhiveDocHandleFromBinary(binary: Uint8Array): Promise<any> {
    const { docIdBytes } = await this.khOps!.createKeyhiveDoc();
    this.setNextDocId!(docIdBytes);
    const handle = await this.repo!.create2();
    handle.update(() => this.Automerge.load(binary));
    await this.khOps!.enableSharing(handle.documentId, docIdBytes);
    return handle;
  }

  /** Overwrite a doc with a target snapshot, unpin it, and push subscribers. */
  private async restoreDoc(docId: string, targetDoc: any): Promise<void> {
    const handle = await this.getOrLoadHandle(docId);
    handle.change((d: any) => syncToTarget(d, targetDoc, richTextAwareStringSync(this.Automerge, targetDoc)));
    const entry = this.docRegistry.get(docId);
    if (entry) entry.pinnedVersion = null;
    await this.pushToSubscriptions(docId);
  }

  // ── keyhive doc-id helpers ─────────────────────────────────────────────────
  /** Derive the keyhive doc-ID (base64) from an automerge doc-ID. */
  protected resolveKhDocId(automergeDocId: string): string {
    return bytesToBase64(this.khDocIdFromAm!(automergeDocId).toBytes());
  }

  /** Resolve the keyhive Document for an automerge doc-ID, or null if not available yet. */
  protected async getKhDoc(automergeDocId: string): Promise<any | null> {
    if (!this.khOps || !this.khDocIdFromAm) return null;
    try {
      return await this.khOps.kh.getDocument(this.khDocIdFromAm(automergeDocId));
    } catch (err) {
      log.warn('getKhDoc failed:', errMsg(err));
      return null;
    }
  }

  /** The version index for `doc`, cached per docId until its live heads change. */
  protected historyIndexFor(docId: string, doc: any): HistoryIndex {
    const key = headsKeyOf(this.Automerge.getHeads(doc));
    const cached = this.historyIndexes.get(docId);
    if (cached && cached.headsKey === key) return cached;
    const index = buildHistoryIndex(this.Automerge, doc);
    this.historyIndexes.set(docId, index);
    return index;
  }

  // ── Doc registry ───────────────────────────────────────────────────────────
  /**
   * The handle for a document, loading it if need be.
   *
   * `Repo.find` rejects when nothing has the document. With documents syncing
   * over encrypted links it can also simply go on waiting: the commits are
   * here but the key that opens them has not arrived, or the peer that has the
   * document is not linked yet. A caller that is itself being waited on (a
   * request, the home-list reconcile, boot) gets a bounded wait and a plain
   * error; one that is only preparing a document in the background passes
   * `'unbounded'` and is called back whenever the document does turn up.
   */
  protected async getOrLoadHandle(docId: string, wait: 'bounded' | 'unbounded' = 'bounded'): Promise<any> {
    const existing = this.docRegistry.get(docId);
    if (existing) return existing.handle;
    const r = this.getRepo();
    if (wait === 'unbounded') return await r.find(docId as any);
    try {
      return await r.find(docId as any, { signal: AbortSignal.timeout(DOC_LOAD_WAIT_MS) });
    } catch (err: any) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new Error('Document is not available yet — it is still arriving, or its key has not reached this device.');
      }
      throw err;
    }
  }

  protected getOrCreateEntry(docId: string, handle: any): DocEntry {
    let entry = this.docRegistry.get(docId);
    if (!entry) {
      entry = { handle, pinnedVersion: null, subscriptions: new Map(), validationSubscribed: false };
      this.docRegistry.set(docId, entry);
      const onChange = () => {
        void this.pushToSubscriptions(docId);
        // Independent of pushToSubscriptions: that early-returns with no subs
        // and dedups on jq results, but seen-state must track every head change.
        this.refreshSeenState(docId);
        if (this.watchSurface.watchedDocs.has(docId)) this.watchSurface.emitWatchUpdate(docId);
      };
      handle.on('change', onChange);
      // Some automerge-repo versions also emit 'doc' for remote changes
      if (typeof handle.on === 'function') handle.on('doc', onChange);
      // Initial seen-state + summary delivery once loaded — covers docs
      // background-opened by the home page's peek subscriptions, where the drain's
      // push below early-returns on a not-yet-ready handle and no change event may
      // ever fire. Only push when we actually had to wait (readyNow false), so a
      // handle that was ready at drain time isn't posted twice.
      const readyNow = handle.isReady?.();
      Promise.resolve(readyNow ? undefined : handle.whenReady?.())
        .then(() => {
          this.refreshSeenState(docId);
          if (!readyNow) void this.pushToSubscriptions(docId);
        })
        .catch(() => { /* unavailable — stays unknown */ });
      // Drain subscriptions that were registered before the doc was opened
      const pending = this.pendingSubs.get(docId);
      if (pending) {
        for (const [subId, sub] of pending) entry.subscriptions.set(subId, sub);
        this.pendingSubs.delete(docId);
        void this.pushToSubscriptions(docId);
      }
    }
    return entry;
  }

  /**
   * Apply one change to a document: the single write path behind the UI's
   * `update-doc` and in-process callers (`changeDoc`, the CLI's Timeline
   * feeder). DriveSettings edits are ENFORCED: the proposed result is validated
   * on a clone and rejected (thrown) rather than stored, which also covers
   * hand-edits made through the source inspector. Other doc types keep the
   * advisory validation (pushValidation).
   */
  protected async applyDocChange(docId: string, applyFn: (d: any) => void, handle?: any): Promise<any> {
    const h = handle ?? await this.getOrLoadHandle(docId);
    if (h.doc?.()?.['@type'] === DRIVE_SETTINGS_TYPE) {
      this.settingsSurface.assertValidSettingsChange(h, applyFn);
    }
    h.change(applyFn);
    await this.pushToSubscriptions(docId);
    if (this.settingsSurface.driveSettingsHandle === h) this.settingsSurface.refreshFromSettingsDoc();
    return h;
  }

  /**
   * Best-effort save of loaded docs to the durable store, so an imminent page
   * unload never loses the last in-memory edits (the Repo's debounce may not
   * have flushed them yet). Returns the number of docs saved. `docId` limits
   * the flush to one doc (the worker flushes the open doc on hidden); absent,
   * every registered handle is flushed. Not a complete fix for a hard close:
   * a page being torn down cannot await a postMessage round trip. Shrinking the
   * window further means tuning `saveDebounceRate` where the Repo is built.
   */
  protected async flushStorage(docId?: string): Promise<number> {
    const storage = this.repo?.storageSubsystem;
    if (!storage) return 0;
    const handles = docId
      ? [this.docRegistry.get(docId)?.handle].filter(Boolean)
      : [...this.docRegistry.values()].map(e => e.handle);
    let saved = 0;
    for (const handle of handles) {
      const doc = handle?.doc?.();
      if (!doc) continue;
      try {
        await storage.saveDoc(handle.documentId, doc);
        saved++;
      } catch (err) {
        log.warn(`flush-storage failed for ${handle.documentId}:`, errMsg(err));
      }
    }
    return saved;
  }

  // ── Backup (tiers) ──────────────────────────────────────────────────────────
  /**
   * Assemble a backup payload for the requested tiers. Runs inside the engine so
   * the full document states never cross to the main thread (only the assembled
   * payload does).
   * - 'docs': one materialized doc state per home-list doc; unreadable docs are
   *   skipped with a warning, never aborting the export.
   * - 'settings': the DriveSettings surface (friends / deviceNames / archivedDocIds).
   * - 'full': every non-cache app-storage kv pair + every automerge documents
   *   chunk (which also covers keyhive's keyhive-db keys).
   */
  protected async exportBackup(tiers: BackupTier[]): Promise<BackupPayload> {
    const want = new Set(tiers);
    const payload: BackupPayload = {
      format: 'drive-backup',
      version: 1,
      kind: want.has('full') ? 'full' : 'snapshot',
      exportedAt: new Date().toISOString(),
      // The ids in this file (user groups, documents) belong to this keyhive
      // generation; an import on another one must not trust them.
      keyhive: KEYHIVE_STORAGE_GENERATION,
    };

    if (want.has('full')) {
      const chunks = await this.host.storage.loadRange([]);
      payload.storage = chunks.map((c: any) => ({ key: c.key, data: c.data }));
      const kvEntries = (await this.host.kv.entries()).filter(([k]) => !k.startsWith(CACHE_PREFIX));
      payload.kv = kvEntries.map(([key, value]) => ({ key, value }));
      return payload;
    }

    if (want.has('docs')) {
      const list = (await this.host.kv.get<StoredDocEntry[]>(KEYS.docIds)) ?? [];
      const docs: BackupDocEntry[] = [];
      for (const entry of list) {
        try {
          const handle = await this.getOrLoadHandle(entry.id);
          const doc = handle.doc();
          if (!doc) throw new Error('Document not ready');
          docs.push(buildBackupDocEntry(this.Automerge, doc, entry));
        } catch (err) {
          log.warn(`export-backup: skipping unreadable doc ${entry.id}:`, errMsg(err));
        }
      }
      payload.docs = docs;
    }

    if (want.has('settings')) {
      const doc = this.settingsSurface.driveSettingsDoc();
      if (doc) {
        const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
        payload.settings = {
          friends: clone(doc.friends),
          deviceNames: clone(doc.deviceNames),
          archivedDocIds: clone(doc.archivedDocIds),
        };
      }
    }

    return payload;
  }

  /** Restore from a parsed backup (snapshot / full). Every tier returns
   * `reload: true` so the UI rebuilds from the restored state. */
  protected async importBackup(payload: BackupPayload): Promise<BackupResult> {
    if (payload.kind === 'full') return this.importFullBackup(payload);
    return this.importSnapshotBackup(payload);
  }

  /**
   * Snapshot restore: recreate each materialized doc state as a fresh keyhive
   * doc, then merge settings. Creating a doc mints a user-group on a fresh
   * device (that group becomes admin of every imported doc) or reuses this
   * device's existing group — identity is decided by what's present, never reset.
   */
  private async importSnapshotBackup(payload: BackupPayload): Promise<BackupResult> {
    const skipped: string[] = [];
    let imported = 0;

    if (payload.docs?.length) {
      const list = (await this.host.kv.get<StoredDocEntry[]>(KEYS.docIds)) ?? [];
      for (const item of payload.docs) {
        const bin = item?.bin;
        const doc = item?.doc;
        const label = item?.metadata?.name || doc?.name || '(unnamed)';
        try {
          let handle: any;
          if (bin instanceof Uint8Array) {
            // Lossless binary (Automerge.save) — preserves Peritext markup the
            // JSON projection would drop.
            const loaded = this.Automerge.load(bin);
            const errors = validateDocument(loaded);
            if (errors.length) {
              skipped.push(label);
              log.warn(`import-backup: skipping invalid doc ${label}:`, errors.slice(0, 3).map(e => e.message).join('; '));
              continue;
            }
            handle = await this.createKeyhiveDocHandleFromBinary(bin);
          } else {
            // Legacy plain-JSON entries (pre-bin backups).
            if (!doc || typeof doc !== 'object') { skipped.push(label); continue; }
            const errors = validateDocument(doc);
            if (errors.length) {
              skipped.push(label);
              log.warn(`import-backup: skipping invalid doc ${label}:`, errors.slice(0, 3).map(e => e.message).join('; '));
              continue;
            }
            handle = await this.createKeyhiveDocHandle(doc);
          }
          const docId = handle.documentId;
          list.unshift({ id: docId, type: item.metadata?.type ?? handle.doc()?.['@type'], name: item.metadata?.name });
          if (this.repo?.storageSubsystem && handle.doc()) {
            void this.repo.storageSubsystem.saveDoc(docId, handle.doc());
          }
          this.getOrCreateEntry(docId, handle);
          imported++;
        } catch (err) {
          skipped.push(label);
          log.warn(`import-backup: doc creation failed for ${label}:`, errMsg(err));
        }
      }
      if (imported) {
        await this.host.kv.set(KEYS.docIds, list);
        this.emit({ type: 'doc-list-updated', list });
      }
    }

    // A snapshot from another keyhive generation (a pre-reset backup carries no
    // tag at all) names user groups and documents that no longer exist. Its
    // device names are still good — a reset keeps the device key they are keyed
    // by — but its friends and archive tombstones are dropped, not restored.
    const sameGeneration = (payload.keyhive ?? 1) === KEYHIVE_STORAGE_GENERATION;
    let skippedFriends = 0;
    if (payload.settings) {
      if (!sameGeneration) skippedFriends = Object.keys(payload.settings.friends ?? {}).length;
      await this.importSettings(sameGeneration
        ? payload.settings
        : { deviceNames: payload.settings.deviceNames });
    }
    if (skippedFriends) log.info(`import-backup: ${skippedFriends} friend(s) not restored (backup predates the keyhive reset)`);

    return { imported, skipped, reload: true, skippedFriends };
  }

  /**
   * Merge imported settings into the DriveSettings doc (synced) when a user-group
   * exists — creating the doc if absent — or keep LOCAL mode and seed the blob
   * when there is none (settings-only snapshot on a fresh device).
   */
  private async importSettings(settings: BackupSettings): Promise<void> {
    const userGroupId = this.khOps ? await this.khOps.getUserGroupId() : null;
    if (userGroupId) {
      this.settingsSurface.openSharedSettingsForImport();
      await this.settingsSurface.ensureDriveSettingsDoc({ create: true });
    } else {
      await this.settingsSurface.ensureDriveSettingsDoc(); // LOCAL facade (or null)
    }
    this.mergeImportedSettings(settings);
  }

  /** Per-entry, validate-before-commit settings merge; a bad entry is skipped,
   * never failing the whole restore. */
  private mergeImportedSettings(settings: BackupSettings): void {
    const setOrSkip = (what: string, mutate: (d: any) => void) => {
      try { this.settingsSurface.changeDriveSettings(mutate); }
      catch (err) { log.warn(`import-backup: skipped invalid ${what}:`, errMsg(err)); }
    };

    for (const [id, name] of Object.entries(settings.friends ?? {})) {
      setOrSkip(`friend ${id}`, d => { if (!d.friends) d.friends = {}; d.friends[id] = name ?? null; });
    }
    for (const [id, name] of Object.entries(settings.deviceNames ?? {})) {
      setOrSkip(`device ${id}`, d => { if (!d.deviceNames) d.deviceNames = {}; d.deviceNames[id] = name; });
    }
    for (const [docId, tomb] of Object.entries(settings.archivedDocIds ?? {})) {
      const grantSigs = Array.isArray(tomb?.grantSigs) ? [...tomb.grantSigs] : [];
      setOrSkip(`archived doc ${docId}`, d => {
        if (!d.archivedDocIds) d.archivedDocIds = {};
        d.archivedDocIds[docId] = { grantSigs };
      });
    }
    this.settingsSurface.broadcastNames('friends');
    this.settingsSurface.broadcastNames('deviceNames');
  }

  /**
   * Destructive full restore: wipe the automerge/keyhive storage and the kv
   * store, rewrite them from the payload, reset in-memory state, then signal
   * reload — the new worker boots fresh from the restored keyhive data.
   */
  private async importFullBackup(payload: BackupPayload): Promise<BackupResult> {
    await this.host.storage.removeRange([]);
    for (const chunk of payload.storage ?? []) {
      if (!Array.isArray(chunk?.key) || !(chunk?.data instanceof Uint8Array)) continue;
      await this.host.storage.save(chunk.key, chunk.data);
    }
    await this.host.kv.delPrefix('data:');
    await this.host.kv.delPrefix('settings:');
    await this.host.kv.delPrefix(CACHE_PREFIX);
    for (const pair of payload.kv ?? []) {
      if (typeof pair?.key !== 'string') continue;
      if (pair.key.startsWith(CACHE_PREFIX)) continue;
      await this.host.kv.set(pair.key, pair.value);
    }

    // Drop every in-memory doc/query/subscription so nothing stale survives to
    // the reload; the new worker boots fresh from the restored stores.
    this.docRegistry.clear();
    this.subIdToDocId.clear();
    this.pendingSubs.clear();
    this.cursorSubs.clear();
    this.queryResultCache.clear();
    this.jqCache.clear();
    this.unseenChanges = {};
    this.lastViewedHeads = {};
    this.presenceSurface.clearAll();
    this.settingsSurface.resetDriveSettings();

    return { imported: 0, skipped: [], reload: true, skippedFriends: 0 };
  }

  // ── "New changes since last viewed" ────────────────────────────────────────
  // A doc is being VIEWED while it has ≥1 live non-peek query subscription (the
  // editor route's subscriptions; the home page and source inspector pass
  // peek: true). While viewed, every change re-records last-viewed heads, so
  // remote edits arriving mid-view count as seen and unsubscribe/tab-close need
  // no bookkeeping. Missing last-viewed record = never viewed = unseen.

  private hasViewingSub(entry: DocEntry): boolean {
    for (const sub of entry.subscriptions.values()) if (!sub.peek) return true;
    return false;
  }

  private emitUnseen(): void {
    this.emit({ type: 'unseen-changes-updated', unseen: { ...this.unseenChanges } });
  }

  private setUnseen(docId: string, value: boolean): void {
    if (this.unseenChanges[docId] === value) return; // transition-only emission
    this.unseenChanges[docId] = value;
    this.emitUnseen();
  }

  private persistLastViewed(): void {
    // Device-local: seen state changes on every doc edit, so it stays in IDB (a
    // cheap local write) rather than the synced DriveSettings doc, whose per-change
    // keyhive ops would grow unbounded.
    if (this.lastViewedHeads) void this.host.kv.set(KEYS.lastViewedHeads, this.lastViewedHeads);
  }

  /** Record the doc's current heads as viewed. */
  private markViewed(docId: string, heads: string[]): void {
    if (!this.lastViewedHeads || heads.length === 0) return; // never record "empty" as seen
    if (!headsEqual(this.lastViewedHeads[docId], heads)) {
      this.lastViewedHeads[docId] = [...heads].sort();
      this.persistLastViewed();
    }
    this.setUnseen(docId, false);
  }

  /** Recompute a loaded doc's flag; while a viewing sub is live, keep last-viewed current instead. */
  private refreshSeenState(docId: string): void {
    if (!this.lastViewedHeads) return; // init not finished
    const entry = this.docRegistry.get(docId);
    if (!entry) return;
    const handle = entry.handle;
    if (handle.isReady && !handle.isReady()) return; // heads unknown until load
    const heads: string[] = handle.heads ? handle.heads() : [];
    if (heads.length === 0) return;
    if (this.hasViewingSub(entry)) this.markViewed(docId, heads);
    else this.setUnseen(docId, !headsEqual(this.lastViewedHeads[docId], heads));
  }

  /** Doc left the home list (archive / revoke) — drop its seen state. */
  private pruneSeenState(docId: string): void {
    if (this.lastViewedHeads && docId in this.lastViewedHeads) {
      delete this.lastViewedHeads[docId];
      this.persistLastViewed();
    }
    if (docId in this.unseenChanges) {
      delete this.unseenChanges[docId];
      this.emitUnseen();
    }
  }

  // ── Query caching ──────────────────────────────────────────────────────────
  private async runQuery(filter: string, doc: any): Promise<any> {
    let fn = this.debugEnabled ? undefined : this.jqCache.get(filter);
    if (!fn) {
      const { compile } = await import('./jq');
      const compiled = compile(filter);
      fn = (input: any) => { const r = compiled(input); return r.length > 0 ? r[0] : null; };
      if (!this.debugEnabled) this.jqCache.set(filter, fn);
    }
    return fn(doc);
  }

  private async runCachedQuery(
    docId: string, filter: string, doc: any, heads: string[], lastModified?: number,
  ): Promise<{ result: any; heads: string[]; lastModified?: number; changed: boolean; json?: string }> {
    const result = await this.runQuery(filter, doc);
    if (this.debugEnabled) return { result, heads, lastModified, changed: true };

    const cacheKey = queryCacheKey(docId, filter);
    const json = JSON.stringify(result);
    const cached = this.queryResultCache.get(cacheKey);
    if (cached && cached.json === json) {
      // Projection unchanged, but heads/lastModified may have advanced. Refresh the
      // cached entry (memory-only — no IDB write on every no-op change) so a later
      // cache replay, and meta subscriptions, carry the current timestamp.
      cached.heads = heads;
      cached.lastModified = lastModified;
      return { result, heads, lastModified, changed: false, json };
    }

    const entry: QueryCacheEntry = { result, json, lastModified, heads };
    this.queryResultCache.set(cacheKey, entry);
    void this.host.kv.set(cacheKey, entry);
    return { result, heads, lastModified, changed: true, json };
  }

  /** Subscribe to a jq query, routing results to the given poster. */
  async subscribeQuery(docId: string, subId: number, filter: string, post: (m: any) => void, peek?: boolean, meta?: boolean, spansPath?: (string | number)[], allRichText?: boolean): Promise<void> {
    this.subIdToDocId.set(subId, docId);
    const sub: SubInfo = { filter, post, peek, meta, spansPath, allRichText };

    // The query cache stores only the jq projection; a spans sub must wait for
    // a real push (a cached result without spans would look like an empty doc).
    if (!this.debugEnabled && !spansPath && !allRichText) {
      const cacheKey = queryCacheKey(docId, filter);
      let cached = this.queryResultCache.get(cacheKey);
      if (!cached) {
        const idbCached = await this.host.kv.get<QueryCacheEntry>(cacheKey);
        if (idbCached) { this.queryResultCache.set(cacheKey, idbCached); cached = idbCached; }
      }
      if (cached) {
        post({ type: 'query-result', subId, result: cached.result, heads: cached.heads, lastModified: cached.lastModified });
        // Record what this subscriber has now seen so the push that immediately
        // follows dedupes against it instead of repeating the same result.
        sub.lastJson = cached.json;
      }
    }

    const entry = this.docRegistry.get(docId);
    if (entry) {
      entry.subscriptions.set(subId, sub);
      // A non-peek sub on an already-loaded doc = the user started viewing it.
      this.refreshSeenState(docId);
      await this.pushToSubscriptions(docId);
    } else {
      let pending = this.pendingSubs.get(docId);
      if (!pending) { pending = new Map(); this.pendingSubs.set(docId, pending); }
      pending.set(subId, sub);
      if (OPEN_DOCS_IN_BACKGROUND) {
        this.getOrLoadHandle(docId, 'unbounded')
          .then(handle => this.getOrCreateEntry(docId, handle))
          .catch(err => log.warn(`subscribe-query open failed ${docId}:`, errMsg(err)));
      }
    }
  }

  unsubscribeQuery(subId: number): void {
    const docId = this.subIdToDocId.get(subId);
    if (docId) {
      this.subIdToDocId.delete(subId);
      const entry = this.docRegistry.get(docId);
      if (entry) entry.subscriptions.delete(subId);
      const pending = this.pendingSubs.get(docId);
      if (pending) {
        pending.delete(subId);
        if (pending.size === 0) this.pendingSubs.delete(docId);
      }
    }
  }

  /**
   * `doc` as it was at `heads` — a handle's heads, the form every push carries
   * — or undefined when they do not name a version of it. Only the decoding is
   * allowed to fail quietly (the heads came from outside); a failure in
   * Automerge itself is a bug here and must surface as one.
   */
  protected docAtHeads(doc: any, heads: string[] | undefined): any | undefined {
    if (!heads?.length) return undefined;
    if (!this.decodeHeads) throw new Error('engine not initialised: no heads decoder');
    let hashes: string[];
    try { hashes = this.decodeHeads(heads); } catch { return undefined; }
    return this.Automerge.hasHeads(doc, hashes) ? this.Automerge.view(doc, hashes) : undefined;
  }

  private async pushToSubscriptions(docId: string): Promise<void> {
    const entry = this.docRegistry.get(docId);
    if (!entry) return;

    const hasQuerySubs = entry.subscriptions.size > 0;
    const hasValidation = entry.validationSubscribed;
    if (!hasQuerySubs && !hasValidation) return;

    const handle = entry.handle;
    if (handle.isReady && !handle.isReady()) return;
    const rawDoc = handle.doc();
    if (!rawDoc) return;
    const index = this.historyIndexFor(docId, rawDoc);
    let activeDoc: any = rawDoc;
    if (entry.pinnedVersion !== null) {
      // A view at the version's heads: the state getHistory's snapshot would
      // hold, without replaying the document from its first change per push.
      const pinnedHeads = index.heads[entry.pinnedVersion];
      if (pinnedHeads) activeDoc = this.Automerge.view(rawDoc, pinnedHeads);
    }
    const heads: string[] = handle.heads ? handle.heads() : [];

    let lastModified: number | undefined;
    const ts = index.times[index.times.length - 1];
    if (ts) lastModified = ts;

    // Shared by every allRichText sub on this doc — the walk is the expensive
    // part, and it depends only on the document, not on the subscription.
    let allRichTextFields: MarkerField[] | undefined;
    let allRichTextJson: string | undefined;

    const activeHashes = new Set<string>();
    for (const [subId, sub] of entry.subscriptions) {
      activeHashes.add(hashStr(sub.filter));
      try {
        const { result, changed: cacheChanged, json } = await this.runCachedQuery(docId, sub.filter, activeDoc, heads, lastModified);
        // The cache is shared by every sub with this filter, so `cacheChanged` only
        // reports whether the FIRST one to be pushed saw a change. Fall back to what
        // this subscriber itself was last sent, which is what makes a second tab
        // viewing the same doc receive the update too.
        const changed = cacheChanged || (json !== undefined && json !== sub.lastJson);
        if (json !== undefined) sub.lastJson = json;
        // Rich-text subs also carry the Peritext spans of their field. Marks
        // and block attributes are invisible to the jq projection, so "did it
        // change?" must consider the serialized spans too. The comparison MUST
        // be key-order-canonical: Automerge materializes block values from a
        // Rust hash map, so plain JSON.stringify flips between calls and would
        // count every change twice (once per push path), derailing the undo
        // cursor, which counts deliveries.
        let spans: any;
        let spansChanged = false;
        let cursors: Record<string, number | null> | undefined;
        let cursorsChanged = false;
        if (sub.spansPath) {
          spans = this.Automerge.spans(activeDoc, sub.spansPath);
          const spansJson = stableJson(spans);
          spansChanged = spansJson !== sub.lastSpansJson;
          sub.lastSpansJson = spansJson;

          // Resolving the registered cursor tokens here is what keeps caret
          // positions in the SAME message as the spans they describe — a peer
          // caret drawn from a separately-fetched index is always a tick stale,
          // and the local caret rendered against fresher text splices at the
          // wrong offset on the next keystroke.
          const tokens = this.cursorSubs.get(docId)?.get(stableJson(sub.spansPath));
          if (tokens?.length) {
            cursors = {};
            for (const t of tokens) {
              // A foreign/malformed token, or one pointing at text a pinned
              // version doesn't have, resolves to null rather than failing.
              try { cursors[t] = this.Automerge.getCursorPosition(activeDoc, sub.spansPath, t); }
              catch { cursors[t] = null; }
            }
          }
          const cursorsJson = stableJson(cursors ?? null);
          cursorsChanged = cursorsJson !== sub.lastCursorsJson;
          sub.lastCursorsJson = cursorsJson;
        }
        // Markers are invisible to the jq projection just like spans, so an
        // allRichText sub also has to post when only they changed — otherwise
        // bolding a word would never reach the source inspector.
        let richTextChanged = false;
        if (sub.allRichText) {
          if (allRichTextFields === undefined) {
            allRichTextFields = this.allMarkerFields(activeDoc);
            allRichTextJson = stableJson(allRichTextFields);
          }
          richTextChanged = allRichTextJson !== sub.lastRichTextJson;
          sub.lastRichTextJson = allRichTextJson;
        }
        // meta subs still get the post so their heads/lastModified stay fresh even
        // when the jq projection is byte-identical (Home's relative-time).
        // `cursorsChanged` is what makes a freshly-registered peer caret render
        // right away instead of waiting for somebody to type.
        if (!changed && !spansChanged && !cursorsChanged && !richTextChanged && !sub.meta) continue;
        sub.post({
          type: 'query-result', subId, result, heads, lastModified,
          ...(sub.spansPath ? { spans } : {}),
          ...(cursors ? { cursors } : {}),
          ...(sub.allRichText ? { richTextFields: allRichTextFields } : {}),
        });
      } catch (err: any) {
        sub.post({ type: 'query-result', subId, result: null, heads, error: errMsg(err) });
      }
    }

    activeHashes.add('validation');

    const prefix = docCachePrefix(docId);
    for (const key of this.queryResultCache.keys()) {
      if (key.startsWith(prefix) && !activeHashes.has(key.slice(prefix.length))) {
        log.debug(`might want to (but will not) delete possibly stale key ${key}`);
      }
    }

    if (hasValidation) void this.pushValidation(docId, activeDoc);
  }

  /**
   * Every string field of `doc` that actually carries markers, found by asking
   * Automerge about each one — the superset of `declaredMarkerFields`, and the
   * only way to see markers on a field no schema declares.
   *
   * Costs a walk of the whole document, so it runs only for a subscription that
   * asked (`allRichText`). The node budget is a backstop against a pathological
   * document, not a real limit: the source inspector is already materializing
   * the whole projection alongside it.
   */
  private allMarkerFields(doc: any): MarkerField[] {
    const fields: MarkerField[] = [];
    let budget = 2000;
    // Walks the document proxy itself (the `Object.keys` idiom sync-to-target.ts
    // uses) rather than materializing a plain copy first: only the string leaves
    // matter here, and a whole-document copy per push is precisely the cost this
    // walk is already close to.
    const walk = (value: any, path: (string | number)[]) => {
      if (budget <= 0) return;
      if (typeof value === 'string') {
        budget--;
        let spans: RichTextSpan[];
        try { spans = this.Automerge.spans(doc, path); } catch { return; }
        const rich = spans.some(s =>
          s.type === 'block' || (s.type === 'text' && s.marks && Object.keys(s.marks).length > 0));
        // A field holding a literal `￼` is reported too, even though it has no
        // markers: that character is never legitimate content, so it means the
        // field's rich text was flattened, and the inspector can only say so if
        // the field reaches it. Without this the damage is invisible — the
        // projection reads the same either way.
        const flattened = !rich && value.includes(BLOCK_MARKER);
        // Spans come back as WASM-backed objects; the plain clone is what
        // survives structuredClone across the worker boundary.
        if (rich || flattened) fields.push({ path, spans: JSON.parse(JSON.stringify(spans)) });
        return;
      }
      if (!value || typeof value !== 'object') return;
      budget--;
      if (Array.isArray(value)) value.forEach((v, i) => walk(v, [...path, i]));
      else for (const k of Object.keys(value)) walk(value[k], [...path, k]);
    };
    walk(doc, []);
    return fields;
  }

  /**
   * Spans for every path this doc's schema declares as rich text, so
   * `validateDocument` can check the markers the JSON projection hides. Only the
   * declared paths are read — an undeclared field carrying markers is the source
   * inspector's business (see `allRichText`), not every change's.
   */
  private declaredMarkerFields(doc: any): MarkerField[] {
    return markerFieldsFor(doc, (path) => {
      try { return this.Automerge.spans(doc, path); } catch { return undefined; }
    });
  }

  private async pushValidation(docId: string, doc: any): Promise<void> {
    const allErrors = validateDocument(doc, this.declaredMarkerFields(doc));
    const errors = allErrors.slice(0, 100);

    if (!this.debugEnabled) {
      const json = JSON.stringify(errors);
      const cacheKey = validationCacheKey(docId);
      const cached = this.queryResultCache.get(cacheKey);
      if (cached && cached.json === json) return;
      const entry: QueryCacheEntry = { result: errors, json, heads: [] };
      this.queryResultCache.set(cacheKey, entry);
      void this.host.kv.set(cacheKey, entry);
    }

    this.emit({ type: 'update-validation', docId, errors });
  }

  // ── Home doc reconcile ─────────────────────────────────────────────────────
  private async reconcileHomeDocs(): Promise<void> {
    if (this.reconcileInFlight) { this.reconcilePending = true; return; }
    this.reconcileInFlight = true;
    try {
      do {
        this.reconcilePending = false;
        await this.reconcileHomeDocsOnce();
      } while (this.reconcilePending);
    } finally {
      this.reconcileInFlight = false;
    }
  }

  protected async reconcileHomeDocsAfterLink(): Promise<void> {
    for (let i = 0; i < 6; i++) {
      try { this.khIntegration?.networkAdapter?.syncKeyhive?.(); } catch { /* best effort */ }
      await this.reconcileHomeDocs();
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  private async reconcileHomeDocsOnce(): Promise<void> {
    if (!this.khOps || !this.amDocIdFromBytes) return;
    try {
      const { accessibleKhIds, reachableKhIds } = await this.khOps.enumerateUserDocs();
      const list = (await this.host.kv.get<StoredDocEntry[]>(KEYS.docIds)) ?? [];
      const tombstones = this.settingsSurface.getArchivedTombstones(); // now synced in the DriveSettings doc
      const removedTombstones: string[] = [];
      const knownIds = new Set(list.map(e => e.id));
      const accessibleAmIds = new Set(accessibleKhIds.map(k => this.amDocIdFromBytes!(base64ToBytes(k))));
      const reachableSet = new Set(reachableKhIds);
      let changed = false;
      const newDocHandles: string[] = [];

      for (const amDocId of accessibleAmIds) {
        if (knownIds.has(amDocId)) continue;
        // The DriveSettings doc is accessible but is NOT a home-list document.
        if (amDocId === this.settingsSurface.driveSettingsDocId) continue;
        const tomb = tombstones[amDocId];
        if (tomb) {
          // Archived here while the user-group kept access (self-revoke wasn't
          // possible). Un-archive ONLY on a deliberate re-share: a direct grant
          // whose signature isn't in the archive-time baseline. An empty
          // baseline (signatures couldn't be captured) never auto-un-archives.
          const sigs = await this.khOps.getUserGroupGrantSigs(this.resolveKhDocId(amDocId));
          const reshared = tomb.grantSigs.length > 0 && sigs.some(s => !tomb.grantSigs.includes(s));
          if (!reshared) continue;
          log.debug(`reconcileHomeDocs: re-shared archived doc ${amDocId}, un-archiving`);
          delete tombstones[amDocId];
          removedTombstones.push(amDocId);
        }
        log.debug(`reconcileHomeDocs: adding accessible doc ${amDocId}`);
        list.unshift({ id: amDocId });
        knownIds.add(amDocId);
        newDocHandles.push(amDocId);
        changed = true;
        // Newly-shared docs get the new-changes dot immediately (never viewed here).
        if (!this.lastViewedHeads?.[amDocId]) this.setUnseen(amDocId, true);
      }

      for (let i = list.length - 1; i >= 0; i--) {
        const e = list[i];
        // Safety net: if the DriveSettings doc ever slipped into the list (a
        // reconcile that raced ensureDriveSettingsDoc), drop it — it is not a
        // home-list document.
        if (e.id === this.settingsSurface.driveSettingsDocId) {
          list.splice(i, 1);
          knownIds.delete(e.id);
          changed = true;
          continue;
        }
        if (tombstones[e.id]) {
          // Archived, but still listed — a reconcile raced the archive handler.
          log.debug(`reconcileHomeDocs: removing archived doc ${e.id}`);
          list.splice(i, 1);
          knownIds.delete(e.id);
          changed = true;
          this.pruneSeenState(e.id);
          continue;
        }
        if (accessibleAmIds.has(e.id)) continue;
        const khDocId = this.resolveKhDocId(e.id);
        if (reachableSet.has(khDocId)) {
          log.debug(`reconcileHomeDocs: removing revoked doc ${e.id}`);
          list.splice(i, 1);
          knownIds.delete(e.id);
          changed = true;
          this.pruneSeenState(e.id);
        }
      }

      // A tombstone whose doc the user-group can no longer access is done: the
      // revoke landed (or access was withdrawn), so the derived list alone keeps
      // it out and a future grant should surface the doc again normally.
      for (const amDocId of Object.keys(tombstones)) {
        if (!accessibleAmIds.has(amDocId)) {
          delete tombstones[amDocId];
          removedTombstones.push(amDocId);
        }
      }
      this.settingsSurface.deleteArchivedTombstones(removedTombstones);

      if (changed) {
        await this.host.kv.set(KEYS.docIds, list);
        this.emit({ type: 'doc-list-updated', list });
        // Not awaited: a newly listed document may take a while to arrive (its
        // peer is not linked yet, or its key is still on the way), and this
        // reconcile must not hold up the next one while it does.
        for (const docId of newDocHandles) {
          void this.getOrLoadHandle(docId, 'unbounded')
            .then((handle) => { this.getOrCreateEntry(docId, handle); })
            .catch((err) => log.warn(`reconcileHomeDocs: failed to pre-load ${docId}:`, errMsg(err)));
        }
      }
    } catch (err) {
      log.warn('reconcileHomeDocs failed:', errMsg(err));
    }
  }

  private postStatus(): void {
    const peers = visiblePeerIds(this.repo ? this.repo.peers : []);
    const peerCount = peers.length;
    this.emit({ type: peerCount > 0 ? 'peer-connected' : 'peer-disconnected', peerCount, peers });
  }

  // ── Init ─────────────────────────────────────────────────────────────────
  async init(): Promise<void> {
    // Hydrate the debug-enable flag from its persisted setting. When on it also
    // disables the caches (bypass checks below), traces keyhive calls, and turns
    // the logger up to debug — which is what re-enables the per-message
    // firehoses. Reading it via host.kv is what lets src/shared do this without
    // importing the browser's idb-storage (tests/layering.test.ts); the browser
    // main thread has its own copy of this in ui/log-config.ts.
    try {
      this.debugEnabled = (await this.host.kv.settingGet('debug-enable')) === true;
    } catch (err) {
      log.warn('failed to read debug-enable setting:', errMsg(err));
    }
    if (this.debugEnabled) setLogLevel('debug');

    // Resolve the settings storage mode from the single KEYS.driveSettings value:
    // a string is a settings-doc id ⇒ SHARED; an object (or absent) ⇒ LOCAL (default).
    // Must happen before the ensureDriveSettingsDoc() below so it dispatches correctly.
    try {
      const v = await this.host.kv.get<unknown>(KEYS.driveSettings);
      this.settingsSurface.settingsMode = typeof v === 'string' ? 'shared' : 'local';
    } catch (err) {
      log.warn('failed to read settings-storage mode:', errMsg(err));
      this.settingsSurface.settingsMode = 'local';
    }

    // Load device-local seen state (docId → sorted heads) up front, so seen-state
    // works even if keyhive init fails below. Persisted by persistLastViewed().
    try {
      this.lastViewedHeads = (await this.host.kv.get<Record<string, string[]>>(KEYS.lastViewedHeads)) ?? {};
    } catch (err) {
      log.warn('failed to read last-viewed heads:', errMsg(err));
      this.lastViewedHeads = {};
    }

    // When each other device was last heard from (peer-last-seen.ts) — what an
    // offline row shows. Device-local like the seen state above, and in no
    // backup. Built before the repo: the channel reports messages to it from
    // the moment a peer is there.
    let storedLastSeen: unknown = null;
    try {
      storedLastSeen = await this.host.kv.get<unknown>(PEER_LAST_SEEN_KEY);
    } catch (err) {
      log.warn('failed to read peer last-seen times:', errMsg(err));
    }
    const lastSeen = new PeerLastSeen({
      stored: storedLastSeen,
      save: (seen) => {
        this.host.kv.set(PEER_LAST_SEEN_KEY, seen)
          .catch((err) => log.warn('failed to store peer last-seen times:', errMsg(err)));
      },
      announce: (seen) => this.emit({ type: 'peer-last-seen', seen }),
    });

    try {
      const kh = await createKeyhiveRepo({
        storage: this.host.storage,
        networkAdapter: this.host.network.networkAdapter,
        // A label only: the bridge appends a per-boot random component, so the
        // peerId is `<device key>-drive-<random>` (see peer-id.ts). One engine
        // per device is enforced above this, by the tab-leader Web Lock.
        peerIdSuffix: 'drive',
        // Debug mode only: record the most-recent keyhive (Rust/WASM) call so the
        // worker's error handler can name the call that trapped when the worker dies
        // on a WASM `unreachable` panic. See reportWorkerError in automerge-worker.ts.
        onKeyhiveCall: this.debugEnabled ? (method) => { this.lastKeyhiveCall = method; } : undefined,
        // Test builds only (see automerge-worker.ts); unset in prod →
        // keyhive-repo's 2000ms default.
        syncRequestInterval: this.syncRequestInterval,
        getUserGroupId: async () => (await this.host.kv.get<string>(KEYS.userGroupId)) ?? null,
        setUserGroupId: async (groupId) => { await this.host.kv.set(KEYS.userGroupId, groupId); },
        // The friend roster lives in settings; with the groups keyhive knows
        // share a document, it is who this device is related to.
        friendGroupIds: () => Object.keys(this.settingsSurface.driveSettingsDoc()?.friends ?? {}),
        onPeerHeard: (peerId) => lastSeen.heard(peerId),
        onBeforeShareConfigChanged: () => {
          // After keyhive ingests remote ops, (re)resolve the settings doc (so a
          // deferred pointer or a just-synced settings doc loads) AND reconcile the
          // home list. Run independently so settings-doc sync never delays the home
          // list — reconcile's own safety-net drops the settings doc if it races
          // ahead of driveSettingsDocId being set.
          void this.settingsSurface.ensureDriveSettingsDoc();
          void this.reconcileHomeDocs();
          // Remote ops can add doc co-member groups the relay watch must name.
          this.rendezvousSurface.scheduleRelayWatchRefresh();
          this.emit({ type: 'kh-state-changed' });
        },
      });
      this.repo = kh.repo;
      this.khRepo = kh;
      this.khIntegration = kh.integration;
      this.khOps = kh.khOps;
      this.bridge = kh.bridge;
      this.Automerge = kh.Automerge;
      this.decodeHeads = kh.decodeHeads;
      this.PresenceClass = kh.Presence;
      this.amDocIdFromBytes = kh.amDocIdFromBytes;
      this.khDocIdFromAm = kh.khDocIdFromAm;
      this.setNextDocId = kh.setNextDocId;

      // Creating or adopting the user group changes what this device announces
      // to the relay, and not every path that does so also touches the settings
      // doc — wrap the two group-shaping ops so no call site is missed.
      for (const method of ['ensureUserGroup', 'linkDevice'] as const) {
        const orig = (this.khOps as any)[method].bind(this.khOps);
        (this.khOps as any)[method] = async (...args: unknown[]) => {
          const result = await orig(...args);
          this.rendezvousSurface.scheduleRelayWatchRefresh();
          return result;
        };
      }

      // Route inbound rendezvous frames from the host's socket into the engine.
      this.host.network.onRendezvousFrame((frame) => this.rendezvousSurface.handleRendezvousFrame(frame));

      // Declare (and on every reconnect re-declare) whom the relay may pair us
      // with. Its discovery state is per-socket, so a fresh socket starts
      // undeclared — and an undeclared device is invisible to everyone.
      this.host.network.onSocketOpen?.(() => {
        // A new socket: every peer is introduced afresh, and one that left
        // while the old socket was down is never reported gone. Sessions made
        // over the old one end here, before the declaration that brings the
        // peers back.
        kh.channel.resetAll();
        this.rendezvousSurface.lastRelayWatch = null;
        void this.rendezvousSurface.refreshRelayWatch();
        // Rendezvous topics are per-socket at the relay too: a link this device
        // is showing, or waiting on, must be listened to again on the new one.
        this.rendezvousSurface.resubscribeRendezvous();
      });

      // The last-seen record is told first, so its push precedes the peer
      // list that drops the device: a row is never drawn offline without its time.
      const ns = this.repo.networkSubsystem;
      ns.on('peer', ({ peerId }: { peerId: string }) => {
        if (peerId !== RELAY_PEER_ID) lastSeen.connected(peerId);
        this.postStatus();
      });
      ns.on('peer-disconnected', ({ peerId }: { peerId: string }) => {
        if (peerId !== RELAY_PEER_ID) lastSeen.disconnected(peerId);
        this.postStatus();
      });
      // A peer announced before these listeners were attached.
      for (const peerId of visiblePeerIds(this.repo.peers)) lastSeen.connected(peerId);
      // Devices that are offline at startup show their time from the first paint.
      this.emit({ type: 'peer-last-seen', seen: lastSeen.current() });
      // Nothing announces a tab being closed, so the connected devices' times
      // are stored as it goes; a closed tab or a crash loses at most this long.
      const lastSeenFlush = setInterval(() => lastSeen.flush(), PEER_LAST_SEEN_FLUSH_MS);
      // Node only (browser timers are numbers): must not hold a CLI command open.
      (lastSeenFlush as any).unref?.();

      log.info('secure repo created, peerId:', this.repo.peerId);

      // Pre-register docs with keyhive and push doc list + contact names BEFORE
      // kh-ready so code awaiting keyhiveReady can read them immediately.
      const earlyList = (await this.host.kv.get<StoredDocEntry[]>(KEYS.docIds)) ?? [];
      for (const entry of earlyList) {
        const khDocId = this.resolveKhDocId(entry.id);
        try {
          await this.khOps.registerSharingGroup(khDocId);
        } catch (err) {
          log.warn(`Failed to pre-register doc ${entry.id}:`, errMsg(err));
        }
      }
      this.emit({ type: 'doc-list-updated', list: earlyList });
      // Load (or, for a user-group that has none yet, create + migrate) the synced
      // DriveSettings doc so contact/device names are ready for the broadcasts below.
      await this.settingsSurface.ensureDriveSettingsDoc();
      // Missing last-viewed record = unseen: computable without loading any doc.
      // Docs WITH a record stay absent (unknown) until they load and compare —
      // avoids a dot-flash on every start.
      for (const e of earlyList) if (!this.lastViewedHeads![e.id]) this.unseenChanges[e.id] = true;
      this.emitUnseen();
      this.settingsSurface.broadcastNames('friends');
      this.settingsSurface.broadcastNames('deviceNames');
      // Initial relay discovery declaration (settings doc + keyhive are ready;
      // if the socket isn't open yet, the onSocketOpen re-send covers it).
      void this.rendezvousSurface.refreshRelayWatch();
      this.emit({ type: 'kh-ready' });
      // A device or friend removed since is nobody's row any more: forget its
      // last-seen time. Not awaited — the declaration above asks the same
      // question, and startup does not wait on it. And not on an empty answer:
      // that is as likely a keyhive that could not list its groups as a device
      // related to no one, and then every time would be dropped for nothing.
      void kh.relations.get()
        .then((related) => { if (related.size > 0) lastSeen.prune((device) => related.has(device)); })
        .catch((err) => log.warn('pruning peer last-seen times failed:', errMsg(err)));
    } catch (khErr: any) {
      if (khErr instanceof KeyhiveResetRequiredError) {
        // Old-format keyhive state. Not a failure to report as one: nothing was
        // booted and nothing was changed. Say so and stop — the UI swaps in the
        // reset screen, and engine-recovery.ts gates every request from here.
        const docCount = ((await this.host.kv.get<StoredDocEntry[]>(KEYS.docIds)) ?? []).length;
        this.resetRequired = { reason: khErr.reason, docCount };
        log.warn(`keyhive state is in an older format (${khErr.reason}); waiting for a reset`);
        this.emit({ type: 'reset-required', reason: khErr.reason, docCount });
        return;
      }
      log.error('keyhive init failed:', khErr);
      this.emit({ type: 'kh-error', message: errMsg(khErr) });
    }

    // If the repo never came up (keyhive init threw), stop here — there is nothing
    // to reconcile or watch, and emitting `ready` would dereference a null repo.
    if (!this.repo) {
      this.emit({ type: 'error', message: 'init failed: repo not created (keyhive init error above)' });
      return;
    }

    // Detect a dangling user-group (id persisted but its group missing from keyhive).
    const danglingGroup = this.khOps ? await this.khOps.findDanglingUserGroup() : null;
    if (danglingGroup) {
      log.error(`user-group ${danglingGroup} is dangling — skipping reconcile to preserve the home list`);
      this.emit({
        type: 'data-warning',
        message: `Your user-group is missing from local keyhive storage (likely from a data migration). Documents are preserved, but sharing is broken — reset via Settings → Delete All Data.`,
      });
    } else {
      void this.reconcileHomeDocs();
    }

    log.info('init complete');
    this.emit({ type: 'ready', peerId: this.repo!.peerId });
  }

  // ── Message dispatch (browser worker shell) ────────────────────────────────
  /**
   * Handle a MainToWorker message. `post` receives query-result messages for
   * subscribe-query (defaults to host.emit). All other results/broadcasts go via
   * host.emit. hf-port/webrtc-port are transport concerns handled by the shell.
   */
  async handleMessage(msg: MainToWorker): Promise<void> {
    const emit = (m: WorkerToMain) => this.host.emit(m);

    if (msg.type === 'init') {
      try { await this.init(); }
      catch (err: any) {
        log.error('init failed:', err);
        emit({ type: 'error', message: errMsg(err) });
      }
      return;
    }

    if (msg.type === 'set-debug-mode') {
      await this.respond(msg.id, async () => {
        this.debugEnabled = msg.enabled;
        await this.host.kv.settingSet('debug-enable', msg.enabled);
        if (msg.enabled) {
          this.queryResultCache.clear();
          this.jqCache.clear();
          await this.host.kv.delPrefix(CACHE_PREFIX);
        }
      });
      return;
    }


    // Read-only probe (no mutation, no mode flip): the docId of an existing
    // reachable DriveSettings doc to adopt, or null. Used by the Settings page to
    // decide whether "sync settings" is a permanent create (confirm) or a reuse.

    // One-way opt-in: migrate the device-local settings blob into a synced DriveSettings
    // doc and switch to SHARED mode. There is no reverse (Shared is permanent).



    if (msg.type === 'clear-caches') {
      await this.respond(msg.id, async () => {
        this.queryResultCache.clear();
        this.jqCache.clear();
        await this.host.kv.delPrefix(CACHE_PREFIX);
      });
      return;
    }

    if (msg.type === 'export-backup') {
      await this.respond(msg.id, () => this.exportBackup(msg.tiers));
      return;
    }

    if (msg.type === 'import-backup') {
      await this.respond(msg.id, () => this.importBackup(msg.payload), 'import-backup failed:');
      return;
    }

    if (msg.type === 'get-doc-list') {
      await this.respond(msg.id, async () => (await this.host.kv.get<StoredDocEntry[]>(KEYS.docIds)) ?? []);
      return;
    }

    if (msg.type === 'create-doc') {
      await this.respond(msg.id, async () => {
        if (!this.repo || !this.khOps || !this.setNextDocId) throw new Error('Secure repo not available');
        const handle = await this.createKeyhiveDocHandle(msg.initialJson);
        {
          const earlyList = (await this.host.kv.get<StoredDocEntry[]>(KEYS.docIds)) ?? [];
          earlyList.unshift({ id: handle.documentId, ...(msg.metadata ?? {}) });
          await this.host.kv.set(KEYS.docIds, earlyList);
          emit({ type: 'doc-list-updated', list: earlyList });
        }
        const docId = handle.documentId;
        const doc = handle.doc();
        if (this.repo.storageSubsystem && doc) {
          this.repo.storageSubsystem.saveDoc(docId, doc).then(() => {
            log.debug(`create-doc: saveDoc OK for ${docId}`);
          }).catch((err: any) => {
            log.error(`create-doc: saveDoc FAILED for ${docId}:`, err);
          });
        }
        return { docId };
      });
      return;
    }

    if (msg.type === 'open-doc') {
      const progress = (pct: number, message: string) =>
        emit({ type: 'open-doc-progress', id: msg.id, pct, message });
      await this.respond(msg.id, async () => {
        this.settingsSurface.pinnedDocs.add(msg.docId);
        if (this.khOps && this.khDocIdFromAm && this.khIntegration) {
          try {
            const doc = await this.khOps.kh.getDocument(this.khDocIdFromAm(msg.docId));
            if (doc) {
              const khDocIdB64 = bytesToBase64(doc.docId.toBytes());
              this.khOps.khDocuments.set(khDocIdB64, doc);
            }
          } catch (err) {
            log.warn('Failed to check keyhive for doc:', errMsg(err));
          }
        }
        progress(10, 'Finding document…');
        const handle = await this.getOrLoadHandle(msg.docId);
        this.getOrCreateEntry(msg.docId, handle);
        progress(50, 'Loading document data…');
        if (handle.isReady ? handle.isReady() : false) {
          progress(100, 'Ready');
          return { docId: msg.docId };
        }
        // Await readiness OR unavailability so a doc no online peer has resolves
        // the wait (as 'unavailable') instead of hanging forever. `Repo.find()`
        // already rejects on unavailable, and getOrLoadHandle bounds the wait
        // for a document that is neither — both caught below — but a handle
        // that reaches this branch and then goes unavailable is reported as an
        // error rather than left pending.
        await handle.whenReady(['ready', 'unavailable']);
        if (handle.isReady ? handle.isReady() : true) {
          progress(100, 'Ready');
          return { docId: msg.docId };
        }
        throw new Error('Document is unavailable — no connected peer has it yet.');
      });
      return;
    }

    if (msg.type === 'subscribe-query') {
      try {
        await this.subscribeQuery(msg.docId, msg.subId, msg.filter, (m) => emit(m), msg.peek, msg.meta, msg.spansPath, msg.allRichText);
      } catch (err: any) {
        emit({ type: 'query-result', subId: msg.subId, result: null, heads: [], error: errMsg(err) });
      }
      return;
    }

    if (msg.type === 'unsubscribe-query') { this.unsubscribeQuery(msg.subId); return; }

    if (msg.type === 'subscribe-validation') {
      const valCacheKey = validationCacheKey(msg.docId);
      const valMemCached = this.queryResultCache.get(valCacheKey);
      if (valMemCached) {
        emit({ type: 'update-validation', docId: msg.docId, errors: valMemCached.result });
      } else {
        const valIdbCached = await this.host.kv.get<QueryCacheEntry>(valCacheKey);
        if (valIdbCached) {
          this.queryResultCache.set(valCacheKey, valIdbCached);
          emit({ type: 'update-validation', docId: msg.docId, errors: valIdbCached.result });
        }
      }
      try {
        const handle = await this.getOrLoadHandle(msg.docId);
        const entry = this.getOrCreateEntry(msg.docId, handle);
        entry.validationSubscribed = true;
        await this.pushToSubscriptions(msg.docId);
      } catch (err: any) {
        emit({ type: 'update-validation', docId: msg.docId, errors: [] });
      }
      return;
    }

    if (msg.type === 'unsubscribe-validation') {
      const entry = this.docRegistry.get(msg.docId);
      if (entry) entry.validationSubscribed = false;
      return;
    }

    if (msg.type === 'set-doc-version') {
      try {
        const entry = this.docRegistry.get(msg.docId);
        if (!entry) return;
        entry.pinnedVersion = msg.version;
        await this.pushToSubscriptions(msg.docId);
      } catch (err: any) {
        log.warn('set-doc-version failed:', errMsg(err));
      }
      return;
    }

    if (msg.type === 'update-doc') {
      await this.respond(msg.id, async () => {
        const handle = await this.getOrLoadHandle(msg.docId);
        const workerFns: Record<string, any> = {
          deepAssign,
          // Rich-text editors send plain-JSON Peritext ops (see rich-text-ops.ts);
          // this bridges them to the engine's own Automerge module.
          richText: (d: any, path: (string | number)[], ops: RichTextOp[]) =>
            applyRichTextOps(this.Automerge, d, path, ops),
          // A string stored as one scalar, with no per-character ops: for text
          // written once and never edited in place (see schemas/practice.ts).
          immutableString: (s: string) => new this.Automerge.ImmutableString(s),
        };
        const argVals = (msg.args as any[]).map((a: any) =>
          a && typeof a === 'object' && '__workerFn__' in a ? workerFns[a.__workerFn__] : a
        );
        const applyFn = (d: any) => {
          const fn = new Function('return ' + msg.fnSource)();
          fn(d, ...argVals);
        };
        await this.applyDocChange(msg.docId, applyFn, handle);
      }, '[engine] update-doc failed:');
      return;
    }

    if (msg.type === 'flush-storage') {
      await this.respond(msg.id, async () => this.flushStorage(msg.docId));
      return;
    }

    if (msg.type === 'get-doc-history') {
      await this.respond(msg.id, async () => {
        const handle = await this.getOrLoadHandle(msg.docId);
        const doc = handle.doc();
        if (!doc) throw new Error('Document not ready');
        return this.historyIndexFor(msg.docId, doc).times.map((time, version) => ({ version, time }));
      });
      return;
    }

    if (msg.type === 'debug-get-version-patches') {
      await this.respond(msg.id, async () => {
        const { patches } = await this.watchSurface.diffVersions(msg.docId, msg.version - 1, msg.version);
        return patches;
      });
      return;
    }

    if (msg.type === 'get-version-changes') {
      await this.respond(msg.id, async () => {
        const { patches, beforeHeads } = await this.watchSurface.diffVersions(msg.docId, msg.version - 1, msg.version);
        const doc = (await this.getOrLoadHandle(msg.docId)).doc();
        // Old values come from a plain mirror of the document BEFORE the version,
        // patched forward as the walk goes (version-changes.ts).
        const mirror = beforeHeads.length === 0 ? {} : this.Automerge.toJS(this.Automerge.view(doc, beforeHeads));
        return describeVersionChanges(patches, mirror, (m, p) => this.Automerge.applyPatch(m, p));
      });
      return;
    }

    if (msg.type === 'restore-doc-to-heads') {
      await this.respond(msg.id, async () => {
        const handle = await this.getOrLoadHandle(msg.docId);
        const targetDoc = handle.view(msg.heads as any).doc();
        if (!targetDoc) throw new Error('Could not view document at heads');
        await this.restoreDoc(msg.docId, targetDoc);
      });
      return;
    }

    if (msg.type === 'restore-doc-to-version') {
      await this.respond(msg.id, async () => {
        const doc = (await this.getOrLoadHandle(msg.docId)).doc();
        const versionHeads = doc ? this.historyIndexFor(msg.docId, doc).heads[msg.version] : undefined;
        if (!versionHeads) throw new Error(`Version ${msg.version} not found`);
        await this.restoreDoc(msg.docId, this.Automerge.view(doc, versionHeads));
      });
      return;
    }

    if (msg.type === 'text-cursors') {
      await this.respond(msg.id, async () => {
        const handle = await this.getOrLoadHandle(msg.docId);
        const doc = handle.doc();
        if (!doc) throw new Error('Document not ready');
        // The positions are indices into the text the caller is showing, which
        // is the version it names and not necessarily this one: pushes are
        // messages, so the page can be several peer edits behind the document
        // (a peer's edits arrive in bursts). Read against the newer text, the
        // same index is a different character, and the caret would follow that
        // one from then on. A cursor minted on the older view names the right
        // character and resolves in every later version.
        const named = this.docAtHeads(doc, msg.heads);
        if (msg.heads?.length && !named) {
          // The page only names heads this engine pushed for this document.
          log.warn(`text-cursors: ${msg.docId} has no such version; reading the positions against the newest`);
        }
        return msg.positions.map((p: number) => this.Automerge.getCursor(named ?? doc, msg.path, p));
      });
      return;
    }

    if (msg.type === 'subscribe-cursors') {
      // Fire-and-forget: replace the token set for this path, then push so the
      // caller gets positions immediately instead of waiting for someone to type
      // (pushToSubscriptions treats a changed cursor map as a reason to post).
      // Stored regardless of load state — resolution is lazy, so a registration
      // that arrives before the handle is ready still takes effect on first push.
      const key = stableJson(msg.path);
      let byPath = this.cursorSubs.get(msg.docId);
      if (msg.tokens.length === 0) {
        byPath?.delete(key);
        if (byPath && byPath.size === 0) this.cursorSubs.delete(msg.docId);
      } else {
        if (!byPath) { byPath = new Map(); this.cursorSubs.set(msg.docId, byPath); }
        byPath.set(key, [...msg.tokens]);
      }
      await this.pushToSubscriptions(msg.docId);
      return;
    }




    if (msg.type === 'archive-doc') {
      await this.respond(msg.id, async () => {
        // Tombstone FIRST (empty baseline), so a reconcile racing this handler
        // (any keyhive ingest triggers one) can't re-add the doc between the
        // list write and the revoke below. The baseline is upgraded to the real
        // grant signatures once revokeMyAccess reports them. The tombstone now
        // lives in the synced DriveSettings doc, so an archive propagates to the
        // user's other devices (archiving requires a user-group, so it exists).
        await this.settingsSurface.ensureDriveSettingsDoc({ create: true });
        this.settingsSurface.setArchivedTombstone(msg.docId, { grantSigs: [] });
        const list = (await this.host.kv.get<StoredDocEntry[]>(KEYS.docIds)) ?? [];
        const removedEntry = list.find(e => e.id === msg.docId);
        const filtered = list.filter(e => e.id !== msg.docId);
        await this.host.kv.set(KEYS.docIds, filtered);
        this.presenceSurface.cancelPending(msg.docId);
        this.presenceSurface.teardown(msg.docId);
        const entry = this.docRegistry.get(msg.docId);
        if (entry) {
          for (const subId of entry.subscriptions.keys()) this.subIdToDocId.delete(subId);
          this.docRegistry.delete(msg.docId);
        }
        this.cursorSubs.delete(msg.docId);
        this.queryResultCache.deletePrefix(docCachePrefix(msg.docId));
        await this.host.kv.delPrefix(docCachePrefix(msg.docId));
        this.pruneSeenState(msg.docId);
        const removedKhDocId = removedEntry ? this.resolveKhDocId(msg.docId) : null;
        let status: string = 'not-found';
        if (removedKhDocId && this.khOps) {
          try {
            const res = await this.khOps.revokeMyAccess(removedKhDocId);
            status = res.status;
            if (res.grantSigs.length) {
              this.settingsSurface.setArchivedTombstone(msg.docId, { grantSigs: res.grantSigs });
            }
          } catch (err: any) {
            log.warn('revokeMyAccess failed on archive:', errMsg(err));
            status = 'no-authority';
          }
          this.khOps.khDocuments.delete(removedKhDocId);
        }
        // Drop the doc's local automerge data (local-only: peers keep theirs).
        try { this.repo?.delete(msg.docId as any); } catch (err: any) {
          log.warn('repo.delete failed on archive:', errMsg(err));
        }
        this.emit({ type: 'doc-list-updated', list: filtered });
        return { status };
      }, '[engine] archive-doc failed:');
      return;
    }

    // Pure keyhive delegations: one entry per message type. Args match the khOps
    // method except the resolveKhDocId wrappers. kh-receive-contact-card /
    // kh-get-known-friends and the kh-rdv-* rendezvous handlers live in the
    // settings / rendezvous mixins.
    const khDelegates: Record<string, (kh: KeyhiveOps, m: any) => Promise<unknown> | unknown> = {
      'kh-get-identity': (kh) => kh.getIdentity(),
      'kh-get-contact-card': (kh) => kh.getContactCard(),
      'kh-get-doc-members': (kh, m) => kh.getDocMembers(this.resolveKhDocId(m.docId)).then(members => ({ members })),
      'kh-get-my-access': (kh, m) => kh.getMyAccess(this.resolveKhDocId(m.docId)),
      'kh-add-member': (kh, m) => kh.addMember(m.agentId, this.resolveKhDocId(m.docId), m.role),
      'kh-revoke-member': (kh, m) => kh.revokeMember(m.agentId, this.resolveKhDocId(m.docId)),
      'kh-change-role': (kh, m) => kh.changeRole(m.agentId, this.resolveKhDocId(m.docId), m.newRole),
      'kh-list-devices': (kh) => kh.listGroupDevices(),
      'kh-remove-device': (kh, m) => kh.removeDeviceFromGroup(m.agentId),
      'kh-change-device-role': (kh, m) => kh.changeDeviceRole(m.agentId, m.newRole),
      // The client's ensureUserGroup unwraps `{ userGroupId }` (it caches the id
      // for the group's contact card), so this delegate — unlike the others —
      // wraps the raw keyhive result.
      'kh-ensure-user-group': async (kh, m) => ({
        userGroupId: await kh.ensureUserGroup({ create: m.create, adoptGroupId: m.adoptGroupId, waitForSync: m.waitForSync }),
      }),
    };
    const khDelegate = khDelegates[msg.type];
    if (khDelegate) {
      const m = msg as any;
      await this.respond(m.id, () => {
        if (!this.khOps) throw new Error('Keyhive not available');
        return khDelegate(this.khOps, m);
      });
      return;
    }



    if (msg.type === 'query') {
      try {
        const handle = await this.getOrLoadHandle(msg.docId);
        const doc = handle.doc();
        const heads: string[] = handle.heads ? handle.heads() : [];
        if (!doc) {
          emit({ type: 'result', id: msg.id, error: 'Document not ready' });
          return;
        }
        // Use runQuery (same path as subscribeQuery) so a one-shot query returns
        // the FIRST jq output, not the raw output-stream array. compile()(doc)
        // yields an array; forwarding it unwrapped made queryDoc hand callers
        // `[{...}]` instead of `{...}` — see AllCalendars' `doc['@type']` filter.
        const result = await this.runQuery(msg.filter, doc);
        if (!msg.peek) this.markViewed(msg.docId, heads);
        emit({ type: 'result', id: msg.id, result: { result, heads } });
      } catch (err: any) {
        // "unavailable"/"not ready" just means the doc hasn't synced/loaded yet
        // — an expected transient while a caller polls a doc into existence (the
        // error is still returned below so the poll keeps going). Only genuine
        // failures (e.g. a bad jq filter) warrant an error-level log.
        const m = errMsg(err);
        if (/unavailable|not ready/i.test(m)) {
          log.debug('query deferred (doc not ready) for', msg.docId);
        } else {
          log.error('query failed for', msg.docId, err);
        }
        emit({ type: 'result', id: msg.id, error: m });
      }
      return;
    }
  }
}

/**
 * The composed engine: settings → presence → rendezvous → watch → recovery,
 * layered over the core. Recovery is outermost on purpose: its `handleMessage`
 * runs first, so while the engine is blocked no inner layer ever sees a request. Each mixin assigns its `*Surface` hook in a field initializer (they
 * avoid constructors so the composed class keeps the core's `(host, opts)`
 * signature — see engine-settings.ts), and the core's `init()`/`handleMessage`
 * reach subsystem state through those hooks.
 */
export const DriveEngine = EngineRecovery(EngineWatch(EngineRendezvous(EnginePresence(EngineSettings(EngineCore)))));

/** The composed engine's instance type (mixins' public members included). */
export type DriveEngineInstance = InstanceType<typeof DriveEngine>;

// Re-exports kept for the tests and the CLI (see Phase 3 split):
export type { EngineSettingsSurface } from './engine-settings';
export type { EnginePresenceSurface } from './engine-presence';
export type { EngineRendezvousSurface } from './engine-rendezvous';
export type { EngineWatchSurface, WatchUpdate } from './engine-watch';
export { RDV_MAX_DATA_BYTES } from './engine-rendezvous';
export { freshPresencePeerIds, PRESENCE_STALE_MS, PRESENCE_HEARTBEAT_MS } from './engine-presence';
