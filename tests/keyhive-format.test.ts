/**
 * Recognising what an earlier build left on a device, and the reset that
 * leaves it behind (src/shared/keyhive-format.ts).
 *
 * This build keeps its state in storage of its own. So the question at boot is
 * never "can I read this?" but "has this storage been started, and if not, is
 * there an older build's state beside it?" — answered from two real profiles:
 * one a keyhive alpha.58 device stored (generation 1, never marked) and one a
 * keyhive 0.9.0 device stored (generation 2, marked).
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  inspectKeyhiveStorage, markKeyhiveFormat, ensureKeyhiveStorageUsable, resetKeyhiveState,
  KeyhiveResetRequiredError, KEYHIVE_STORAGE_GENERATION, STORAGE_FORMAT_KEY,
} from '../src/shared/keyhive-format';
import { DEVICE_KEY_STORAGE_KEY } from '../src/shared/drive-storage';
import { LEGACY_FORMAT_MARKER_KEY, readLegacyDeviceSeed } from '../src/shared/legacy-storage';
import { legacyFsStorage } from '../src/cli/legacy-fs-storage';
import { KEYS } from '../src/shared/storage-keys';
import { makeDriveStorage, makeMemStorage, makeMemKv } from './support/mem-storage';
import { seedLegacyProfile } from './support/legacy-fixture';
import { loadKeyhiveProfile, seedLegacyDevice } from './support/keyhive-profile';

/** A generation-2 device: alice of the captured keyhive 0.9.0 profile. */
const generation2 = () => {
  const profile = loadKeyhiveProfile('0.9.0');
  const { storage: legacy, groupId } = seedLegacyDevice(profile.devices.alice);
  const docIds = [profile.docs.shared.docId, profile.docs.removed.docId];
  const kv = makeMemKv({
    [KEYS.userGroupId]: groupId,
    [KEYS.docIds]: docIds.map((id) => ({ id, type: 'TaskList', name: id.slice(0, 4) })),
  });
  return { profile, legacy, kv, docIds };
};

const isSyncStore = (k: string) => k.startsWith('subduction|') || k.startsWith('subduction-interceptor|');
const isKeyhiveDb = (k: string) => k.startsWith('keyhive-db|');

describe('inspectKeyhiveStorage', () => {
  it('a brand-new device is fresh', async () => {
    expect(await inspectKeyhiveStorage(makeDriveStorage())).toEqual({ kind: 'fresh' });
    expect(await inspectKeyhiveStorage(makeDriveStorage(), makeMemStorage())).toEqual({ kind: 'fresh' });
  });

  it('a keyhive 0.9.0 profile beside unstarted storage is generation 2', async () => {
    const { legacy } = generation2();
    expect(await inspectKeyhiveStorage(makeDriveStorage(), legacy)).toEqual({ kind: 'legacy', generation: 2 });
  });

  it('the alpha.58 profile, which was never marked, is generation 1', async () => {
    const { storage: legacy } = seedLegacyProfile(makeMemStorage({ strictEmptyPrefix: true }));
    expect(await inspectKeyhiveStorage(makeDriveStorage(), legacy)).toEqual({ kind: 'legacy', generation: 1 });
  });

  it('started storage is current, and the old place is not even opened', async () => {
    const { legacy } = generation2();
    const storage = makeDriveStorage();
    await markKeyhiveFormat(storage);
    const load = jest.spyOn(legacy, 'load');
    const loadRange = jest.spyOn(legacy, 'loadRange');
    expect(await inspectKeyhiveStorage(storage, legacy)).toEqual({ kind: 'current' });
    expect(load).not.toHaveBeenCalled();
    expect(loadRange).not.toHaveBeenCalled();
  });

  it('a marker from a later generation is reported, not treated as legacy', async () => {
    const storage = makeDriveStorage([[STORAGE_FORMAT_KEY, Uint8Array.of(KEYHIVE_STORAGE_GENERATION + 1)]]);
    expect(await inspectKeyhiveStorage(storage)).toEqual({ kind: 'newer', found: KEYHIVE_STORAGE_GENERATION + 1 });
  });

  it('an old device key alone (an identity that never held anything) is fresh', async () => {
    const legacy = makeMemStorage();
    await legacy.save(['active-key-pair-2'], Uint8Array.from([1, 2, 3]));
    expect(await inspectKeyhiveStorage(makeDriveStorage(), legacy)).toEqual({ kind: 'fresh' });
  });

  it('old keyhive state that was partly removed is still legacy (a reset that stopped half-way)', async () => {
    // Generation 2 is known by its marker, which a reset never removes…
    const two = generation2().legacy;
    await two.removeRange(['keyhive-db']);
    expect(await inspectKeyhiveStorage(makeDriveStorage(), two)).toEqual({ kind: 'legacy', generation: 2 });
    // …generation 1 by whatever keyhive chunks are left.
    const one = seedLegacyProfile().storage;
    for (const c of await one.loadRange(['keyhive-db', '/archives/'])) await one.remove(c.key);
    expect(await inspectKeyhiveStorage(makeDriveStorage(), one)).toEqual({ kind: 'legacy', generation: 1 });
  });
});

