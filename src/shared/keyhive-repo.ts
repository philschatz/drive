/**
 * Shared keyhive-enabled Automerge Repo construction.
 *
 * The browser worker, the CLI and the CalDAV bridge all boot the same stack
 * here: the device key, the keyhive backend (`KeyhiveBackend`, which owns
 * storage, encryption and sync), the Repo on top of it, the secure channel and
 * document links underneath it, and `KeyhiveOps`. The caller injects the
 * storage adapter, the relay/WebRTC adapter, the peerId label, and how the
 * user-group id persists.
 *
 * This is the app's ONLY import of the bridge (`@automerge/automerge-repo-keyhive`).
 * What travels between two devices, from the bottom up:
 *
 * - **The secure channel** (secure-channel.ts) over the relay/WebRTC adapter the
 *   caller hands in. A peer exists above it only once it has proved the device
 *   key in its peerId, and every message is sealed for that one device. The
 *   relay sees who is introduced to whom, and sizes and timing; nothing else.
 * - **A link per peer device** (subduction-links.ts), inside the channel: a byte
 *   transport handed to the backend's subduction node, which authenticates the
 *   same device key again in its own handshake.
 * - **On the link: keyhive's own state and the documents.** The backend syncs
 *   keyhive state (membership, keys) with each linked device — keyhive decides
 *   which of its events a device is sent. Documents are stored and synced as
 *   ciphertext: every record is encrypted under the document's keyhive key
 *   before it reaches subduction's store, and decrypted on the way out of it.
 *   A document moves between two devices only when keyhive says the other one
 *   is in it (`syncPolicy` below), so a device that is not a member is not
 *   told the document exists.
 *
 * So a document is protected twice: sealed for the device it is sent to, and
 * encrypted for the members of the document. The first keeps the relay out of
 * everything; the second is what holds when a device should no longer be able
 * to read — a member removed from a document cannot read what is written after
 * the writer has heard of it, whoever hands it the bytes.
 *
 * **Who a device is related to** is also decided here (`relations`): its user's
 * other devices, friends' devices, and the devices of groups it shares a
 * document with. The channel proves a peer holds the key in its peerId, which
 * anyone can mint; being related is what a direct (WebRTC) connection requires,
 * since negotiating one tells the other side this device's network addresses.
 * That negotiation travels as sealed channel messages — see webrtc-signal.ts.
 *
 * **Which module instances.** keyhive and subduction are WASM, and a WASM
 * object belongs to the module instance that made it. The bridge is ESM and
 * imports `@keyhive/keyhive/slim`; an `Identifier` built by another copy of
 * that module (the CommonJS build `require` resolves to under ts-node) is not
 * one the bridge's keyhive accepts. So every module this file uses arrives
 * through one loader (`loadModules`): the default suits a bundler and Jest,
 * where an import has one answer; the Node hosts pass a loader that imports
 * natively (src/cli/keyhive-node-shim.ts).
 */
import { Encoder, decode } from 'cbor-x';
import { KeyhiveOps, errMsg } from './keyhive-ops';
import type { RelatedDevice } from './keyhive-types';
import { agentIdOfPeerId } from './peer-id';
import { RELAY_PEER_ID } from './relay-identity';
import { WRTC_SIGNAL } from './webrtc-signal';
import { agreementKeyOf, makeDiscoveryTokenBuilder } from './discovery-tokens';
import { isWebRTCSignal, type WebRTCRelayAdapter } from './webrtc-relay-adapter';
import { makeSecureChannelAdapter, type SecureChannelControl, type SecureChannelTimings } from './secure-channel';
import { startSubductionLinks, type SubductionLinks, type LinkTimings } from './subduction-links';
import type { NetworkAdapterInterface } from './net-adapter';
import { batchIncomingRecords, type RecordBatchTimings } from './record-batching';
import { DEVICE_KEY_STORAGE_KEY, type DriveStorageAdapter } from './drive-storage';
import type { LegacyStorage } from './legacy-storage';
import { ensureKeyhiveStorageUsable } from './keyhive-format';
import { createLogger } from './logger';

const log = createLogger('keyhive');

/** The modules the stack is built from — see "Which module instances" above. */
export interface StackModules {
  /** `@automerge/automerge-repo` (Repo, Presence, the document-id codecs). */
  repo: any;
  /** `@automerge/automerge-repo-keyhive` (KeyhiveBackend). */
  bridge: any;
  /** `@keyhive/keyhive/slim` — the instance the bridge itself imports. */
  keyhive: any;
  /** `@automerge/automerge`. */
  Automerge: any;
}

/**
 * The default loader. The non-`/slim` entries of the subduction backend and of
 * automerge-repo initialise their WASM as a side effect of being imported; the
 * `/slim` entries the bridge uses share those instances.
 */
