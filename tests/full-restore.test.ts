/**
 * A full backup is restored in two steps (src/shared/full-restore.ts): staged
 * beside the live data, then applied by the next boot before anything reads
 * storage. These pin what each step leaves behind.
 */
import { stageFullRestore, applyPendingRestore, isStagedRestoreKey } from '../src/shared/full-restore';
import { makeDriveStorage, makeMemKv } from './support/mem-storage';

const bytes = (...values: number[]) => new Uint8Array(values);

const live = (): [string, Uint8Array][] => [
  ['drive/format', bytes(3)],
  ['keyhive/archive', bytes(1, 1, 1)],
  ['keyhive/signing-key', bytes(9)],
  ['subduction/live-only', bytes(7)],
];

const backup = [
  { key: 'drive/format', data: bytes(3) },
  { key: 'keyhive/archive', data: bytes(2, 2) },
  { key: 'keyhive/signing-key', data: bytes(8) },
  { key: 'subduction/from-backup', data: bytes(5) },
];

const backupKv = [
  { key: 'data:user-group-id', value: 'group-from-backup' },
  { key: 'settings:debug', value: true },
  { key: 'cache:home', value: { stale: true } },
];

describe('a full backup restore', () => {
  it('stages beside the live data and changes none of it', async () => {
    const storage = makeDriveStorage(live());
    const kv = makeMemKv({ 'data:user-group-id': 'group-live' });

    await stageFullRestore(storage, backup, backupKv);

    for (const [key, data] of live()) expect(storage.entries.get(key)).toEqual(data);
    expect(await kv.get('data:user-group-id')).toBe('group-live');
    const staged = storage.keys().filter(isStagedRestoreKey);
    expect(staged).toHaveLength(backup.length + 1);
    expect(storage.keys().filter((k) => !isStagedRestoreKey(k))).toEqual(live().map(([k]) => k).sort());
  });

  it('applied at boot, replaces storage and the key/value store with the backup', async () => {
    const storage = makeDriveStorage(live());
    const kv = makeMemKv({
      'data:user-group-id': 'group-live',
      'data:only-live': 1,
      'settings:only-live': 2,
      'cache:only-live': 3,
      'elsewhere': 'kept',
    });
    await stageFullRestore(storage, backup, backupKv);

    expect(await applyPendingRestore(storage, kv as any)).toBe(true);

    // Storage is exactly the backup: what only the live device had is gone.
    expect(storage.keys()).toEqual(backup.map((e) => e.key).sort());
    for (const { key, data } of backup) expect(storage.entries.get(key)).toEqual(data);
    // The key/value store too. A cache entry in a backup is not restored.
    expect(Object.fromEntries(kv.map)).toEqual({
      'data:user-group-id': 'group-from-backup',
      'settings:debug': true,
      'elsewhere': 'kept',
    });
  });

  it('applies once: the next boot finds nothing waiting', async () => {
    const storage = makeDriveStorage(live());
    const kv = makeMemKv();
    await stageFullRestore(storage, backup, backupKv);
    await applyPendingRestore(storage, kv as any);

    storage.entries.set('subduction/written-since', bytes(4));
    expect(await applyPendingRestore(storage, kv as any)).toBe(false);
    expect(storage.entries.has('subduction/written-since')).toBe(true);
  });

  it('does nothing on a device with no restore waiting', async () => {
    const storage = makeDriveStorage(live());
    const kv = makeMemKv({ 'data:user-group-id': 'group-live' });

    expect(await applyPendingRestore(storage, kv as any)).toBe(false);

    expect(storage.keys()).toEqual(live().map(([k]) => k).sort());
    expect(await kv.get('data:user-group-id')).toBe('group-live');
  });

  it('applies again from the start when a boot was interrupted before the staged copy was removed', async () => {
    const storage = makeDriveStorage(live());
    const kv = makeMemKv();
    await stageFullRestore(storage, backup, backupKv);

    // The first boot dies after writing the live keys and before removing the staged ones.
    const removeRange = storage.removeRange.bind(storage);
    storage.removeRange = async (prefix) => {
      if (isStagedRestoreKey(prefix)) throw new Error('interrupted');
      return removeRange(prefix);
    };
    await expect(applyPendingRestore(storage, kv as any)).rejects.toThrow('interrupted');
    // Something else lands in the meantime (the half-started boot).
    storage.entries.set('subduction/half-boot', bytes(6));

    storage.removeRange = removeRange;
    expect(await applyPendingRestore(storage, kv as any)).toBe(true);
    expect(storage.keys()).toEqual(backup.map((e) => e.key).sort());
  });

  it('a second staged backup replaces the first', async () => {
    const storage = makeDriveStorage(live());
    const kv = makeMemKv();
    await stageFullRestore(storage, [{ key: 'subduction/first', data: bytes(1) }], [{ key: 'data:which', value: 'first' }]);
    await stageFullRestore(storage, backup, [{ key: 'data:which', value: 'second' }]);

    await applyPendingRestore(storage, kv as any);

    expect(storage.keys()).toEqual(backup.map((e) => e.key).sort());
    expect(await kv.get('data:which')).toBe('second');
  });
});
