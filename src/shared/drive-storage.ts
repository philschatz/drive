/**
 * The storage the backend is given: a flat key/value store with string keys.
 *
 * This is `StorageAdapter` of `@automerge/automerge-repo-subduction`, restated
 * so that nothing but keyhive-repo.ts depends on the bridge's packages. The
 * browser hands in the IndexedDB adapter, the Node hosts the SQLite one, tests
 * an in-memory one (tests/support/mem-storage.ts).
 *
 * What is in it (all written by the backend, none by this app):
 *   keyhive/signing-key        the device's 32-byte Ed25519 seed, unencrypted
 *   keyhive/archive            keyhive's state
 *   keyhive/events/<sha256>    keyhive events since the archive was saved
 *   keyhive/prekey-secrets     this device's prekey secrets, unencrypted
 *   subduction/…               the documents, as ciphertext
 *   drive/format               this app's storage generation (keyhive-format.ts)
 *   drive/restore…             a full backup waiting to be applied (full-restore.ts)
 */

/** Where the device's 32-byte Ed25519 seed is kept — the bridge's own key for it. */
export const DEVICE_KEY_STORAGE_KEY = 'keyhive/signing-key';

export interface DriveStorageAdapter {
  /** One consistent read, in input order; missing values are `undefined`. */
  loadMany(keys: readonly string[]): Promise<(Uint8Array | undefined)[]>;
  /** Sorted entries whose key starts with `prefix`. */
  loadPrefix(prefix: string): Promise<[key: string, data: Uint8Array][]>;
  /** Sorted keys beginning with `prefix`. */
  list(prefix: string): Promise<string[]>;
  /** Replace `key`'s bytes if they are `expected` (`null` = absent). False on a mismatch. */
  compareAndSwap(key: string, expected: Uint8Array | null, replacement: Uint8Array | null): Promise<boolean>;
  /** All entries become visible together, or none do. */
  saveBatch(entries: readonly [key: string, data: Uint8Array][]): Promise<void>;
  removeBatch(keys: readonly string[]): Promise<void>;
  /** Remove every key with this prefix (all keys if empty). */
  removeRange(prefix: string): Promise<void>;
  /** Called once by the backend when it closes. */
  close?(): Promise<void>;
}