describe('ensureKeyhiveStorageUsable (the guard in front of the backend)', () => {
  it('marks a fresh device, so it reads as this build\'s from then on', async () => {
    const storage = makeDriveStorage();
    await ensureKeyhiveStorageUsable(storage, makeMemStorage());
    expect(storage.entries.get(STORAGE_FORMAT_KEY)).toEqual(Uint8Array.of(KEYHIVE_STORAGE_GENERATION));
    await expect(ensureKeyhiveStorageUsable(storage, makeMemStorage())).resolves.toBeUndefined();
  });

  it('refuses a device with an older profile and leaves every byte in place', async () => {
    const { legacy } = generation2();
    const storage = makeDriveStorage();
    const before = legacy.keys();
    const err = await ensureKeyhiveStorageUsable(storage, legacy).catch((e) => e);
    expect(err).toBeInstanceOf(KeyhiveResetRequiredError);
    expect((err as KeyhiveResetRequiredError).generation).toBe(2);
    expect((err as KeyhiveResetRequiredError).reason).toBe('storage generation 2');
    expect(legacy.keys()).toEqual(before);
    expect(storage.keys()).toEqual([]);
  });

  it('refuses state from a later generation with a plain error', async () => {
    const storage = makeDriveStorage([[STORAGE_FORMAT_KEY, Uint8Array.of(KEYHIVE_STORAGE_GENERATION + 1)]]);
    const err = await ensureKeyhiveStorageUsable(storage).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(KeyhiveResetRequiredError);
    expect(String(err.message)).toMatch(/newer version/i);
  });
});

