/**
 * Subduction links: one connection per peer device, inside the secure channel.
 *
 * Documents and keyhive state both sync through the backend's subduction node
 * (keyhive-repo.ts), which stores and exchanges commits already encrypted
 * under the document's keyhive key. Subduction needs a connection to each
 * peer; this module gives it one, as a `Transport` it writes frames to and
 * reads them from. The frames travel as `subduction-connection` messages on
 * the secure channel (secure-channel.ts), which is what makes a link safe to
 * build so simply: a peer the channel announces has already proved its device
 * key, and every frame arrives sealed, from that device, in the order it was
 * sent. Subduction itself signs only its handshake and each commit, and its
 * protocol — document ids, commit ids — is otherwise in the clear; inside the
 * channel none of it is visible to the relay.
 *
 * To the backend this is a network adapter (`adapter`): it is handed `dial`
 * and `accept` when the backend starts it, and every link goes through those,
 * so the backend closes them with the adapter.
 *
 * - **Who initiates.** The peer with the lower peerId opens the link and
 *   `dial`s; the other answers its opening frame with `accept`.
 * - **Whose link it is.** Each side names the key it expects — the device key
 *   in the peerId, which the channel verified — and subduction's handshake
 *   fails for any other. Document access (keyhive-repo.ts's sync policy) is
 *   then decided for that device.
 * - **One link per device.** A peerId names one boot of a device's engine, so a
 *   reloaded peer returns under a new peerId with the same key. The newest
 *   boot's link replaces the old one.
 * - **Honest about the end.** When a peer leaves, pending reads fail and
 *   subduction's disconnect listeners fire, so it lets go of the device.
 * - **Only what the device may be told.** Subduction asks before it syncs a
 *   document with a peer, but announces which documents this device has open
 *   — its presence subscriptions — to every peer. A link holds each of those
 *   back from a device that is not in the document (`mayName`), and sends it if
 *   the device is let in. See "what a peer is told" below.
 */
import type { Message, NetworkAdapterInterface } from './net-adapter';
import { deviceKeyOfPeerId } from './secure-channel';
import { readEphemeralFrame, encodeTopicsFrame } from './ephemeral-frames';
import { createLogger } from './logger';

const log = createLogger('links');

/** The message type subduction frames travel as, inside the secure channel. */
export const SUBDUCTION_LINK_MESSAGE = 'subduction-connection';

// ── The frame ────────────────────────────────────────────────────────────────
//
//   byte 0      version (1)
//   byte 1      flags: 1 = open (the initiator's first frame of a link)
//                      2 = reset (the sender has dropped this link)
//                      4 = (was: datagram; frames carrying it are ignored)
//   bytes 2-9   link id: 8 random bytes chosen by the initiator
//   bytes 10-   payload: one subduction frame
//
// Nothing here is signed or numbered: the secure channel authenticates the
// sender and delivers in order. The link id is what tells a frame of a link
// already given up on from the one that replaced it.

const FRAME_VERSION = 1;
const FLAG_OPEN = 1;
const FLAG_RESET = 2;
const FLAG_DATAGRAM = 4;
const LINK_ID_BYTES = 8;
const HEADER_BYTES = 2 + LINK_ID_BYTES;

export interface LinkFrame { flags: number; linkId: Uint8Array; payload: Uint8Array }

export function encodeLinkFrame(frame: LinkFrame): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES + frame.payload.byteLength);
  out[0] = FRAME_VERSION;
  out[1] = frame.flags;
  out.set(frame.linkId, 2);
  out.set(frame.payload, HEADER_BYTES);
  return out;
}

/** The frame in `data`, or null if it is not one this version understands. */
export function decodeLinkFrame(data: unknown): LinkFrame | null {
  if (!(data instanceof Uint8Array) || data.byteLength < HEADER_BYTES || data[0] !== FRAME_VERSION) return null;
  return { flags: data[1], linkId: data.slice(2, HEADER_BYTES), payload: data.slice(HEADER_BYTES) };
}

