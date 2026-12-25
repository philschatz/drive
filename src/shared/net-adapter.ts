/**
 * The app's own message transport: peers named by peerId, messages routed by
 * `targetId`, a peer announced and withdrawn by events.
 *
 * This is the shape automerge-repo 2.x called a NetworkAdapter, and the relay
 * still speaks its WebSocket protocol. automerge-repo 3 has no such thing — its
 * backend takes byte transports (see subduction-links.ts) — so the interface,
 * the base class and the relay client live here now. Everything between the
 * relay socket and subduction is built from them: the relay client below, the
 * WebRTC upgrade (webrtc-relay-adapter.ts) and the secure channel
 * (secure-channel.ts).
 */
import { EventEmitter } from 'eventemitter3';
import { Encoder, decode } from 'cbor-x';
import { createLogger } from './logger';

const log = createLogger('relay-client');

export type PeerId = string;
export type PeerMetadata = Record<string, unknown>;

/** One routed message. `data`, when present, is the payload bytes. */
export interface Message {
  type: string;
  senderId: PeerId;
  targetId: PeerId;
  data?: Uint8Array;
  [key: string]: unknown;
}

export interface NetworkAdapterEvents {
  /** A peer was introduced. */
  'peer-candidate': (payload: { peerId: PeerId; peerMetadata?: PeerMetadata }) => void;
  /** A peer is gone. */
  'peer-disconnected': (payload: { peerId: PeerId }) => void;
  message: (message: Message) => void;
  /** (The relay client only.) Its socket opened, and `join` has been sent on it. */
  open: () => void;
  /** (The relay client only.) Its socket closed; it will try again unless `disconnect()` was called. */
  close: () => void;
}

export interface NetworkAdapterInterface {
  peerId?: PeerId;
  peerMetadata?: PeerMetadata;
  connect(peerId: PeerId, peerMetadata?: PeerMetadata): void;
  send(message: Message): void;
  disconnect(): void;
  isReady(): boolean;
  whenReady(): Promise<void>;
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  emit(event: string, ...args: any[]): unknown;
}

/** Base class: the event emitter and the two identity fields. */
export abstract class NetworkAdapter extends EventEmitter implements NetworkAdapterInterface {
  peerId?: PeerId;
  peerMetadata?: PeerMetadata;
  abstract connect(peerId: PeerId, peerMetadata?: PeerMetadata): void;
  abstract send(message: Message): void;
  abstract disconnect(): void;
  abstract isReady(): boolean;
  abstract whenReady(): Promise<void>;
}

/** An adapter that never connects, for a host with no network (the CLI's local commands). */
export class OfflineNetworkAdapter extends NetworkAdapter {
  connect(peerId: PeerId, peerMetadata?: PeerMetadata): void { this.peerId = peerId; this.peerMetadata = peerMetadata; }
  send(): void { /* nobody to send to */ }
  disconnect(): void { /* nothing open */ }
  isReady(): boolean { return true; }
  whenReady(): Promise<void> { return Promise.resolve(); }
}

// Same CBOR settings as the relay, so `Message.data` round-trips as a Uint8Array.
const cbor = new Encoder({ tagUint8Array: false, useRecords: false });

/** The relay protocol's version (automerge-repo's WebSocket protocol, v1). */
const PROTOCOL_V1 = '1';
/** How long the relay may take to answer `join` before the adapter counts as ready anyway. */
const READY_FALLBACK_MS = 1000;

/**
 * The client end of the relay's WebSocket (src/relay/relay.ts): `join` on every
 * (re)open, a `peer` frame per introduction, and CBOR messages routed by
 * `targetId`. Reconnects every `retryInterval` ms until `disconnect()`.
 *
 * `socket` and `receiveMessage` are public on purpose: relay-overlay.ts reads
 * overlay frames off the same socket and writes its own onto it. `open` is
 * emitted on every (re)open, once `join` has gone out.
 */
export class RelayClientAdapter extends NetworkAdapter {
  socket?: WebSocket;
  /** The relay's own peerId, once it has answered. */
  remotePeerId?: PeerId;

  private ready = false;
  private resolveReady!: () => void;
  private readonly readyPromise = new Promise<void>((resolve) => { this.resolveReady = resolve; });
  private retryTimer: ReturnType<typeof setInterval> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private readyTimer: ReturnType<typeof setTimeout> | undefined;
  private disconnected = false;

  constructor(readonly url: string, readonly retryInterval = 5000) { super(); }

