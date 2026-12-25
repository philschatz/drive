/**
 * The browser's reader of the `automerge-secure` database older builds wrote
 * (legacy-idb-storage.ts). The database here is built the way automerge-repo
 * 2's IndexedDB adapter built it — version 1, a `documents` store with
 * out-of-line array keys, values `{ key, binary }` — since that adapter is no
 * longer installed.
 */
import 'fake-indexeddb/auto';

import { legacyIdbStorage } from './legacy-idb-storage';
import { LEGACY_STORAGE_DATABASE } from './databases';

const STORE = 'documents';

function seedOld(entries: [string[], Uint8Array][], database = LEGACY_STORAGE_DATABASE): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(database, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(STORE, 'readwrite');
      for (const [key, binary] of entries) tx.objectStore(STORE).put({ key, binary }, key);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}

function deleteDb(database = LEGACY_STORAGE_DATABASE): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(database);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error(`deleting ${database} is blocked: a connection was left open`));
  });
}

const databaseNames = async (): Promise<string[]> =>
  (await indexedDB.databases()).map((d) => d.name ?? '').sort();

const sortKeys = (chunks: { key: string[] }[]) => chunks.map((c) => c.key.join('|')).sort();

const docId = '2pV7qWkEtpyvQe4AAAAAAAAAAAAA';
const OLD: [string[], Uint8Array][] = [
  [['active-key-pair-2'], new Uint8Array([1])],
  [['drive-format', 'keyhive'], new Uint8Array([2])],
  [['keyhive-db', 'archive', 'aaaa'], new Uint8Array([3])],
  [['keyhive-db', 'ops', 'bbbb'], new Uint8Array([4])],
  // Sorts between `keyhive-db` and its children's upper bound only if a prefix were a string prefix.
  [['keyhive-db2', 'x'], new Uint8Array([5])],
  [[docId, 'snapshot', 'cccc'], new Uint8Array([6, 7])],
  [[docId, 'incremental', 'dddd'], new Uint8Array([8])],
];

afterEach(async () => { await deleteDb(); });

describe('legacyIdbStorage', () => {
  it('reads a chunk by its key', async () => {
    await seedOld(OLD);
    const legacy = legacyIdbStorage();
    expect(await legacy.load(['drive-format', 'keyhive'])).toEqual(new Uint8Array([2]));
    expect(await legacy.load([docId, 'snapshot', 'cccc'])).toEqual(new Uint8Array([6, 7]));
    expect(await legacy.load(['nothing'])).toBeUndefined();
  });

  it('reads a range by whole key parts', async () => {
    await seedOld(OLD);
    const legacy = legacyIdbStorage();
    expect(sortKeys(await legacy.loadRange(['keyhive-db']))).toEqual(['keyhive-db|archive|aaaa', 'keyhive-db|ops|bbbb']);
    const docChunks = await legacy.loadRange([docId]);
    expect(sortKeys(docChunks)).toEqual([`${docId}|incremental|dddd`, `${docId}|snapshot|cccc`]);
    expect(docChunks.find((c) => c.key[1] === 'snapshot')?.data).toEqual(new Uint8Array([6, 7]));
    expect(await legacy.loadRange(['nothing'])).toEqual([]);
  });

  it('removes a range and nothing beside it', async () => {
    await seedOld(OLD);
    const legacy = legacyIdbStorage();
    await legacy.removeRange(['keyhive-db']);
    expect(await legacy.loadRange(['keyhive-db'])).toEqual([]);
    expect(await legacy.load(['keyhive-db2', 'x'])).toEqual(new Uint8Array([5]));
    expect(await legacy.load(['active-key-pair-2'])).toEqual(new Uint8Array([1]));
    expect(await legacy.loadRange([docId])).toHaveLength(2);
  });

  it('reads a device that never had the database as empty, and does not create it', async () => {
    const legacy = legacyIdbStorage();
    expect(await legacy.load(['drive-format', 'keyhive'])).toBeUndefined();
    expect(await legacy.loadRange(['keyhive-db'])).toEqual([]);
    await legacy.removeRange(['keyhive-db']);
    expect(await databaseNames()).not.toContain(LEGACY_STORAGE_DATABASE);
  });

  it('holds no connection open between calls', async () => {
    await seedOld(OLD);
    const legacy = legacyIdbStorage();
    await legacy.loadRange(['keyhive-db']);
    await legacy.load(['active-key-pair-2']);
    // Delete All Data waits for every connection to close; `deleteDb` rejects if one is open.
    await expect(deleteDb()).resolves.toBeUndefined();
  });

  it('reads a database with no `documents` store as empty', async () => {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('some-other-shape', 1);
      req.onupgradeneeded = () => { req.result.createObjectStore('else'); };
      req.onsuccess = () => { req.result.close(); resolve(); };
      req.onerror = () => reject(req.error);
    });
    const legacy = legacyIdbStorage('some-other-shape');
    expect(await legacy.load(['a'])).toBeUndefined();
    expect(await legacy.loadRange(['a'])).toEqual([]);
    await deleteDb('some-other-shape');
  });
});
