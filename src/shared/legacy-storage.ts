/**
 * What a build from before storage generation 3 left on a device, as far as
 * this build still touches it (keyhive-format.ts says what the generations are).
 *
 * Those builds kept everything in one automerge-repo 2 storage adapter, under
 * array keys: the browser's `automerge-secure` IndexedDB database, or a data
 * directory of files. This build keeps its own state somewhere else entirely
 * (drive-storage.ts) and never opens the old place except through this
 * interface, for three things:
 *
 *   - to see that there is old state at all, so the device is asked to reset
 *     instead of silently starting empty;
 *   - to read the documents — ordinary Automerge chunks in the clear under
 *     `[docId, 'snapshot' | 'incremental', hash]` — for the backup the reset
 *     screen offers, and to carry the device key over;
 *   - to remove the old keyhive state and sync stores at the reset. Documents
 *     are never removed through it.
 *
 * A host that cannot hold old data leaves it out.
 */
export interface LegacyStorage {
  load(key: string[]): Promise<Uint8Array | undefined>;
  /** Every chunk whose key starts with `prefix`. Never called with an empty prefix. */
  loadRange(prefix: string[]): Promise<{ key: string[]; data: Uint8Array | undefined }[]>;
  removeRange(prefix: string[]): Promise<void>;
}

/** The old device key: JSON `{ publicKey, privateKey }`, both JWKs (Ed25519). */
export const LEGACY_DEVICE_KEY = ['active-key-pair-2'];
/** The old format marker: one byte, the generation (2). Generation 1 never wrote one. */
export const LEGACY_FORMAT_MARKER_KEY = ['drive-format', 'keyhive'];
/** Old keyhive state. */
export const LEGACY_KEYHIVE_DB = 'keyhive-db';
/** automerge-repo 2's subduction stores: without a blob interceptor, and with one. */
export const LEGACY_SYNC_STORE_PREFIXES = ['subduction', 'subduction-interceptor'];

const base64UrlToBytes = (text: string): Uint8Array => {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
};

/**
 * The old device key's 32-byte Ed25519 seed, or null when there is none or it
 * cannot be read. The seed is the `d` of the private JWK; the key it gives is
 * the same one, so the device keeps its agentId across the reset.
 */
export async function readLegacyDeviceSeed(legacy: LegacyStorage): Promise<Uint8Array | null> {
  const stored = await legacy.load(LEGACY_DEVICE_KEY);
  if (!stored) return null;
  try {
    const pair = JSON.parse(new TextDecoder().decode(stored));
    const d = pair?.privateKey?.d;
    if (typeof d !== 'string') return null;
    const seed = base64UrlToBytes(d);
    return seed.byteLength === 32 ? seed : null;
  } catch {
    return null;
  }
}

/** A read-only LegacyStorage over chunks already in memory (a full backup's `storage`). */
export function legacyStorageOf(chunks: readonly { key: string[]; data: Uint8Array }[]): LegacyStorage {
  const startsWith = (key: string[], prefix: string[]) => prefix.every((part, i) => key[i] === part);
  return {
    load: async (key) => chunks.find((c) => c.key.length === key.length && startsWith(c.key, key))?.data,
    loadRange: async (prefix) => chunks.filter((c) => startsWith(c.key, prefix)).map((c) => ({ key: c.key, data: c.data })),
    removeRange: async () => { throw new Error('a backup is read-only'); },
  };
}