describe('resetKeyhiveState', () => {
  it('removes the old keyhive state and sync stores, and keeps the old device key and every document chunk', async () => {
    const { legacy, kv, docIds } = generation2();
    const storage = makeDriveStorage();
    const kept = legacy.keys().filter((k) => !isKeyhiveDb(k) && !isSyncStore(k));
    expect(legacy.keys().some(isKeyhiveDb)).toBe(true);
    expect(legacy.keys().filter(isSyncStore).length).toBeGreaterThan(1);

    await resetKeyhiveState(storage, legacy, kv);

    const after = legacy.keys();
    expect(after.filter(isKeyhiveDb)).toEqual([]);
    expect(after.filter(isSyncStore)).toEqual([]);
    expect(after).toEqual(kept);
    expect(after).toContain('active-key-pair-2');
    for (const id of docIds) expect(after.some((k) => k.startsWith(`${id}|`))).toBe(true);
    expect(await inspectKeyhiveStorage(storage, legacy)).toEqual({ kind: 'current' });
  });

  it('also clears the sync store a generation-1 build wrote', async () => {
    const { fx, storage: legacy, kv } = seedLegacyProfile();
    expect(legacy.keys().some((k) => k.startsWith('subduction|'))).toBe(true);
    await resetKeyhiveState(makeDriveStorage(), legacy, kv);
    expect(legacy.keys().filter((k) => isKeyhiveDb(k) || isSyncStore(k))).toEqual([]);
    for (const id of Object.values(fx.docs)) expect(legacy.keys().some((k) => k.startsWith(`${id}|`))).toBe(true);
  });

  it('carries the device key over: this build starts with the seed the old one had', async () => {
    const { legacy, kv } = generation2();
    const seed = await readLegacyDeviceSeed(legacy);
    expect(seed).toHaveLength(32);
    const storage = makeDriveStorage();

    await resetKeyhiveState(storage, legacy, kv);

    expect(storage.entries.get(DEVICE_KEY_STORAGE_KEY)).toEqual(seed);
    expect(storage.keys()).toEqual([STORAGE_FORMAT_KEY, DEVICE_KEY_STORAGE_KEY].sort());
  });

  it('never replaces a device key this build already has', async () => {
    const { legacy, kv } = generation2();
    const own = Uint8Array.from({ length: 32 }, () => 0x5a);
    const storage = makeDriveStorage([[DEVICE_KEY_STORAGE_KEY, own]]);
    await resetKeyhiveState(storage, legacy, kv);
    expect(storage.entries.get(DEVICE_KEY_STORAGE_KEY)).toEqual(own);
  });

  it('goes ahead when the old device key cannot be read: the device gets a new identity', async () => {
    const { legacy, kv } = generation2();
    await legacy.save(['active-key-pair-2'], new TextEncoder().encode('not a key pair'));
    const storage = makeDriveStorage();
    await resetKeyhiveState(storage, legacy, kv);
    expect(storage.entries.has(DEVICE_KEY_STORAGE_KEY)).toBe(false);
    expect(await inspectKeyhiveStorage(storage, legacy)).toEqual({ kind: 'current' });
  });

  it('clears the identity pointers and the home list, and records what they were', async () => {
    const { profile, legacy, kv, docIds } = generation2();
    await kv.set(KEYS.lastViewedHeads, { x: ['h'] });
    await kv.set('cache:query:abc:1', { result: 1 });

    await resetKeyhiveState(makeDriveStorage(), legacy, kv);

    expect(await kv.get(KEYS.userGroupId)).toBeNull();
    expect(await kv.get(KEYS.docIds)).toEqual([]);
    expect(await kv.get(KEYS.lastViewedHeads)).toBeNull();
    expect(await kv.get('cache:query:abc:1')).toBeNull();
    const pre = await kv.get<any>(KEYS.preResetState);
    expect(pre.userGroupId).toBe(profile.devices.alice.groupId);
    expect(pre.docs.map((d: any) => d.id).sort()).toEqual([...docIds].sort());
    expect(pre.generation).toBe(2);
    expect(pre.earlier).toBeUndefined();
    expect(typeof pre.resetAt).toBe('string');
  });

  it('keeps device names in a device-local settings blob but drops friends and tombstones', async () => {
    // Device names are keyed by agentId, which survives (the device key is
    // carried over). Friends are keyed by user-group ids that no longer exist.
    const { fx, storage: legacy, kv } = seedLegacyProfile();
    const before = await kv.get<any>(KEYS.driveSettings);
    expect(Object.keys(before.friends)).toContain(fx.friendGroupId);

    await resetKeyhiveState(makeDriveStorage(), legacy, kv);

    const after = await kv.get<any>(KEYS.driveSettings);
    expect(after['@type']).toBe('DriveSettings');
    expect(after.friends).toEqual({});
    expect(after.archivedDocIds).toEqual({});
    expect(after.deviceNames).toEqual(before.deviceNames);
  });

  it('drops a synced-settings pointer: its document is not in this build\'s storage', async () => {
    const { legacy, kv } = generation2();
    await kv.set(KEYS.driveSettings, '2EeMrWrEZbQjzYvsvYeyMCuabmxC37zVxm1C528k2S35r6Z2EJ');
    await resetKeyhiveState(makeDriveStorage(), legacy, kv);
    expect(await kv.get(KEYS.driveSettings)).toBeNull();
    expect((await kv.get<any>(KEYS.preResetState)).settings).toBe('2EeMrWrEZbQjzYvsvYeyMCuabmxC37zVxm1C528k2S35r6Z2EJ');
  });

  it('a device that was already reset once keeps the first record beside the new one', async () => {
    // Reset from generation 1 by the previous build, used since, and now reset again.
    const { legacy, kv, docIds } = generation2();
    const first = { docs: [{ id: 'from-generation-1' }], settings: null, userGroupId: 'G1', resetAt: '2026-01-01T00:00:00.000Z' };
    await kv.set(KEYS.preResetState, first);

    await resetKeyhiveState(makeDriveStorage(), legacy, kv);

    const pre = await kv.get<any>(KEYS.preResetState);
    expect(pre.generation).toBe(2);
    expect(pre.docs.map((d: any) => d.id).sort()).toEqual([...docIds].sort());
    expect(pre.earlier).toEqual([{ docs: first.docs, resetAt: first.resetAt, generation: 1 }]);
  });

  it('is safe to re-run after stopping at any step, and never loses the first record', async () => {
    // Stopped after the key/value half: the old state is all there, the pointers already cleared.
    const a = generation2();
    const storageA = makeDriveStorage();
    await a.kv.set(KEYS.preResetState, { docs: [{ id: 'kept' }], settings: null, userGroupId: 'G', resetAt: 'first', generation: 2 });
    await a.kv.set(KEYS.docIds, []);
    await a.kv.del(KEYS.userGroupId);
    await resetKeyhiveState(storageA, a.legacy, a.kv);
    const pre = await a.kv.get<any>(KEYS.preResetState);
    expect(pre.resetAt).toBe('first');
    expect(pre.docs).toEqual([{ id: 'kept' }]);
    expect(await inspectKeyhiveStorage(storageA, a.legacy)).toEqual({ kind: 'current' });

    // Stopped while removing: the key was carried, part of the old state is gone, no marker yet.
    const b = generation2();
    const storageB = makeDriveStorage();
    const seed = await readLegacyDeviceSeed(b.legacy);
    await storageB.compareAndSwap(DEVICE_KEY_STORAGE_KEY, null, seed);
    for (const c of await b.legacy.loadRange(['keyhive-db', '/archives/'])) await b.legacy.remove(c.key);
    expect((await inspectKeyhiveStorage(storageB, b.legacy)).kind).toBe('legacy');
    await resetKeyhiveState(storageB, b.legacy, b.kv);
    expect(b.legacy.keys().filter((k) => isKeyhiveDb(k) || isSyncStore(k))).toEqual([]);
    expect(storageB.entries.get(DEVICE_KEY_STORAGE_KEY)).toEqual(seed);
    expect(await inspectKeyhiveStorage(storageB, b.legacy)).toEqual({ kind: 'current' });
  });

  it('refuses to touch a device that is already on this build', async () => {
    const { legacy } = generation2();
    const storage = makeDriveStorage();
    await markKeyhiveFormat(storage);
    const kv = makeMemKv({ [KEYS.docIds]: [{ id: 'd1' }], [KEYS.userGroupId]: 'G' });
    const before = legacy.keys();
    await expect(resetKeyhiveState(storage, legacy, kv)).rejects.toThrow(/not from an older version/i);
    expect(legacy.keys()).toEqual(before);
    expect(await kv.get(KEYS.userGroupId)).toBe('G');
  });

  it('works without a kv store (the CalDAV bridge has none)', async () => {
    const { legacy } = generation2();
    const storage = makeDriveStorage();
    await resetKeyhiveState(storage, legacy);
    expect(await inspectKeyhiveStorage(storage, legacy)).toEqual({ kind: 'current' });
  });
});

