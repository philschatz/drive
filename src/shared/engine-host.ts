/**
 * Injection interfaces that make DriveEngine environment-agnostic.
 *
 * The engine holds all of the app's sync/keyhive/document logic but performs no
 * direct browser I/O. Each runtime supplies an `EngineHost`:
 *   - browser (automerge-worker.ts): IndexedDB storage, a WebRTC-wrapped relay
 *     client, an idb-storage-backed KVStore, and `emit = self.postMessage`.
 *   - node (headless.ts): SQLite storage, the same relay client over Node's
 *     WebSocket, a JSON-file KVStore, and `emit` = a logging dispatcher.
 */
import type { SettingName, SettingsSchema } from './storage-keys';
import type { WorkerToMain } from './worker-protocol';
import type { RelayTokenFrame } from './relay-identity';
import type { DriveStorageAdapter } from './drive-storage';
import type { LegacyStorage } from './legacy-storage';
import type { NetworkAdapterInterface } from './net-adapter';
import type { StackModules } from './keyhive-repo';

/**
 * The persistence surface the engine needs (the browser gets this from
 * idb-storage.ts). Keys/prefixes come from storage-keys.ts.
 */
export interface KVStore {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  /** Delete every entry whose key starts with `prefix`. */
  delPrefix(prefix: string): Promise<void>;
  /** Every stored key/value pair (the full tier of a backup reads the whole store). */
  entries(): Promise<[string, unknown][]>;
  settingGet<K extends SettingName>(name: K): Promise<SettingsSchema[K]>;
  settingSet<K extends SettingName>(name: K, value: SettingsSchema[K]): Promise<void>;
}

/** A frame the engine sends over the raw relay socket (host CBOR-encodes it):
 *  rendezvous control/data, or the relay discovery declaration (RELAY_WATCH). */
export type OverlayFrame =
  | { type: string; rendezvousId: string; data?: Uint8Array }
  | RelayTokenFrame;

/**
 * Transport abstraction. The host owns the actual socket and the relay adapter
 * (net-adapter.ts); the engine only needs to (a) hand the adapter to the stack,
 * (b) send rendezvous/discovery frames, and (c) receive inbound rendezvous
 * frames. WebRTC-signaling frames (browser only) are handled entirely inside
 * the host.
 */
export interface EngineNetwork {
  /**
   * The relay adapter handed to createKeyhiveRepo (already wrapped for WebRTC
   * where there is one). Optional: in local-only mode (e.g. the CLI's read
   * commands) there is no relay socket, and the engine stands in an adapter
   * that never connects.
   */
  networkAdapter?: NetworkAdapterInterface;
  /** Send a rendezvous/discovery frame over the raw relay socket (no-op when local-only). */
  sendOverlayFrame(frame: OverlayFrame): void;
  /** Register the engine's inbound-rendezvous-frame handler (no-op when local-only). */
  onRendezvousFrame(handler: (frame: any) => void): void;
  /**
   * Register a callback fired every time the relay socket opens — the first
   * connect AND each reconnect. The adapter sends `join` from its own open
   * handler first, so frames sent from here follow the handshake on the same
   * socket. The engine uses this to (re)send its RELAY_WATCH declaration,
   * which the relay keeps per-socket. Optional: absent when local-only.
   */
  onSocketOpen?(handler: () => void): void;
}

export interface EngineHost {
  /**
   * Where the backend keeps everything: the device key, keyhive's state and the
   * documents as ciphertext (drive-storage.ts). The backend closes it.
   */
  storage: DriveStorageAdapter;
  /**
   * What a build from before storage generation 3 left on this device
   * (legacy-storage.ts). Absent on a host that cannot hold any.
   */
  legacyStorage?: LegacyStorage;
  kv: KVStore;
  network: EngineNetwork;
  /**
   * Where the stack's modules come from, for a host whose own `import` would
   * load the wrong instances (the Node hosts: src/cli/keyhive-node-shim.ts).
   * Default: keyhive-repo.ts's `loadStackModules`.
   */
  loadModules?: () => Promise<StackModules>;
  /** Where engine events go (browser: self.postMessage; node: a log dispatcher). */
  emit(event: WorkerToMain): void;
}