// ── The transport subduction is handed ──────────────────────────────────────

const LINK_CLOSED = 'the link is closed';

/**
 * Subduction's `Transport` over one link: message-preserving (each `sendBytes`
 * arrives as one `recvBytes`), ordered, and — unlike automerge-repo's adapter
 * transport — honest about the end: once the link is gone every pending and
 * later read rejects, and subduction's disconnect callback fires.
 */
export class LinkTransport {
  private queue: Uint8Array[] = [];
  private waiters: Array<{ resolve: (bytes: Uint8Array) => void; reject: (err: Error) => void }> = [];
  private closed = false;
  /** Whoever wants to hear the wire is gone: subduction, and the backend's adapter registration. */
  private disconnectCallbacks: Array<() => void> = [];

  constructor(
    /** Resolves once the frame has been handed on, or dropped. */
    private readonly send: (bytes: Uint8Array) => void | Promise<void>,
    /** Subduction let go of the link itself (a failed handshake, a protocol error). */
    private readonly onReleased: () => void,
  ) {}

  /** A frame arrived for subduction to read. */
  deliver(bytes: Uint8Array): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(bytes); else this.queue.push(bytes);
  }

  /** The link is gone: fail every read and tell subduction. */
  close(): void { this.shut(true); }

  // Subduction's Transport interface ↓

  async sendBytes(bytes: Uint8Array): Promise<void> {
    if (this.closed) throw new Error(LINK_CLOSED);
    await this.send(bytes);
  }

  recvBytes(): Promise<Uint8Array> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.closed) return Promise.reject(new Error(LINK_CLOSED));
    return new Promise((resolve, reject) => { this.waiters.push({ resolve, reject }); });
  }

  async disconnect(): Promise<void> {
    if (this.closed) return;
    this.shut(false); // subduction asked: it does not need telling
    this.onReleased();
  }

  onDisconnect(callback: () => void): void {
    // One added after the loss is called right away (subduction's contract).
    if (this.closed) { try { callback(); } catch { /* theirs to handle */ } return; }
    this.disconnectCallbacks.push(callback);
  }

  private shut(tellSubduction: boolean): void {
    if (this.closed) return;
    this.closed = true;
    const waiters = this.waiters;
    this.waiters = [];
    this.queue = [];
    for (const waiter of waiters) waiter.reject(new Error(LINK_CLOSED));
    const callbacks = this.disconnectCallbacks;
    this.disconnectCallbacks = [];
    if (tellSubduction) {
      for (const callback of callbacks) {
        try { callback(); } catch (err) { log.warn('subduction disconnect callback threw:', err); }
      }
    }
  }
}

// ── The links ────────────────────────────────────────────────────────────────

/** A link that is up: the peer, its device key, and subduction's handle on it. */
export interface LinkedPeer {
  peerId: string;
  /** The device's 32-byte Ed25519 key — its keyhive identity. */
  deviceKey: Uint8Array;
  /** Subduction's peer id for the device: its key, as lowercase hex. */
  subductionPeerId: string;
}

/** A dial's state, as subduction reports it. */
interface DialStatus { state: 'connecting' | 'connected' | 'backoff' | 'closed'; peerId?: string; lastFailure?: string }
interface DialHandle {
  readonly status: DialStatus;
  subscribe(listener: (status: DialStatus) => void): () => void;
  close(): Promise<void>;
}
/** What the backend hands a network adapter when it starts it (`NetworkAdapterHost`). */
export interface SubductionHost {
  dial(
    dialer: { connect(signal: AbortSignal): Promise<LinkTransport> },
    options: { audience: { expectedPeerId: string }; attemptTimeoutMilliseconds?: number },
  ): DialHandle;
  /** Resolves to the peer's id once it has authenticated as `expectedPeerId`. */
  accept(transport: LinkTransport, audience: { expectedPeerId: string }): Promise<string>;
}
/** The backend's `NetworkAdapter`. */
export interface SubductionNetworkAdapter {
  start(host: SubductionHost): void;
  stop(): Promise<void>;
}

