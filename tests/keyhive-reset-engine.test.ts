/**
 * The engine on a device that still holds an earlier build's state: it must
 * start nothing on it, must not report ready or a generic failure, and must
 * still serve the two requests the reset screen needs — and nothing else. Then
 * the reset itself, the boot after it, and the old documents coming back.
 *
 * Everything here is real (tests/support/real-engine.ts): the engine, keyhive,
 * the backend and the Repo. The old state is what real devices stored — a
 * keyhive 0.9.0 profile (storage generation 2) and an alpha.58 one
 * (generation 1).
 */
import { inspectKeyhiveStorage } from '../src/shared/keyhive-format';
import { DEVICE_KEY_STORAGE_KEY } from '../src/shared/drive-storage';
import { KEYS } from '../src/shared/storage-keys';
import { makeDriveStorage, makeMemStorage, makeMemKv } from './support/mem-storage';
import { seedLegacyProfile } from './support/legacy-fixture';
import { loadKeyhiveProfile, seedLegacyDevice } from './support/keyhive-profile';
import { boot, stop, stopAll, newDevice, type Device } from './support/real-engine';
import { captureConsole } from './support/console';

jest.setTimeout(60_000);

afterEach(async () => { await stopAll(); });

/** alice of the keyhive 0.9.0 profile, as her browser held her: generation 2. */
function generation2() {
  const profile = loadKeyhiveProfile('0.9.0');
  const { storage: legacy, groupId } = seedLegacyDevice(profile.devices.alice);
  const docs = [
    { id: profile.docs.shared.docId, type: 'TaskList', name: 'Shared' },
    { id: profile.docs.removed.docId, type: 'TaskList', name: 'Bob was removed' },
  ];
  const kv = makeMemKv({
    [KEYS.userGroupId]: groupId,
    [KEYS.docIds]: docs,
    [KEYS.driveSettings]: {
      '@type': 'DriveSettings',
      friends: { [profile.devices.bob.groupId]: 'Bob' },
      deviceNames: { [profile.devices.alice.agentId]: 'Phone', [profile.devices.laptop.agentId]: 'Laptop' },
      archivedDocIds: {},
    },
  });
  const device: Device & { legacy: ReturnType<typeof makeMemStorage> } = { storage: makeDriveStorage(), legacy, kv };
  return { profile, device, docs };
}

const hexOf = (store: Map<string, { data: Uint8Array }>) =>
  new Map([...store].map(([k, v]) => [k, Buffer.from(v.data).toString('hex')]));