export async function loadStackModules(): Promise<StackModules> {
  await import('@automerge/automerge-repo-subduction');
  const repo: any = await import('@automerge/automerge-repo');
  const bridge: any = await import('@automerge/automerge-repo-keyhive');
  const keyhive: any = await import('@keyhive/keyhive/slim');
  const Automerge: any = await import('@automerge/automerge');
  return { repo, bridge, keyhive, Automerge };
}

export interface CreateKeyhiveRepoOptions {
  /**
   * Where everything is kept: the device key, keyhive's state and the documents
   * (as ciphertext). The backend owns it from here on and closes it.
   */
  storage: DriveStorageAdapter;
  /**
   * What an earlier build left on this device, if the host can hold any
   * (legacy-storage.ts). Only looked at while `storage` is still empty: old
   * state there means the device must be reset first, and this throws
   * `KeyhiveResetRequiredError` before anything is started (keyhive-format.ts).
   */
  legacyStorage?: LegacyStorage;
  /** The relay adapter (already wrapped for WebRTC where there is one). A
   * local-only caller passes one that never connects. */
  networkAdapter: NetworkAdapterInterface;
  /** A readability label for the peerId ('drive', 'caldav-server') — NOT
   * identity (that is the verifying key in front of it) and NOT unique: a
   * random component is added per boot, so the peerId is
   * `<key>-<label>-<random>` (see peer-id.ts). */
  peerIdSuffix: string;
  /** Read the persisted personal user-group id (base64), or null if none. */
  getUserGroupId: () => Promise<string | null>;
  /** Persist the personal user-group id (base64). */
  setUserGroupId: (id: string) => Promise<void>;
  /**
   * Whether a link with this device (its 32-byte keyhive key) is wanted. Asked
   * before a link is opened or accepted, and again when keyhive's state
   * changes. Default: every peer the relay introduces — document access is
   * still decided per document, by keyhive.
   */
  mayLinkDevice?: (deviceKey: Uint8Array) => Promise<boolean>;
  /**
   * The user-group ids (base64) on this user's friend roster, which lives in
   * the engine's settings. With the groups keyhive knows share a document, they
   * are who this device is related to (`KeyhiveRepo.relations`). Call
   * `relations.invalidate()` when the roster changes. Default: none.
   */
  friendGroupIds?: () => string[] | Promise<string[]>;
  /** Secure-channel waits (hello retry, reordering), in ms. Shorten only under test. */
  channelTimings?: Partial<SecureChannelTimings>;
  /** Link waits (handshake, retry), in ms. Shorten only under test. */
  linkTimings?: Partial<LinkTimings>;
  /**
   * Subduction's request deadline, in ms. Defaults to subduction's own. Shorten
   * only under test: the deadline's timer outlives the round, so a process that
   * has synced with a peer cannot exit until it has passed.
   */
  syncTimeoutMs?: number;
  /**
   * Called when keyhive's state has changed — a membership, a key, from this
   * device or a peer — once things have been quiet for `keyhiveChangedDebounceMs`.
   * The engine reconciles its home list and tells the page from here.
   */
  onKeyhiveChanged?: () => void;
  /** Defaults to 2000. Lower it only under test. */
  keyhiveChangedDebounceMs?: number;
  /**
   * Debug hook: invoked with the method name just before every keyhive WASM call
   * runs, then with `null` once it succeeds. Only wired when debug mode is on. Used
   * to trace which Rust call trapped when the worker dies on a WASM `unreachable`
   * panic (see the crash banner in worker-client.ts) — the non-null value is only
   * live while a call is in flight. Undefined = no tracing, zero overhead.
   */
  onKeyhiveCall?: (method: string | null) => void;
  /**
   * How often (ms) keyhive state is checked against each linked peer. Defaults
   * to 2000 (production). Lower it only under test: more frequent sync is more
   * traffic.
   */
  syncRequestInterval?: number;
  /**
   * Called with the sender of every message that opens on the secure channel —
   * so the peerId is proved, not claimed. It is how the engine knows when a
   * device was last there (peer-last-seen.ts). Runs per message: keep it to a
   * map write.
   */
  onPeerHeard?: (peerId: string) => void;
  /** How incoming records are batched for the Repo (record-batching.ts). Shorten only under test. */
  recordBatchTimings?: Partial<RecordBatchTimings>;
  /** Where the stack's modules come from. Defaults to `loadStackModules`. */
  loadModules?: () => Promise<StackModules>;
}

/** The peers the secure channel has announced: each has proved its device key. */
export interface ChannelPeers {
  list(): string[];
  /** Returns a function that stops listening. */
  onJoined(listener: (peerId: string) => void): () => void;
  onLeft(listener: (peerId: string) => void): () => void;
}