describe('on a real data directory (the CLI and CalDAV hosts)', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'kh-format-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('detects, refuses, resets and then accepts a generation-2 directory', async () => {
    const secure = join(dir, 'secure');
    const legacy = legacyFsStorage(secure);
    const storage = makeDriveStorage();
    expect(await inspectKeyhiveStorage(storage, legacy)).toEqual({ kind: 'fresh' });

    // The directory as the old NodeFS storage adapter laid it out.
    const { profile } = generation2();
    for (const { key, data } of profile.devices.alice.storage) {
      const [first, ...rest] = key as string[];
      const file = join(secure, first.slice(0, 2), first.slice(2), ...rest);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, data);
    }

    expect(await inspectKeyhiveStorage(storage, legacy)).toEqual({ kind: 'legacy', generation: 2 });
    await expect(ensureKeyhiveStorageUsable(storage, legacy)).rejects.toBeInstanceOf(KeyhiveResetRequiredError);

    await resetKeyhiveState(storage, legacy);
    expect(await legacy.loadRange(['keyhive-db'])).toEqual([]);
    expect(await legacy.loadRange(['subduction-interceptor'])).toEqual([]);
    expect(await legacy.load(['active-key-pair-2'])).toBeDefined();
    expect(await legacy.load(LEGACY_FORMAT_MARKER_KEY)).toEqual(Uint8Array.of(2));
    expect((await legacy.loadRange([profile.docs.shared.docId])).length).toBeGreaterThan(0);
    await expect(ensureKeyhiveStorageUsable(storage, legacy)).resolves.toBeUndefined();
    // A second reader over the same directory (a process restart) agrees.
    expect(await inspectKeyhiveStorage(storage, legacyFsStorage(secure))).toEqual({ kind: 'current' });
  });
});