export interface SubductionLinksOptions {
  /** The secure channel: peers it announces are proven, and what it delivers is theirs and in order. */
  channel: NetworkAdapterInterface;
  /** The relay's own peerId — a router, never a peer. */
  relayPeerId: string;
  /** This boot's peerId. */
  localPeerId: string;
  /** Whether a link with this device is wanted. Asked again by `reevaluate()`. */
  mayLink: (deviceKey: Uint8Array) => Promise<boolean>;
  /**
   * Whether this device may be told the document exists — that it is in it.
   * Asked for every document a presence frame names; a subscription it refuses
   * is asked about again by `reevaluate()`. Default: every device may.
   */
  mayName?: (deviceKey: Uint8Array, documentId: Uint8Array) => Promise<boolean>;
  /** A link came up. */
  onLinkUp?: (peer: LinkedPeer) => void;
  /** A link that was up went down. */
  onLinkDown?: (peer: LinkedPeer) => void;
  /** Waits, in ms. Defaults suit production; tests shorten them. */
  timings?: Partial<LinkTimings>;
}

export interface LinkTimings {
  /** How long a handshake may take before the link is dropped and retried. */
  handshakeMs: number;
  /** First retry delay; doubles each attempt. */
  retryBaseMs: number;
  retryMaxMs: number;
}

const DEFAULT_TIMINGS: LinkTimings = { handshakeMs: 15_000, retryBaseMs: 500, retryMaxMs: 15_000 };
/** Attempts after which a peer that never answers is worth a warning. */
const WARN_AFTER_ATTEMPTS = 5;

interface Candidate {
  peerId: string;
  deviceKey: Uint8Array;
  deviceKeyHex: string;
  attempts: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  /** `mayLink` said no; ask again on `reevaluate()`. */
  refused: boolean;
  /** Link frames sent to this peer since it was announced. */
  framesOut: number;
}