  isReady(): boolean { return this.ready; }
  whenReady(): Promise<void> { return this.readyPromise; }

  private markReady(): void {
    if (this.ready) return;
    this.ready = true;
    this.resolveReady();
  }

  connect(peerId: PeerId, peerMetadata?: PeerMetadata): void {
    this.disconnected = false;
    if (!this.socket || !this.peerId) {
      this.peerId = peerId;
      this.peerMetadata = peerMetadata ?? {};
    } else {
      this.detach(this.socket);
    }
    if (!this.retryTimer && this.retryInterval > 0) {
      this.retryTimer = setInterval(() => this.connect(peerId, peerMetadata), this.retryInterval);
      (this.retryTimer as any)?.unref?.();
    }
    const socket = new WebSocket(this.url);
    socket.binaryType = 'arraybuffer';
    socket.addEventListener('open', this.onOpen);
    socket.addEventListener('close', this.onClose);
    socket.addEventListener('message', this.onMessage);
    socket.addEventListener('error', this.onError);
    this.socket = socket;
    // Do not hold everything up for a relay that never answers.
    clearTimeout(this.readyTimer);
    this.readyTimer = setTimeout(() => this.markReady(), READY_FALLBACK_MS);
    (this.readyTimer as any)?.unref?.();
    this.join();
  }

  private detach(socket: WebSocket): void {
    socket.removeEventListener('open', this.onOpen);
    socket.removeEventListener('close', this.onClose);
    socket.removeEventListener('message', this.onMessage);
    socket.removeEventListener('error', this.onError);
  }

  private onOpen = (): void => {
    clearInterval(this.retryTimer);
    this.retryTimer = undefined;
    this.join();
    // After `join`, so what a listener sends on the socket follows it — the
    // discovery declaration is per socket and has to be sent again on each.
    this.emit('open');
  };

  private onClose = (): void => {
    this.emit('close');
    if (this.remotePeerId) this.emit('peer-disconnected', { peerId: this.remotePeerId });
    if (this.retryInterval > 0 && !this.retryTimer) {
      this.reconnectTimer = setTimeout(() => {
        if (this.disconnected || !this.peerId) return;
        this.connect(this.peerId, this.peerMetadata);
      }, this.retryInterval);
      (this.reconnectTimer as any)?.unref?.();
    }
  };

  private onMessage = (event: MessageEvent): void => {
    const data = event.data;
    if (data instanceof ArrayBuffer) this.receiveMessage(new Uint8Array(data));
    else if (ArrayBuffer.isView(data)) this.receiveMessage(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  };

  // The detail of a WebSocket error is withheld from scripts; the retry covers it.
  private onError = (): void => { log.debug('connection failed, retrying'); };

  private join(): void {
    if (!this.peerId || this.socket?.readyState !== WebSocket.OPEN) return; // onOpen tries again
    this.socket.send(frame({
      type: 'join', senderId: this.peerId, peerMetadata: this.peerMetadata, supportedProtocolVersions: [PROTOCOL_V1],
    }));
  }

  disconnect(): void {
    if (this.disconnected) return;
    this.disconnected = true;
    const socket = this.socket;
    if (socket) {
      this.detach(socket);
      try { socket.close(); } catch { /* already closing */ }
    }
    clearInterval(this.retryTimer);
    this.retryTimer = undefined;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    clearTimeout(this.readyTimer);
    this.readyTimer = undefined;
    if (this.remotePeerId) this.emit('peer-disconnected', { peerId: this.remotePeerId });
    this.socket = undefined;
  }

  send(message: Message): void {
    // Not open: dropped. Whatever was being said is said again once it is.
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(frame(message));
  }

  /** One frame off the socket. Public so the overlay intercept can wrap it. */
  receiveMessage(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    let message: any;
    try { message = decode(bytes); } catch (err) { log.debug('undecodable frame:', err); return; }
    if (message?.type === 'peer') {
      this.markReady();
      this.remotePeerId = message.senderId;
      this.emit('peer-candidate', { peerId: message.senderId, peerMetadata: message.peerMetadata });
    } else if (message?.type === 'error') {
      log.warn('the relay reported an error:', message.message);
    } else if (message && typeof message === 'object') {
      this.emit('message', message as Message);
    }
  }
}

/** A message as the bytes a WebSocket sends: exactly the encoded view, not its whole buffer. */
function frame(message: unknown): ArrayBuffer {
  const encoded = cbor.encode(message);
  return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
}