describe('engine boot on a device with an earlier build\'s state', () => {
  it('announces reset-required and nothing else', async () => {
    const { device } = generation2();
    const h = await boot(device);

    expect(h.emitted.find((e) => e.type === 'reset-required')).toEqual({
      type: 'reset-required', reason: 'storage generation 2', docCount: 2,
    });
    for (const t of ['ready', 'kh-ready', 'kh-error', 'error', 'data-warning']) expect(h.types()).not.toContain(t);
  });

  it('recognises the generation before it as well', async () => {
    const { storage: legacy, kv } = seedLegacyProfile();
    const h = await boot({ storage: makeDriveStorage(), legacy, kv });
    expect(h.emitted.find((e) => e.type === 'reset-required')).toEqual({
      type: 'reset-required', reason: 'storage generation 1', docCount: 3,
    });
  });

  it('leaves every stored byte untouched, and starts nothing of its own', async () => {
    const { device } = generation2();
    const before = hexOf(device.legacy.store);
    const kvBefore = JSON.stringify(await device.kv.entries());

    const h = await boot(device);
    await h.request({ type: 'export-legacy-backup' });

    expect(hexOf(device.legacy.store)).toEqual(before);
    expect(JSON.stringify(await device.kv.entries())).toBe(kvBefore);
    // Not even a device key: that would be a second identity for this device.
    expect(device.storage.keys()).toEqual([]);
  });

  it('answers every ordinary request with an error instead of hanging or touching a null repo', async () => {
    const h = await boot(generation2().device);

    for (const msg of [
      { type: 'create-doc', initialJson: { '@type': 'Calendar', name: 'x', events: {} } },
      { type: 'get-doc-list' },
      { type: 'export-backup', tiers: ['docs'] },
      { type: 'import-backup', payload: { format: 'drive-backup', version: 1, kind: 'snapshot', exportedAt: '', docs: [] } },
    ]) {
      const res = await h.request(msg);
      expect(res.error).toMatch(/reset/i);
    }
    // Fire-and-forget messages (no id) are dropped without a throw.
    await expect(h.engine.handleMessage({ type: 'set-presence', docId: 'd', state: {} } as any)).resolves.toBeUndefined();
  });

  it('exports the documents and settings without keyhive', async () => {
    const { profile, device } = generation2();
    const h = await boot(device);
    const res = await h.request({ type: 'export-legacy-backup' });

    expect(res.error).toBeUndefined();
    expect(res.result.unreadable).toEqual([]);
    expect(res.result.payload.docs.map((d: any) => d.metadata.name).sort()).toEqual(['Bob was removed', 'Shared']);
    expect(res.result.payload.docs.find((d: any) => d.metadata.name === 'Shared').doc).toEqual(profile.docs.shared.content);
    expect(res.result.payload.settings.friends).toEqual({ [profile.devices.bob.groupId]: 'Bob' });
    // Untagged: its friends are named by ids the reset is about to retire.
    expect(res.result.payload.keyhive).toBeUndefined();
  });

  it('resets on request: old keyhive state gone, documents and the device key kept', async () => {
    const { device, docs } = generation2();
    const h = await boot(device);
    const res = await h.request({ type: 'reset-keyhive' });

    expect(res.error).toBeUndefined();
    const left = device.legacy.keys();
    expect(left.some((k) => k.startsWith('keyhive-db'))).toBe(false);
    expect(left).toContain('active-key-pair-2');
    for (const { id } of docs) expect(left.some((k) => k.startsWith(`${id}|`))).toBe(true);
    expect(await device.kv.get(KEYS.userGroupId)).toBeNull();
    expect(await device.kv.get(KEYS.docIds)).toEqual([]);
    expect(device.storage.entries.get(DEVICE_KEY_STORAGE_KEY)).toHaveLength(32);
    expect(await inspectKeyhiveStorage(device.storage, device.legacy)).toEqual({ kind: 'current' });
  });
});