interface Link {
  candidate: Candidate;
  id: Uint8Array;
  role: 'initiator' | 'acceptor';
  transport: LinkTransport;
  state: 'handshaking' | 'up' | 'closed';
  /** Whether the opening frame has gone out (the initiator's first carries the open flag). */
  opened: boolean;
  /** Subduction's peer id for the device, once the handshake has finished. */
  subductionPeerId: string;
  /** The initiator's dial, to close with the link. */
  dial: DialHandle | null;
  /** Frames are handed on one at a time, in the order subduction wrote them. */
  sending: Promise<void>;
  /** Subscriptions held back from this device, by topic (hex): documents it is not in. */
  held: Map<string, Uint8Array>;
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const short = (peerId: string) => `${peerId.slice(0, 8)}…${peerId.slice(-8)}`;

export interface SubductionLinks {
  /** What the backend is given as a network adapter; links exist while it is started. */
  adapter: SubductionNetworkAdapter;
  /** The links that are up. */
  linked(): LinkedPeer[];
  /** Total bytes of link frames sent so far, to all peers — what sync has cost. */
  bytesSent(): number;
  /**
   * One line per known peer, for a debug surface: `up`, `handshaking`,
   * `waiting` or `refused`, and how many link frames it has been sent.
   */
  describe(): Array<{ peerId: string; state: 'up' | 'handshaking' | 'waiting' | 'refused'; framesOut: number }>;
  /**
   * Hear every subduction frame as it is handed to the channel for a peer —
   * what the peer is sent, before it is sealed. A debug surface, and how a test
   * shows what a device was *not* sent. Returns a function that stops listening.
   */
  watchSent(listener: (peerId: string, payload: Uint8Array) => void): () => void;
  /**
   * Keyhive's state changed: ask `mayLink` again for every peer it refused, and
   * `mayName` again for every subscription held back.
   */
  reevaluate(): void;
  /** Drop everything and stop listening. */
  stop(): Promise<void>;
}

export function startSubductionLinks(opts: SubductionLinksOptions): SubductionLinks {
  const timings = { ...DEFAULT_TIMINGS, ...opts.timings };
  const candidates = new Map<string, Candidate>();
  const links = new Map<string, Link>();            // by peerId
  const linkByDevice = new Map<string, Link>();     // by device key (hex)
  let stopped = false;
  let sentBytes = 0;
  const sentListeners = new Set<(peerId: string, payload: Uint8Array) => void>();
  const me = opts.localPeerId;
  let host: SubductionHost | null = null;
  let resolveStarted!: () => void;
  // Nothing is acted on until the backend has started the adapter.
  const ready = new Promise<void>((resolve) => { resolveStarted = resolve; });

  // Everything that arrives — introductions, departures, frames — is handled
  // one at a time, in arrival order: several steps wait on keyhive or on
  // subduction, and a later event must not act before an earlier one has.
  let inbound: Promise<void> = Promise.resolve();
  const enqueue = (work: () => Promise<void> | void): void => {
    inbound = inbound.then(async () => {
      if (stopped) return;
      await ready;
      if (stopped) return;
      await work();
    }).catch((err) => log.warn('link event failed:', err));
  };

  const initiates = (peerId: string) => me < peerId;
  const peerOf = (link: Link): LinkedPeer => ({
    peerId: link.candidate.peerId, deviceKey: link.candidate.deviceKey, subductionPeerId: link.subductionPeerId,
  });

  // ── sending ──

  function sendFrame(link: Link, flags: number, payload: Uint8Array): void {
    const data = encodeLinkFrame({ flags, linkId: link.id, payload });
    sentBytes += data.byteLength;
    link.candidate.framesOut++;
    for (const listener of sentListeners) {
      try { listener(link.candidate.peerId, payload); } catch (err) { log.warn('a sent-frame listener threw:', err); }
    }
    try {
      opts.channel.send({
        type: SUBDUCTION_LINK_MESSAGE, senderId: me, targetId: link.candidate.peerId, data,
      } as unknown as Message);
    } catch (err) {
      log.warn(`sending to ${short(link.candidate.peerId)} failed:`, err);
    }
  }

  function sendPayload(link: Link, payload: Uint8Array): void {
    if (link.state === 'closed') return;
    const open = link.role === 'initiator' && !link.opened ? FLAG_OPEN : 0;
    link.opened = true;
    sendFrame(link, open, payload);
  }

  /** Run `work` after everything already queued for the link's wire. */
  function inOrder(link: Link, work: () => Promise<void>): Promise<void> {
    link.sending = link.sending.then(work).catch((err) => {
      log.warn(`sending to ${short(link.candidate.peerId)} failed:`, err);
    });
    return link.sending;
  }

  // ── what a peer is told ──
  //
  // Subduction's presence frames name documents (ephemeral-frames.ts). Whether
  // a document syncs with a peer is the sync policy's to say, and subduction
  // asks it; who hears that this device has a document open, it does not ask
  // about — a subscription goes to every connected peer. So each presence frame
  // is read here, and a device is sent only what names documents it is in:
  //
  // - a subscription to a document it is not in is held back, and sent when
  //   `reevaluate()` finds the device has been let in;
  // - taking back a subscription it was never sent is dropped;
  // - a message published on a document it is not in is dropped (subduction
  //   sends one only to a device that subscribed, which this device's own
  //   peers do not do for a document they are not in);
  // - a presence frame that cannot be read is dropped, not passed on unread.

  let warnedUnreadable = false;

  /** The frame to send in place of `bytes`, or null for none. */
  async function scoped(link: Link, bytes: Uint8Array): Promise<Uint8Array | null> {
    const mayName = opts.mayName;
    const frame = mayName ? readEphemeralFrame(bytes) : null;
    if (!mayName || !frame || frame.kind === 'rejected') return bytes;
    const { deviceKey } = link.candidate;
    if (frame.kind === 'unreadable') {
      if (!warnedUnreadable) log.warn('a presence frame in a layout this build does not know was not sent; presence will not work');
      warnedUnreadable = true;
      return null;
    }
    if (frame.kind === 'message') return (await mayName(deviceKey, frame.topic)) ? bytes : null;

    const told: Uint8Array[] = [];
    for (const topic of frame.topics) {
      const key = hex(topic);
      if (frame.kind === 'unsubscribe') {
        if (!link.held.delete(key)) told.push(topic);
      } else if (await mayName(deviceKey, topic)) {
        link.held.delete(key);
        told.push(topic);
      } else {
        link.held.set(key, topic);
      }
    }
    if (told.length === frame.topics.length) return bytes;
    return told.length ? encodeTopicsFrame(frame.kind, told) : null;
  }

  /** Send the subscriptions held back from a device that may now be told of them. */
  function offerHeld(link: Link): void {
    const mayName = opts.mayName;
    if (!mayName || link.held.size === 0) return;
    void inOrder(link, async () => {
      const told: Uint8Array[] = [];
      for (const [key, topic] of [...link.held]) {
        if (!(await mayName(link.candidate.deviceKey, topic))) continue;
        // Unless it was taken back while keyhive was being asked.
        if (link.held.delete(key)) told.push(topic);
      }
      if (told.length) sendPayload(link, encodeTopicsFrame('subscribe', told));
    });
  }

  // ── link lifecycle ──

  function newLink(candidate: Candidate, id: Uint8Array, role: Link['role']): Link {
    const link: Link = {
      candidate, id, role,
      transport: null as unknown as LinkTransport,
      state: 'handshaking', opened: false, subductionPeerId: '', dial: null,
      sending: Promise.resolve(), held: new Map(),
    };
    link.transport = new LinkTransport(
      (bytes) => inOrder(link, async () => {
        const allowed = await scoped(link, bytes);
        if (allowed) sendPayload(link, allowed);
      }),
      () => enqueue(() => drop(link, 'subduction closed the link', { tellPeer: true, retry: true })),
    );
    links.set(candidate.peerId, link);
    linkByDevice.set(candidate.deviceKeyHex, link);
    return link;
  }

  /**
   * Take a link down. Resolves once subduction has let go of the device, so a
   * replacement link for the same device can be opened straight after.
   */
  async function drop(link: Link, reason: string, how: { tellPeer: boolean; retry: boolean }): Promise<void> {
    if (link.state === 'closed') return;
    const wasUp = link.state === 'up';
    link.state = 'closed';
    const { candidate } = link;
    if (links.get(candidate.peerId) === link) links.delete(candidate.peerId);
    const current = linkByDevice.get(candidate.deviceKeyHex) === link;
    if (current) linkByDevice.delete(candidate.deviceKeyHex);

    if (how.tellPeer) sendFrame(link, FLAG_RESET, new Uint8Array());
    link.transport.close();
    log.info(`link with ${short(candidate.peerId)} down: ${reason}`);

    // Closing the transport told subduction the wire is gone. A dial is closed
    // as well, so the backend stops counting it among its connections.
    if (link.dial) {
      try { await link.dial.close(); } catch (err) { log.debug('closing the dial:', err); }
    }
    if (wasUp) opts.onLinkDown?.(peerOf(link));
    if (how.retry && link.role === 'initiator') scheduleRetry(candidate);
  }

  function scheduleRetry(candidate: Candidate): void {
    if (stopped || candidates.get(candidate.peerId) !== candidate || candidate.retryTimer) return;
    candidate.attempts++;
    if (candidate.attempts === WARN_AFTER_ATTEMPTS) {
      log.warn(`no document link with ${short(candidate.peerId)} after ${candidate.attempts} attempts`);
    }
    const backoff = Math.min(timings.retryMaxMs, timings.retryBaseMs * 2 ** (candidate.attempts - 1));
    candidate.retryTimer = setTimeout(() => {
      candidate.retryTimer = null;
      enqueue(() => open(candidate));
    }, backoff * (0.75 + Math.random() * 0.5));
    (candidate.retryTimer as any)?.unref?.();
  }

  /**
   * Dial over a link's transport, once: resolves with the peer's id when
   * subduction has authenticated it. No retry is asked of subduction — a link
   * that fails is dropped and opened again here, on a new transport.
   */
  function dial(link: Link): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (!host) { reject(new Error('the links are not started')); return; }
      let handle: DialHandle;
      try {
        handle = host.dial(
          { connect: async () => link.transport },
          { audience: { expectedPeerId: link.candidate.deviceKeyHex }, attemptTimeoutMilliseconds: timings.handshakeMs },
        );
      } catch (err) { reject(err); return; }
      link.dial = handle;
      const onStatus = (status: DialStatus) => {
        if (status.state === 'connected') resolve(status.peerId ?? link.candidate.deviceKeyHex);
        else if (status.state === 'closed') {
          reject(new Error(status.lastFailure ?? 'the dial closed'));
          // After the link was up: subduction lost or gave up the wire.
          if (link.state === 'up') enqueue(() => drop(link, 'subduction closed the link', { tellPeer: true, retry: true }));
        }
      };
      handle.subscribe(onStatus);
      onStatus(handle.status);
    });
  }

  /** Run a handshake to its end: the link is up, or it is dropped. */
  async function handshake(link: Link, run: () => Promise<string>): Promise<void> {
    const { candidate } = link;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const remote = await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('the handshake timed out')), timings.handshakeMs);
          (timer as any)?.unref?.();
        }),
      ]);
      if (link.state !== 'handshaking') return;
      // The channel proved the key in the peerId; subduction must have met that
      // same key, or the document policy would be judging somebody else.
      if (String(remote).toLowerCase() !== candidate.deviceKeyHex) {
        log.warn(`${short(candidate.peerId)} completed the handshake as a different key; dropping the link`);
        link.subductionPeerId = remote;
        await drop(link, 'handshake key does not match the peerId', { tellPeer: true, retry: true });
        return;
      }
      link.subductionPeerId = remote;
      link.state = 'up';
      candidate.attempts = 0;
      log.info(`link with ${short(candidate.peerId)} up (${link.role})`);
      opts.onLinkUp?.(peerOf(link));
    } catch (err) {
      await drop(link, `handshake failed: ${String((err as any)?.message ?? err)}`, { tellPeer: true, retry: true });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Open a link to a peer this side initiates to, if one is wanted. */
  async function open(candidate: Candidate): Promise<void> {
    if (stopped || candidates.get(candidate.peerId) !== candidate || links.has(candidate.peerId)) return;
    if (!initiates(candidate.peerId)) return;
    if (!(await opts.mayLink(candidate.deviceKey))) { candidate.refused = true; return; }
    candidate.refused = false;
    // The newest boot of a device wins: subduction can hold one connection per key.
    const prior = linkByDevice.get(candidate.deviceKeyHex);
    if (prior) await drop(prior, 'the device came back under a new peerId', { tellPeer: true, retry: false });
    const link = newLink(candidate, crypto.getRandomValues(new Uint8Array(LINK_ID_BYTES)), 'initiator');
    void handshake(link, () => dial(link));
  }

  // ── receiving ──

  async function onFrame(message: Message): Promise<void> {
    // Only peers the channel announced: a frame from anyone else cannot start a link.
    const candidate = candidates.get((message as any).senderId);
    if (!candidate) return;
    const frame = decodeLinkFrame((message as any).data);
    if (!frame) return;

    let link = links.get(candidate.peerId);
    if (!link || !sameBytes(link.id, frame.linkId)) {
      // A frame for a link this side does not have. Only the initiator's
      // opening frame starts one; anything else belongs to a link given up on.
      if (!(frame.flags & FLAG_OPEN) || initiates(candidate.peerId)) return;
      if (!(await opts.mayLink(candidate.deviceKey))) { candidate.refused = true; return; }
      candidate.refused = false;
      if (link) await drop(link, 'the peer opened a new link', { tellPeer: false, retry: false });
      const prior = linkByDevice.get(candidate.deviceKeyHex);
      if (prior) await drop(prior, 'the device came back under a new peerId', { tellPeer: true, retry: false });
      const accepted = newLink(candidate, frame.linkId, 'acceptor');
      link = accepted;
      void handshake(accepted, () => host!.accept(accepted.transport, { expectedPeerId: candidate.deviceKeyHex }));
    }
    if (frame.flags & FLAG_RESET) {
      await drop(link, 'the peer dropped the link', { tellPeer: false, retry: true });
      return;
    }
    if (frame.flags & FLAG_DATAGRAM) return; // an older build's presence; not subduction's to read
    link.transport.deliver(frame.payload);
  }

  async function onCandidate(peerId: string): Promise<void> {
    if (peerId === opts.relayPeerId || peerId === me) return;
    let deviceKey: Uint8Array;
    try { deviceKey = deviceKeyOfPeerId(peerId); } catch { return; }

    // Announced again: whatever link there was belongs to a session that ended.
    const stale = links.get(peerId);
    if (stale) await drop(stale, 'the peer was announced again', { tellPeer: false, retry: false });
    const previous = candidates.get(peerId);
    if (previous?.retryTimer) clearTimeout(previous.retryTimer);

    const candidate: Candidate = {
      peerId, deviceKey, deviceKeyHex: hex(deviceKey), attempts: 0, retryTimer: null, refused: false, framesOut: 0,
    };
    candidates.set(peerId, candidate);
    await open(candidate);
  }

  async function onGone(peerId: string): Promise<void> {
    const candidate = candidates.get(peerId);
    if (!candidate) return;
    if (candidate.retryTimer) clearTimeout(candidate.retryTimer);
    candidates.delete(peerId);
    const link = links.get(peerId);
    if (link) await drop(link, 'the peer left', { tellPeer: false, retry: false });
  }

  // ── wiring ──

  const onMessage = (message: Message) => {
    if ((message as any)?.type === SUBDUCTION_LINK_MESSAGE) enqueue(() => onFrame(message));
  };
  const onPeerCandidate = (p: { peerId: string }) => enqueue(() => onCandidate(p.peerId));
  const onPeerDisconnected = (p: { peerId: string }) => enqueue(() => onGone(p.peerId));
  opts.channel.on('message', onMessage as any);
  opts.channel.on('peer-candidate', onPeerCandidate as any);
  opts.channel.on('peer-disconnected', onPeerDisconnected as any);

  const stop = async () => {
    if (stopped) return;
    opts.channel.off('message', onMessage as any);
    opts.channel.off('peer-candidate', onPeerCandidate as any);
    opts.channel.off('peer-disconnected', onPeerDisconnected as any);
    resolveStarted(); // a backend that never started the adapter must not leave this waiting
    await inbound;
    stopped = true;
    for (const candidate of candidates.values()) if (candidate.retryTimer) clearTimeout(candidate.retryTimer);
    candidates.clear();
    for (const link of [...links.values()]) await drop(link, 'stopping', { tellPeer: false, retry: false });
  };

  return {
    adapter: {
      start: (given) => { host = given; resolveStarted(); },
      // The backend closes the dials and wires it was handed itself; this lets go of the rest.
      stop,
    },

    linked: () => [...links.values()].filter((link) => link.state === 'up').map(peerOf),

    bytesSent: () => sentBytes,

    describe: () => [...candidates.values()].map((candidate) => {
      const link = links.get(candidate.peerId);
      const state = link?.state === 'up' ? 'up' as const
        : link ? 'handshaking' as const
        : candidate.refused ? 'refused' as const
        : 'waiting' as const;
      return { peerId: candidate.peerId, state, framesOut: candidate.framesOut };
    }),

    watchSent: (listener) => {
      sentListeners.add(listener);
      return () => { sentListeners.delete(listener); };
    },

    reevaluate: () => enqueue(async () => {
      for (const candidate of [...candidates.values()]) if (candidate.refused) await open(candidate);
      for (const link of links.values()) offerHeld(link);
    }),

    stop,
  };
}
