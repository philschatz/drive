/**
 * The browser's LegacyStorage (src/shared/legacy-storage.ts): what a build from
 * before storage generation 3 left in the `automerge-secure` IndexedDB database.
 *
 * That database was automerge-repo 2's IndexedDB storage adapter: version 1,
 * one object store `documents`, out-of-line keys that are the chunk's key array,
 * values `{ key, binary }`. A range is every key from `prefix` up to
 * `[...prefix, '\uffff']`, as the old adapter read it.
 *
 * Two things this must not do: create the database on a device that never had
 * it (it would then show up as something to delete, and a later look could
 * mistake it for old data), and hold a connection open (Delete All Data waits
 * for every connection to close). So each call opens the database, refuses to
 * go on if that open would have created it, and closes it again.
 */
import type { LegacyStorage } from '../../shared/legacy-storage';
import { LEGACY_STORAGE_DATABASE } from './databases';

const STORE = 'documents';

/** The database, or null when this device has none. */
function open(database: string): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(database);
    let created = false;
    request.onupgradeneeded = (event) => {
      if (event.oldVersion !== 0) return;
      // No such database: opening it is creating it. Abort, which undoes that.
      created = true;
      request.transaction?.abort();
    };
    request.onerror = (event) => {
      if (!created) { reject(request.error); return; }
      event.preventDefault(); // the abort is ours, not a failure to report
      resolve(null);
    };
    request.onsuccess = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) { db.close(); resolve(null); return; }
      resolve(db);
    };
  });
}

async function run<T>(
  database: string,
  mode: IDBTransactionMode,
  absent: T,
  operation: (store: IDBObjectStore) => () => T,
): Promise<T> {
  const db = await open(database);
  if (!db) return absent;
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
      const result = operation(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(result());
    });
  } finally {
    db.close();
  }
}

const rangeOf = (prefix: string[]): IDBKeyRange => IDBKeyRange.bound(prefix, [...prefix, '\uffff']);

export function legacyIdbStorage(database: string = LEGACY_STORAGE_DATABASE): LegacyStorage {
  return {
    load: (key) => run<Uint8Array | undefined>(database, 'readonly', undefined, (store) => {
      const request = store.get(key);
      return () => request.result?.binary as Uint8Array | undefined;
    }),
    loadRange: (prefix) => run<{ key: string[]; data: Uint8Array | undefined }[]>(database, 'readonly', [], (store) => {
      const range = rangeOf(prefix);
      const keys = store.getAllKeys(range);
      const values = store.getAll(range);
      return () => (keys.result as unknown as string[][]).map((key, i) => ({ key, data: values.result[i]?.binary }));
    }),
    removeRange: (prefix) => run<void>(database, 'readwrite', undefined, (store) => {
      store.delete(rangeOf(prefix));
      return () => undefined;
    }),
  };
}