describe('after the reset', () => {
  /** A device that reset on its previous boot. */
  async function resetDevice() {
    const world = generation2();
    const first = await boot(world.device);
    await first.ask({ type: 'reset-keyhive' });
    await stop(first);
    return world;
  }

  it('boots, as the same device, with an empty home list', async () => {
    const { profile, device } = await resetDevice();
    const h = await boot(device);

    expect(h.types()).not.toContain('reset-required');
    expect(h.types()).toContain('ready');
    expect((await h.ask({ type: 'kh-get-identity' })).agentId).toBe(profile.devices.alice.agentId);
    expect(await h.ask({ type: 'get-doc-list' })).toEqual([]);
    // The names of this user's devices are keyed by agentId, and so still fit.
    const settings = await device.kv.get<any>(KEYS.driveSettings);
    expect(settings.deviceNames[profile.devices.alice.agentId]).toBe('Phone');
    expect(settings.friends).toEqual({});
  });

  it('still exports the pre-upgrade documents, from the record the reset left', async () => {
    const { device } = await resetDevice();
    const h = await boot(device);

    const info = await h.ask({ type: 'get-pre-reset-info' });
    expect(info).toMatchObject({ docCount: 2 });
    expect(typeof info.resetAt).toBe('string');

    const exported = await h.ask({ type: 'export-legacy-backup' });
    expect(exported.payload.docs).toHaveLength(2);
    expect(exported.unreadable).toEqual([]);
  });

  it('brings the old documents back as new documents with the same content', async () => {
    // The alpha.58 profile: three documents of real types, one of them rich
    // text, and the export its own build made of them to compare against.
    const { fx, storage: legacy, kv } = seedLegacyProfile();
    const device = { storage: makeDriveStorage(), legacy, kv };
    const first = await boot(device);
    await first.ask({ type: 'reset-keyhive' });
    await stop(first);

    const h = await boot(device);
    const { payload } = await h.ask({ type: 'export-legacy-backup' });
    const result = await h.ask({ type: 'import-backup', payload });

    expect(result).toMatchObject({ imported: 3, skipped: [] });
    // The friends named in the old settings are not restored: their group ids are from before the reset.
    expect(result.skippedFriends).toBe(2);
    const list: { id: string; type?: string; name?: string }[] = await h.ask({ type: 'get-doc-list' });
    expect(list.map((d) => d.name).sort()).toEqual(['Chores', 'Notes', 'Trip']);
    for (const oldId of Object.values(fx.docs)) expect(list.map((d) => d.id)).not.toContain(oldId);

    // Each document reads as the old build's own export of it did.
    const exportedBy = (name: string) => fx.snapshot.docs.find((d) => d.metadata?.name === name)!;
    for (const name of ['Chores', 'Trip']) {
      expect(await h.engine.getDocJson(list.find((d) => d.name === name)!.id)).toEqual(exportedBy(name).doc);
    }
    // Rich text keeps its marks and blocks, not just its characters.
    const notes = list.find((d) => d.name === 'Notes')!;
    const again = await h.ask({ type: 'export-backup', tiers: ['docs'] });
    expect(again.docs.find((d: any) => d.metadata?.name === 'Notes').markdown).toBe(exportedBy('Notes').markdown);

    // And they are this device's documents now: still there after a reload.
    await stop(h);
    const reloaded = await boot(device);
    expect((await reloaded.ask({ type: 'get-doc-list' })).map((d: any) => d.id).sort()).toEqual(list.map((d) => d.id).sort());
    expect((await reloaded.engine.getDocJson(notes.id))['@type']).toBe('Sentences');
    expect(await reloaded.engine.getDocJson(list.find((d) => d.name === 'Trip')!.id)).toEqual(exportedBy('Trip').doc);
  });

  it('refuses a second reset: there is nothing old left to reset', async () => {
    const { device } = await resetDevice();
    const h = await boot(device);
    const errors = captureConsole(['error']);
    const res = await h.request({ type: 'reset-keyhive' });
    expect(res.error).toMatch(/no reset is needed/i);
    expect(errors.messages().join('\n')).toMatch(/reset-keyhive failed.*no reset is needed/i);
    errors.restore();
    expect(await device.kv.get(KEYS.preResetState)).not.toBeNull();
    expect(h.types()).toContain('ready');
  });
});

describe('a device whose earlier state holds nothing to keep', () => {
  it('is reset without asking, and boots', async () => {
    // An install that was opened once and never used: old keyhive state, but no
    // documents, no user group and no friends.
    const { storage: legacy } = seedLegacyDevice(loadKeyhiveProfile('0.9.0').devices.alice);
    const device = { storage: makeDriveStorage(), legacy, kv: makeMemKv() };

    const h = await boot(device);

    expect(h.types()).not.toContain('reset-required');
    expect(h.types()).toContain('ready');
    expect(legacy.keys().some((k) => k.startsWith('keyhive-db'))).toBe(false);
    expect(await inspectKeyhiveStorage(device.storage, legacy)).toEqual({ kind: 'current' });
  });

  it('is asked about when there is a home list, even with nothing else', async () => {
    const { storage: legacy } = seedLegacyDevice(loadKeyhiveProfile('0.9.0').devices.alice);
    const kv = makeMemKv({ [KEYS.docIds]: [{ id: 'anything' }] });
    const h = await boot({ storage: makeDriveStorage(), legacy, kv });
    expect(h.types()).toContain('reset-required');
  });
});

describe('a device that never needed a reset', () => {
  it('has no pre-reset record and nothing to export', async () => {
    const h = await boot(newDevice({ legacy: makeMemStorage() }));
    expect(h.types()).toContain('ready');
    expect(await h.ask({ type: 'get-pre-reset-info' })).toBeNull();
    const errors = captureConsole(['error']);
    expect((await h.request({ type: 'export-legacy-backup' })).error).toMatch(/nothing to export/i);
    expect(errors.messages().join('\n')).toMatch(/export-legacy-backup failed.*nothing to export/i);
    errors.restore();
  });
});
