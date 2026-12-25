/**
 * The IndexedDB databases the engine keeps on a device, besides `app-storage`
 * (idb-storage.ts, the key-value store both threads open).
 */

/** Storage generation 3: the device key, keyhive's state and the documents (drive-storage.ts). */
export const DRIVE_STORAGE_DATABASE = 'drive-storage';

/**
 * What builds before generation 3 wrote. This build only reads it, through
 * legacy-idb-storage.ts, and never creates it.
 */
export const LEGACY_STORAGE_DATABASE = 'automerge-secure';