export interface KeyhiveRepo {
  repo: any;
  khOps: KeyhiveOps;
  /** This boot's peerId: `<base64 device key>-<label>-<random>`. */
  peerId: string;
  /** The `@keyhive/keyhive` module the stack runs on: its constructors (`ChangeId`, `Identifier`, `Encrypted`, …). */
  bridge: any;
  /** @automerge/automerge namespace (getHistory, diff, getHeads, …). */
  Automerge: any;
  /** automerge-repo Presence class. */
  Presence: any;
  /**
   * A handle's heads → Automerge change hashes. `handle.heads()` — which is
   * what every push to the page carries — is automerge-repo's own encoding
   * (base58check), and Automerge itself (`view`, `hasHeads`, `diff`) takes hex.
   * Throws on anything that is not such heads.
   */
  decodeHeads: (heads: string[]) => string[];
  /** Convert keyhive doc-id bytes (== the document's binary id) → automerge doc id string. */
  amDocIdFromBytes: (bytes: Uint8Array) => string;
  /** The inverse: an automerge doc id string → the keyhive DocumentId with the same bytes. */
  khDocIdFromAm: (docId: string) => any;
  /**
   * Create a document: keyhive generates its id, the personal user-group is a
   * co-root of it (see KeyhiveOps.newDocumentCoparents for why that can only
   * happen now), and the initial content is its first, encrypted, record.
   * Resolves to the handle once that record is stored.
   */
  createDocument: (initialValue?: unknown) => Promise<any>;
  /**
   * Create a document from an `Automerge.save()` binary, history included,
   * under a new id — co-rooted like any other. Only a binary whose changes are
   * all signed can be taken this way: a document here is attested, and this
   * rejects for one saved by a build from before that (its content has to be
   * copied into a new document instead).
   */
  importDocument: (binary: Uint8Array) => Promise<any>;
  /**
   * The content of an `Automerge.save()` binary, to look at: nothing is stored
   * and no document is created. Takes a signed binary (what this build saves;
   * a plain `Automerge.load` refuses one) as well as one from before documents
   * were signed. Throws for bytes that are neither.
   */
  readSaved: (binary: Uint8Array) => any;
  /**
   * The handle of a document, once it is readable here. Unlike `repo.find`,
   * "nothing has it right now" is not an answer: this goes on waiting — for the
   * peer that has it to be linked, or for the key that opens it to arrive —
   * until `signal` aborts. Rejects when the document is deleted here while it
   * is waited for, or its storage failed. (One deleted here earlier is simply
   * not here: the Repo does not remember a deletion.)
   */
  openDocument: (docId: string, signal?: AbortSignal) => Promise<any>;
  /** Start a full keyhive sync round with every linked peer now. */
  syncKeyhive: () => void;
  /**
   * Resolves once everything accepted so far is on disk: keyhive's events, and
   * the records of `docIds` (of every open document when omitted). Rejects if
   * something could not be stored, or is still waiting for a key to be encrypted under.
   */
  flush: (docIds?: string[]) => Promise<void>;
  /** Records of an open document received but not yet readable (their key has not arrived). */
  pendingCount: (docId: string) => number;
  /** The secure channel to peer devices: its state, and the reset a reopened relay socket needs. */
  channel: SecureChannelControl;
  /** The peers the channel has announced. */
  peers: ChannelPeers;
  /** The links to peer devices (subduction-links.ts). */
  links: SubductionLinks;
  /**
   * The devices this one is related to, by device key (base64 agentId) — see
   * KeyhiveOps.relatedDevices. Cached; `invalidate()` after anything that could
   * change it that keyhive itself does not announce (the friend roster).
   */
  relations: { get(): Promise<Map<string, RelatedDevice>>; invalidate(): void };
  /**
   * What this device presents to the relay to be introduced (discovery-tokens.ts):
   * tokens for every related device, and for the devices named besides — the
   * other device of a link keyhive does not list yet.
   */
  discoveryTokens(alsoDeviceKeys?: Iterable<string>, now?: number): Promise<string[]>;
  /**
   * Stop the links and the channel and shut the Repo down, which flushes and
   * closes storage. Nothing here is usable afterwards. The app never needs
   * this — an engine lives as long as its process — but a test that boots the
   * real stack cannot exit without it.
   */
  close: () => Promise<void>;
}

/** PKCS#8 for an Ed25519 private key is this prefix followed by the 32-byte seed (RFC 8410). */
const PKCS8_ED25519_PREFIX = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];

const hexToBytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
const bytesToHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/**
 * The device's 32-byte Ed25519 seed, from storage, or a new one saved there.
 * Same key and same place as the bridge would use by itself: it is read here
 * because the secure channel and the discovery tokens sign with it too, and
 * they start before the backend exists.
 */
async function loadOrCreateDeviceSeed(storage: DriveStorageAdapter): Promise<Uint8Array> {
  const [stored] = await storage.loadMany([DEVICE_KEY_STORAGE_KEY]);
  if (stored) {
    if (stored.byteLength !== 32) throw new TypeError('The stored device key is not 32 bytes');
    return stored;
  }
  const seed = crypto.getRandomValues(new Uint8Array(32));
  await storage.saveBatch([[DEVICE_KEY_STORAGE_KEY, seed]]);
  return seed;
}

/** The seed as a WebCrypto signing key. Extractable: the discovery tokens derive their X25519 key from it. */
function importDeviceKey(seed: Uint8Array): Promise<CryptoKey> {
  const pkcs8 = new Uint8Array(PKCS8_ED25519_PREFIX.length + seed.length);
  pkcs8.set(PKCS8_ED25519_PREFIX);
  pkcs8.set(seed, PKCS8_ED25519_PREFIX.length);
  return crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', true, ['sign']);
}

/** A per-boot random label, so two boots of one device are two peers. */
function bootLabel(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => (b % 36).toString(36)).join('');
}

/**
 * Wrap a keyhive instance so EVERY method call is serialized on the bridge's
 * queue. keyhive WASM is not reentrant: if one keyhive method is suspended at
 * an await and another runs, it traps — and the backend calls it at any moment
 * a peer syncs. Synchronous getters/properties pass through untouched.
 *
 * `local` is the bridge's own wrapper. A method it defines that needs more
 * than the bare call (`revokeMember` records the documents' heads first) goes
 * through it, and it queues itself.
 */
function serializeKeyhive(local: any, onCall?: (method: string | null) => void): any {
  const raw = local.keyhive();
  const viaLocal = new Set(['revokeMember']);
  const run = <T,>(method: string, call: () => Promise<T>, queued: boolean): Promise<T> => {
    const task = async () => {
      const before = local.changeCounter;
      if (!onCall) {
        const result = await call();
        if (local.changeCounter !== before) local.onLocalChange?.();
        return result;
      }
      // Debug mode: log the call name BEFORE running it. A WASM `unreachable`
      // trap kills the worker before any post-call code runs, so this pre-call
      // trace is what survives to name the culprit (console + crash banner).
      // Clear it (onCall(null)) once the call succeeds so only an in-flight call
      // is ever attributed to a later crash.
      log.debug('→', method);
      onCall(method);
      try {
        const result = await call();
        onCall(null);
        if (local.changeCounter !== before) local.onLocalChange?.();
        return result;
      } catch (err) {
        log.warn('✗', method, err);
        throw err;
      }
    };
    // Never nest: a task waiting on the queue it is running on never runs.
    return queued ? local.queue.run(task) : task();
  };
  return new Proxy(raw, {
    get(target, prop) {
      const method = String(prop);
      if (viaLocal.has(method)) {
        return (...args: any[]) => run(method, () => local[method](...args), false);
      }
      const val = (target as any)[prop];
      if (typeof val !== 'function') return val;
      return (...args: any[]) => run(method, () => Promise.resolve(val.apply(target, args)), true);
    },
  });
}

/** A sync rule subduction can watch (its `SyncRuleSignal`). */
interface SyncRule { access: boolean; announce?: boolean }
function settableRule(initial: SyncRule) {
  let current = initial;
  const listeners = new Set<(rule: SyncRule) => void>();
  return {
    get value() { return current; },
    set(rule: SyncRule) {
      if (rule.access === current.access && rule.announce === current.announce) return;
      current = rule;
      for (const listener of [...listeners]) listener(rule);
    },
    subscribe(listener: (rule: SyncRule) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
/** Keyhive's levels (`Power.level`): relay 0, read 1, edit 2, admin 3. */
const NO_ACCESS = -1;
const RELAY_LEVEL = 0;
const EDIT_LEVEL = 2;
/** A subduction id as lowercase hex: it hands them over as hex strings or as objects with `toBytes()`. */
const idHex = (id: unknown): string =>
  typeof id === 'string' ? id.toLowerCase() : bytesToHex((id as { toBytes(): Uint8Array }).toBytes());
/** Nothing of the document moves between the two, presence included. */
const NOT_A_MEMBER: SyncRule = Object.freeze({ access: false });
/** Both ways, and offered without being asked — whichever side opened the link. */
const MEMBER: SyncRule = Object.freeze({ access: true, announce: true });

export async function createKeyhiveRepo(opts: CreateKeyhiveRepoOptions): Promise<KeyhiveRepo> {
  // First of all, and before a byte is written: is this storage ours to start in?
  await ensureKeyhiveStorageUsable(opts.storage, opts.legacyStorage);
  const { repo: repoModule, bridge, keyhive: KH, Automerge } = await (opts.loadModules ?? loadStackModules)();
  const { Repo, Presence, documentIdToBinary, binaryToDocumentId } = repoModule;
  bridge.initKeyhiveWasm();
  // The bridge has its own levelled logger, which writes straight to console.
  // Its debug lines are a per-record firehose, so they are on only when ours is
  // at debug; warnings and errors follow our level.
  bridge.setKeyhiveLogLevel(
    log.enabled('debug') ? 'debug' : log.enabled('warn') ? 'warn' : log.enabled('error') ? 'error' : 'silent');

  // Keyhive doc-id bytes are the document's binary id, so the two convert both ways.
  const amDocIdFromBytes = (bytes: Uint8Array): string => binaryToDocumentId(bytes);
  const docIdBytes = (docId: string): Uint8Array => {
    const bytes = documentIdToBinary(docId);
    if (!bytes) throw new Error(`not a document id: ${docId}`);
    return bytes;
  };
  const khDocIdFromAm = (docId: string) => new KH.DocumentId(docIdBytes(docId));

  // ── The device ─────────────────────────────────────────────────────────────
  const seed = await loadOrCreateDeviceSeed(opts.storage);
  const devicePrivateKey = importDeviceKey(seed);
  let closed = false;

  // ── The secure channel and the links, before the backend exists ────────────
  // The channel signs its handshakes with the device key. What the relay/WebRTC
  // adapter carries from here on is sealed for the one device it is addressed
  // to, and a peer is announced above it only once it has proved its key.
  const secure = makeSecureChannelAdapter(opts.networkAdapter, {
    relayPeerId: RELAY_PEER_ID,
    privateKey: devicePrivateKey,
    timings: opts.channelTimings,
  });
  if (opts.onPeerHeard) {
    const onPeerHeard = opts.onPeerHeard;
    // Whatever the message is for — a link, signaling — it opened under that
    // peer's session, so the peer was there to send it.
    secure.on('message', (message: any) => {
      if (typeof message?.senderId === 'string') onPeerHeard(message.senderId);
    });
  }

  const channelPeers = new Set<string>();
  const joinedListeners = new Set<(peerId: string) => void>();
  const leftListeners = new Set<(peerId: string) => void>();
  secure.on('peer-candidate', (p: { peerId: string }) => {
    if (p.peerId === RELAY_PEER_ID) return;
    channelPeers.add(p.peerId);
    for (const listener of [...joinedListeners]) listener(p.peerId);
  });
  secure.on('peer-disconnected', (p: { peerId: string }) => {
    if (!channelPeers.delete(p.peerId)) return;
    for (const listener of [...leftListeners]) listener(p.peerId);
  });
  const peers: ChannelPeers = {
    list: () => [...channelPeers],
    onJoined: (listener) => { joinedListeners.add(listener); return () => { joinedListeners.delete(listener); }; },
    onLeft: (listener) => { leftListeners.add(listener); return () => { leftListeners.delete(listener); }; },
  };

  // The device's verifying key is only known once keyhive has derived it from
  // the seed, so the peerId — and the links, which are named by it — wait for
  // the backend. Nothing arrives before then: the channel is not connected yet.
  const mayLinkDevice = opts.mayLinkDevice ?? (async () => true);

  // ── Who a document moves to, and whose changes are taken ───────────────────
  // Both are keyhive's to answer: a device is in a document directly or through
  // its user's group (`accessForDoc` follows group membership), at a level.
  // Subduction asks in two ways.
  //
  // `syncPolicy`, per document and peer, is whether anything of the document
  // may move between the two; subduction keeps watching the answer. A device
  // that is not in the document is offered nothing and served nothing — it is
  // not told the document exists.
  //
  // `policy` is asked about each record a peer hands over: `authorizePut` is
  // what keeps a read-only member's changes out. Without it they would be
  // stored, applied and passed on like anyone's — the Repo does not look at who
  // wrote a change. (The backend as published does not hand subduction a
  // `policy`; scripts/patch-deps.mjs adds the one line that does.)
  let local: any = null;
  // One sync round asks the same question many times over (once per record for
  // a put), and each ask is a hop through the keyhive queue. Answers are kept
  // until keyhive's state changes.
  let levels = new Map<string, Promise<number>>();
  /** The device's level on the document as this keyhive knows it, or NO_ACCESS. */
  const levelOf = (documentIdHex: string, peerIdHex: string): Promise<number> => {
    const key = `${documentIdHex}:${peerIdHex}`;
    let level = levels.get(key);
    if (!level) {
      level = (async () => {
        const owned: Array<{ free(): void }> = [];
        try {
          const identifier = new KH.Identifier(hexToBytes(peerIdHex));
          owned.push(identifier);
          const documentId = new KH.DocumentId(hexToBytes(documentIdHex));
          owned.push(documentId);
          const access = await local.accessForDoc(identifier, documentId);
          if (!access) return NO_ACCESS;
          owned.push(access);
          return access.level as number;
        } catch {
          return NO_ACCESS; // a key keyhive cannot parse, or a peer it has never heard of
        } finally {
          for (const value of owned) { try { value.free(); } catch { /* already freed */ } }
        }
      })();
      levels.set(key, level);
    }
    return level;
  };
  const ruleFor = async (documentIdHex: string, peerIdHex: string): Promise<SyncRule> =>
    (await levelOf(documentIdHex, peerIdHex)) >= RELAY_LEVEL ? MEMBER : NOT_A_MEMBER;

  const rules = new Map<string, { doc: string; peer: string; signal: ReturnType<typeof settableRule> }>();
  const syncPolicy = async (documentIdHex: string, peerIdHex: string) => {
    const key = `${documentIdHex}:${peerIdHex}`;
    const known = rules.get(key);
    if (known) return known.signal;
    const rule = await ruleFor(documentIdHex, peerIdHex);
    // Asked twice at once: both must watch the same signal.
    const raced = rules.get(key);
    if (raced) return raced.signal;
    const entry = { doc: documentIdHex, peer: peerIdHex, signal: settableRule(rule) };
    rules.set(key, entry);
    return entry.signal;
  };
  // Keyhive's state changed: every answer given so far may be different now.
  // One pass at a time; a change during a pass runs another after it.
  let refreshing = false;
  let refreshAgain = false;
  const refreshRules = async (): Promise<void> => {
    levels = new Map();
    if (refreshing) { refreshAgain = true; return; }
    refreshing = true;
    try {
      do {
        refreshAgain = false;
        for (const entry of [...rules.values()]) {
          if (closed) return;
          entry.signal.set(await ruleFor(entry.doc, entry.peer));
        }
      } while (refreshAgain);
    } finally {
      refreshing = false;
    }
  };

  const policy = {
    // Which devices get a link at all is decided before subduction sees one (`mayLinkDevice`).
    authorizeConnect: async (): Promise<void> => {},
    authorizeFetch: async (peer: unknown, document: unknown): Promise<void> => {
      if ((await levelOf(idHex(document), idHex(peer))) < RELAY_LEVEL) throw new Error('no access to this document');
    },
    // The author, or the peer handing the record over. A current editor could
    // write the same content itself, so taking a record from one is no weaker
    // than trusting that editor — and it is what lets the earlier work of a
    // device that has since been removed reach a device linked afterwards.
    authorizePut: async (requestor: unknown, author: unknown, document: unknown): Promise<void> => {
      const doc = idHex(document);
      if ((await levelOf(doc, idHex(author))) >= EDIT_LEVEL) return;
      if ((await levelOf(doc, idHex(requestor))) >= EDIT_LEVEL) return;
      throw new Error('neither the author nor the sender may edit this document');
    },
    filterAuthorizedFetch: async <T,>(peer: unknown, documents: T[]): Promise<T[]> => {
      const peerHex = idHex(peer);
      const kept: T[] = [];
      for (const document of documents) if ((await levelOf(idHex(document), peerHex)) >= RELAY_LEVEL) kept.push(document);
      return kept;
    },
  };

  // ── The backend, and the Repo on it ────────────────────────────────────────
  // The links are a network adapter of the backend, but need the peerId, which
  // needs the backend. So the backend starts without one and is given it next.
  const backend = await bridge.KeyhiveBackend.load({
    storage: opts.storage,
    signingKey: seed,
    syncPolicy,
    policy,
    syncIntervalMs: opts.syncRequestInterval ?? 2000,
    ...(opts.syncTimeoutMs !== undefined ? { syncTimeoutMilliseconds: opts.syncTimeoutMs } : {}),
  });
  local = backend.keyhive();
  const rawKeyhive = local.keyhive();
  const deviceKey: Uint8Array = local.id.toBytes();
  const peerId: string = bridge.peerIdFromVerifyingKey(deviceKey, `${opts.peerIdSuffix}-${bootLabel()}`);
  // The channel reads the adapter's peerId for every hello; set before `connect`.
  // The Repo sees the backend through one adjustment: a document's incoming
  // records reach it a burst at a time (record-batching.ts says why).
  const repo = new Repo({ backend: batchIncomingRecords(backend, opts.recordBatchTimings), id: peerId });

  const links = startSubductionLinks({
    channel: secure,
    relayPeerId: RELAY_PEER_ID,
    localPeerId: peerId,
    mayLink: mayLinkDevice,
    // Which documents a device hears this one has open: the ones it is in.
    mayName: async (device, document) => (await levelOf(bytesToHex(document), bytesToHex(device))) >= RELAY_LEVEL,
    onLinkDown: (peer) => {
      // Its answers are not needed while it is away, and it may never return.
      const suffix = `:${peer.subductionPeerId}`;
      for (const key of [...rules.keys()]) if (key.endsWith(suffix)) rules.delete(key);
    },
    timings: opts.linkTimings,
  });
  backend.addNetworkAdapter(links.adapter);

  // ── Documents are created co-rooted ────────────────────────────────────────
  // The backend generates a document with this device as its only root. A root
  // can only be named at that moment (see KeyhiveOps.newDocumentCoparents), so
  // the call is given the user-group here. It runs inside the bridge's keyhive
  // queue, where nothing may wait on keyhive: the ids are read beforehand.
  let coparents: Uint8Array[] = [];
  const generateDocument = rawKeyhive.generateDocument.bind(rawKeyhive);
  rawKeyhive.generateDocument = (given: any[], first: any, rest: any[]) =>
    generateDocument(given.length ? given : coparents.map((bytes) => new KH.Identifier(bytes)), first, rest);

  // ── Who this device is related to ──────────────────────────────────────────
  // Several keyhive calls, so the answer is kept until keyhive's state or the
  // friend roster changes. `khOpsLate` is KeyhiveOps, built further down.
  let khOpsLate: KeyhiveOps | null = null;
  let related: Promise<Map<string, RelatedDevice>> | null = null;
  let onRelationsChanged = () => {};
  const relations = {
    get: (): Promise<Map<string, RelatedDevice>> => {
      if (!khOpsLate) return Promise.resolve(new Map());
      const ops = khOpsLate;
      related ??= (async () => ops.relatedDevices(await (opts.friendGroupIds?.() ?? [])))()
        .catch((err): Map<string, RelatedDevice> => {
          log.warn('reading the related devices failed:', err);
          related = null; // ask again next time rather than remembering "nobody"
          return new Map();
        });
      return related;
    },
    invalidate: (): void => { related = null; onRelationsChanged(); },
  };

  // Every answer about access given so far may be different now: the ones
  // subduction is watching, and the ones the links gave.
  const accessChanged = () => {
    void refreshRules().catch((err) => log.warn('re-reading document access failed:', err));
    links.reevaluate();
  };

  // Keyhive learned something (a membership change, a key), from this device
  // or a peer. Who a document moves to may be different, a refused link may now
  // be wanted, and so may a direct connection. The backend itself retries the
  // records that were waiting for a key.
  let changedTimer: any = null;
  const keyhiveChanged = () => {
    if (closed) return;
    relations.invalidate();
    accessChanged();
    if (!opts.onKeyhiveChanged || changedTimer) return;
    changedTimer = setTimeout(() => {
      changedTimer = null;
      try { opts.onKeyhiveChanged!(); } catch (err) { log.warn('onKeyhiveChanged failed:', err); }
    }, opts.keyhiveChangedDebounceMs ?? 2000);
    if (typeof changedTimer?.unref === 'function') changedTimer.unref();
  };
  const stopListening: () => void = local.onChange(keyhiveChanged);

  // Serialize ALL keyhive access through the bridge's queue: keyhive WASM is not
  // reentrant, and the backend runs on that queue at any moment a peer syncs.
  const khForOps = serializeKeyhive(local, opts.onKeyhiveCall);
  const khOps = new KeyhiveOps(khForOps, KH, {
    // The bridge stores every keyhive event as it happens; this is the barrier
    // for a caller that wants it on disk before going on.
    persist: () => local.queue.run(() => local.persist()),
    syncKeyhive: () => backend.syncKeyhive(),
    // After a local membership change: nothing waits for the debounce.
    forceResyncAllPeers: () => {
      relations.invalidate();
      accessChanged();
    },
    getUserGroupId: opts.getUserGroupId,
    setUserGroupId: opts.setUserGroupId,
  });
  khOpsLate = khOps;

  // One document at a time: the co-root is handed over through `coparents`.
  let creating: Promise<unknown> = Promise.resolve();
  const coRooted = (make: () => Promise<any>): Promise<any> => {
    const created = creating.then(async () => {
      coparents = await khOps.newDocumentCoparents();
      const handle = await make();
      await khOps.adoptDocument(docIdBytes(handle.documentId));
      return handle;
    });
    creating = created.catch(() => {});
    return created;
  };
  const createDocument = (initialValue?: unknown): Promise<any> =>
    coRooted(() => (initialValue === undefined ? repo.create() : repo.create(initialValue)));
  const importDocument = (binary: Uint8Array): Promise<any> => coRooted(() => repo.import(binary));
  // Loading a signed binary needs an author to load it as; the signatures in
  // it are checked whoever that is. This device's key is the one at hand.
  const readSaved = (binary: Uint8Array): any => {
    try {
      return Automerge.load(binary);
    } catch (unsigned) {
      try {
        return Automerge.load(binary, { attested: true, author: bytesToHex(deviceKey) });
      } catch (signed) {
        throw new Error(`not a saved document (${errMsg(signed)}; read as an unsigned one: ${errMsg(unsigned)})`);
      }
    }
  };

  const openDocument = (docId: string, signal?: AbortSignal): Promise<any> => new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    // `repo.query` opens the document and keeps it open: a record that arrives
    // later moves it from `unavailable` to `ready` without being asked again.
    const query = repo.query(docId);
    let stop: (() => void) | null = null;
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      stop?.();
      settle();
    };
    const onAbort = () => finish(() => reject(signal!.reason));
    signal?.addEventListener('abort', onAbort, { once: true });
    stop = query.subscribe((state: { status: string; handle?: unknown; error?: unknown }) => {
      if (state.status === 'ready') finish(() => resolve(state.handle));
      else if (state.status === 'failed') finish(() => reject(state.error));
      else if (state.status === 'deleted' || state.status === 'unloaded') {
        finish(() => reject(new Error(`Document ${docId} was ${state.status}`)));
      }
    });
    // `subscribe` reports the current state before it returns.
    if (settled) stop?.();
  });

  // ── Direct (WebRTC) connections: only with a proven, related device ────────
  //
  // The adapter under the channel can move a peer's traffic onto a direct data
  // channel, and negotiating one hands the other side this device's LAN and
  // public addresses. So it does nothing until told (webrtc-relay-adapter.ts),
  // and it is told here, where both halves of "who is this?" are known: the
  // channel has announced the peer (it proved the key in its peerId), and that
  // key is a device this one is related to. Something the relay introduces
  // under a key of its own gets a channel and nothing else.
  //
  // The negotiation itself — offer, answer, candidates — goes as sealed channel
  // messages, so the relay neither sees the addresses nor can swap the session
  // description for one of its own.
  const direct = opts.networkAdapter as Partial<WebRTCRelayAdapter>;
  let directReviewTimer: any = null;
  if (typeof direct?.allowDirect === 'function' && typeof direct.setSignalSender === 'function'
    && typeof direct.handleSignal === 'function') {
    const signalCbor = new Encoder({ tagUint8Array: false, useRecords: false });
    const considerDirect = async (candidate: string): Promise<void> => {
      if (closed || !channelPeers.has(candidate)) return;
      const isRelated = (await relations.get()).has(agentIdOfPeerId(candidate));
      // Re-checked: the peer may have left while keyhive was being asked.
      if (isRelated && !closed && channelPeers.has(candidate)) direct.allowDirect!(candidate);
    };
    peers.onJoined((candidate) => { void considerDirect(candidate); });
    direct.setSignalSender!((target, signal) => {
      if (closed || !channelPeers.has(target)) return;
      secure.send({ type: WRTC_SIGNAL, senderId: peerId, targetId: target, data: signalCbor.encode(signal) } as any);
    });
    secure.on('message', (message: any) => {
      if (message?.type !== WRTC_SIGNAL || !(message.data instanceof Uint8Array)) return;
      let signal: unknown;
      try { signal = decode(message.data); } catch { return; }
      // The channel proved the sender; the adapter still refuses a peer it was not told to connect to.
      if (isWebRTCSignal(signal)) direct.handleSignal!(message.senderId, signal);
    });
    // A peer that was not related when it was announced may be now (a friend
    // just added, a membership that has since synced).
    onRelationsChanged = () => {
      if (directReviewTimer || closed || channelPeers.size === 0) return;
      directReviewTimer = setTimeout(() => {
        directReviewTimer = null;
        for (const candidate of channelPeers) void considerDirect(candidate);
      }, 150);
      if (typeof directReviewTimer?.unref === 'function') directReviewTimer.unref();
    };
  }

  // ── Discovery (discovery-tokens.ts) ────────────────────────────────────────
  // The tokens this device presents to the relay: one pair of them per related
  // device, from a secret the two derive from each other's keys.
  const agreementKey = devicePrivateKey.then(agreementKeyOf);
  // Without it there are no pair secrets, and this device would meet nobody.
  agreementKey.catch((err) => log.error('the device key cannot be used for discovery:', err));
  const tokenBuilder = makeDiscoveryTokenBuilder(agreementKey);
  const discoveryTokens = async (alsoDeviceKeys: Iterable<string> = [], now?: number): Promise<string[]> =>
    tokenBuilder.tokens([...(await relations.get()).keys(), ...alsoDeviceKeys], now);

  // Everything is listening: join the relay.
  secure.connect(peerId, {});

  const close = async () => {
    if (closed) return;
    closed = true;
    if (changedTimer) { clearTimeout(changedTimer); changedTimer = null; }
    if (directReviewTimer) { clearTimeout(directReviewTimer); directReviewTimer = null; }
    try { stopListening(); } catch { /* best effort */ }
    try { await links.stop(); } catch (err) { log.warn('stopping the links failed:', err); }
    try { await secure.channel.stop(); } catch (err) { log.warn('stopping the secure channel failed:', err); }
    try { secure.disconnect(); } catch (err) { log.warn('disconnecting the relay adapter failed:', err); }
    // Flushes what was accepted, saves keyhive's archive and closes storage.
    try { await repo.shutdown(); } catch (err) { log.warn('shutting the repo down failed:', err); }
  };

  return {
    repo, khOps, peerId, bridge: KH, Automerge, Presence,
    decodeHeads: (heads: string[]) => repoModule.decodeHeads(heads),
    amDocIdFromBytes, khDocIdFromAm, createDocument, importDocument, readSaved, openDocument,
    syncKeyhive: () => { if (!closed) backend.syncKeyhive(); },
    flush: async (docIds?: string[]) => {
      await local.queue.run(() => local.persist());
      await repo.flush(docIds);
    },
    pendingCount: (docId: string) => backend.pendingCount(bytesToHex(docIdBytes(docId))),
    channel: secure.channel, peers, links, relations, discoveryTokens, close,
  };
}
