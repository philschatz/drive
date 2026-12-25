/**
 * Tiered backup: export assembly, snapshot import identity handling, settings
 * seeding/merging, invalid-doc skipping, and the staging of a full restore.
 *
 * The harness mirrors tests/drive-settings.test.ts: in-memory kv + storage, a
 * fake DriveSettings handle + Automerge stub, and a stubbed
 * createKeyhiveDocHandle. The stub mints a fresh user-group on first use when
 * the device has none, standing in for keyhive's ensureUserGroup({create:true})
 * inside createKeyhiveDoc. What it stands in for is tested on the real stack in
 * tests/backup-real-engine.test.ts.
 */
import { DriveEngine } from '../src/shared/drive-engine';
import { KEYS, CACHE_PREFIX, PEER_LAST_SEEN_KEY } from '../src/shared/storage-keys';
import { serializeBackup, parseBackup, type BackupPayload } from '../src/shared/backup';
import { KEYHIVE_STORAGE_GENERATION } from '../src/shared/keyhive-format';
import { applyPendingRestore } from '../src/shared/full-restore';
import { makeDriveStorage, makeMemKv } from './support/mem-storage';

const ID = 'A'.repeat(43) + '=';   // valid keyhive user-group id
const ID2 = 'B'.repeat(43) + '=';
const DOC = '1'.repeat(48);        // valid automerge docId shape

/** Minimal Automerge stub: clone + change over plain objects, plus a marker
 * `save`/`load` round-trip for the lossless binary field and a trivial
 * `spans` for the Sentences export path. */
const Automerge = {
  clone: (d: any) => structuredClone(d),
  change: (d: any, fn: (x: any) => void) => { const c = structuredClone(d); fn(c); return c; },
  save: (d: any) => Uint8Array.from(JSON.stringify(d), (c: string) => c.charCodeAt(0)),
  load: (bytes: Uint8Array) => JSON.parse(String.fromCharCode(...bytes)),
  spans: (d: any, _path: (string | number)[]) => [{ type: 'text', value: d.content ?? '' }],
};

/** Plain-object handle stub: doc/change/on, no heads (never "seen"). */
function docHandle(doc: any, docId: string) {
  let state: any = structuredClone(doc);
  return {
    documentId: docId,
    doc: () => structuredClone(state),
    change: (fn: (d: any) => void) => { const c = structuredClone(state); fn(c); state = c; },
    on: () => {},
  };
}

type HarnessOpts = { userGroupId?: string | null; sharedSettings?: boolean };

function makeEngine(opts: HarnessOpts = {}) {
  const kvStore = makeMemKv();
  const kv = kvStore.map as Map<string, any>;
  const storage = makeDriveStorage();
  const emitted: any[] = [];
  const docHandles = new Map<string, any>();
  const group: { id: string | null } = { id: opts.userGroupId ?? null };

  // Shared-mode settings: a seeded handle the engine resolves directly.
  let settingsState: any = opts.sharedSettings
    ? { '@type': 'DriveSettings', friends: {}, deviceNames: {}, archivedDocIds: {} }
    : null;

  const engine = new DriveEngine({
    emit: (e: any) => emitted.push(e),
    storage,
    kv: kvStore,
    network: { sendOverlayFrame: () => {} },
  } as any);

  (engine as any).Automerge = Automerge;
  (engine as any).lastViewedHeads = {};
  (engine as any).settingsMode = opts.sharedSettings ? 'shared' : 'local';
  if (opts.sharedSettings) {
    (engine as any).driveSettingsHandle = {
      doc: () => settingsState,
      change: (fn: (d: any) => void) => { const c = structuredClone(settingsState); fn(c); settingsState = c; },
      on: () => {},
    };
    (engine as any).driveSettingsDocId = DOC;
  }
  (engine as any).khOps = { getUserGroupId: async () => group.id, getKnownFriends: async () => [] };
  // Creating the settings document needs a repo and the id mapping to be there.
  (engine as any).amDocIdFromBytes = () => DOC;
  (engine as any).repo = {};

  // getOrLoadHandle: export reads the handles seeded for the doc list.
  (engine as any).getOrLoadHandle = async (docId: string) => {
    const h = docHandles.get(docId);
    if (!h) throw new Error(`no handle for ${docId}`);
    return h;
  };

  // Stand-ins for createKeyhiveDocHandle (JSON) / createKeyhiveDocHandleFromBinary
  // (lossless binary): mint a user-group on first use when the device has none,
  // then return a plain handle wrapping the (rehydrated) doc.
  let nextImportDoc = 0;
  (engine as any).createKeyhiveDocHandle = async (initialJson: any) => {
    if (!group.id) group.id = 'G'.repeat(43) + '=';
    const docId = `imported-doc-${++nextImportDoc}`;
    const handle = docHandle(initialJson, docId);
    docHandles.set(docId, handle);
    return handle;
  };
  (engine as any).createKeyhiveDocHandleFromBinary = async (binary: Uint8Array) => {
    if (!group.id) group.id = 'G'.repeat(43) + '=';
    const docId = `imported-doc-${++nextImportDoc}`;
    const handle = docHandle(Automerge.load(binary), docId);
    docHandles.set(docId, handle);
    return handle;
  };

  return {
    engine: engine as any,
    kv,
    kvStore,
    storage,
    emitted,
    group,
    docHandles,
    settingsState: () => settingsState,
  };
}

/** A snapshot exported by THIS build (tagged with its keyhive generation). */
function snapshot(partial: Partial<BackupPayload>): BackupPayload {
  return {
    format: 'drive-backup', version: 1, kind: 'snapshot', exportedAt: new Date().toISOString(),
    keyhive: KEYHIVE_STORAGE_GENERATION, ...partial,
  };
}

/** A snapshot from before the keyhive reset: no generation tag at all. */
function preResetSnapshot(partial: Partial<BackupPayload>): BackupPayload {
  return { format: 'drive-backup', version: 1, kind: 'snapshot', exportedAt: new Date().toISOString(), ...partial };
}

describe('file format (serialize/parse)', () => {
  it('round-trips through JSON, base64-encoding binary chunks', () => {
    const payload: BackupPayload = {
      format: 'drive-backup', version: 1, kind: 'full', exportedAt: 'x',
      kv: [{ key: 'settings:debug', value: true }],
      storage: [{ key: 'keyhive/archive', data: new Uint8Array([1, 2, 250]) }],
    };
    const parsed = parseBackup(serializeBackup(payload));
    expect(parsed.kind).toBe('full');
    if (parsed.kind !== 'full') return;
    expect(parsed.payload.kv).toEqual([{ key: 'settings:debug', value: true }]);
    expect(parsed.payload.storage![0].data).toEqual(new Uint8Array([1, 2, 250]));
  });

  it('rejects a legacy v1/v2 metadata blob', () => {
    const legacy = JSON.stringify({ version: 2, docList: [{ id: DOC }], friendNames: { [ID]: 'Alice' } });
    expect(parseBackup(legacy).kind).toBe('invalid');
  });

  it('rejects non-JSON and unknown formats', () => {
    expect(parseBackup('not json').kind).toBe('invalid');
    expect(parseBackup('{"version":3,"docList":[]}').kind).toBe('invalid');
    expect(parseBackup('{}').kind).toBe('invalid');
  });
});

describe('exportBackup (tiers)', () => {
  it('assembles the snapshot tiers (docs + settings)', async () => {
    const { engine, kv, docHandles, settingsState } = makeEngine({ sharedSettings: true });
    kv.set(KEYS.docIds, [{ id: DOC, type: 'Calendar', name: 'Trip' }]);
    kv.set('cache:query:1', { result: 1 }); // disposable; irrelevant to snapshot export
    docHandles.set(DOC, docHandle({ '@type': 'Calendar', name: 'Trip', events: {} }, DOC));
    settingsState().friends[ID] = 'Alice';

    const payload = await engine.exportBackup(['docs', 'settings']);
    expect(payload.kind).toBe('snapshot');
    expect(payload.docs).toHaveLength(1);
    expect(payload.docs![0].bin).toBeInstanceOf(Uint8Array);
    expect(payload.docs![0].doc).toEqual({ '@type': 'Calendar', name: 'Trip', events: {} });
    expect(payload.docs![0].markdown).toBeUndefined();
    expect(payload.docs![0].metadata).toEqual({ type: 'Calendar', name: 'Trip' });
    expect(payload.settings!.friends).toEqual({ [ID]: 'Alice' });
    expect(payload.kv).toBeUndefined();
  });

  it('writes a Markdown rendering (not the JSON projection) for Sentences docs', async () => {
    const { engine, kv, docHandles } = makeEngine();
    kv.set(KEYS.docIds, [{ id: DOC, type: 'Sentences', name: 'Notes' }]);
    docHandles.set(DOC, docHandle({ '@type': 'Sentences', name: 'Notes', content: 'hello world' }, DOC));

    const payload = await engine.exportBackup(['docs']);
    expect(payload.docs).toHaveLength(1);
    expect(payload.docs![0].bin).toBeInstanceOf(Uint8Array);
    // The flat JSON projection would lose marks/block markers — carry Markdown.
    expect(payload.docs![0].markdown).toBe('hello world');
    expect(payload.docs![0].doc).toBeUndefined();
  });

  it('skips a doc that fails to load instead of aborting the export', async () => {
    const { engine, kv, docHandles } = makeEngine();
    kv.set(KEYS.docIds, [
      { id: DOC, type: 'TaskList', name: 'Broken' },
      { id: DOC + '2', type: 'TaskList', name: 'OK' },
    ]);
    // Only the second doc has a loadable handle.
    docHandles.set(DOC + '2', docHandle({ '@type': 'TaskList', name: 'OK', tasks: {} }, DOC + '2'));

    const payload = await engine.exportBackup(['docs']);
    expect(payload.docs).toHaveLength(1);
    expect(payload.docs![0].metadata!.name).toBe('OK');
  });

  it('full tier carries every kv pair + storage chunk but excludes cache:*', async () => {
    const { engine, kv, storage } = makeEngine();
    kv.set(KEYS.docIds, [{ id: DOC }]);
    kv.set('settings:debug-enable', true);
    kv.set('cache:query:1', { result: 1 });
    storage.entries.set('d1', new Uint8Array([1, 2, 3]));
    storage.entries.set('keyhive/archive', new Uint8Array([9]));

    const payload = await engine.exportBackup(['full']);
    expect(payload.kind).toBe('full');
    expect(payload.keyhive).toBe(KEYHIVE_STORAGE_GENERATION);
    const kvKeys = payload.kv!.map(e => e.key).sort();
    expect(kvKeys).toEqual([KEYS.docIds, 'settings:debug-enable']);
    expect(payload.storage).toHaveLength(2);
    expect(payload.storage!.find(c => c.key === 'keyhive/archive')!.data).toEqual(new Uint8Array([9]));
    // And it survives the file: a string key and its bytes.
    const parsed = parseBackup(serializeBackup(payload)) as any;
    expect(parsed.payload.storage.find((c: any) => c.key === 'd1').data).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('full tier leaves out when this device last saw its peers', async () => {
    // Last-seen times are this device's own observation: not synced, and not
    // something a backup carries to wherever it is restored.
    const { engine, kv } = makeEngine();
    kv.set(KEYS.docIds, [{ id: DOC }]);
    kv.set(PEER_LAST_SEEN_KEY, { [ID]: 1_700_000_000_000 });

    const payload = await engine.exportBackup(['full']);
    expect(payload.kv!.map(e => e.key)).toEqual([KEYS.docIds]);
    expect(serializeBackup(payload)).not.toContain('peer-last-seen');
  });
});

describe('importBackup (snapshot)', () => {
  const taskDocs: BackupPayload['docs'] = [
    { doc: { '@type': 'TaskList', name: 'Chores', tasks: {} }, metadata: { type: 'TaskList', name: 'Chores' } },
  ];

  it('fresh device: mints a user-group that administers the imported docs', async () => {
    const { engine, group, kv, docHandles } = makeEngine(); // no group yet
    const result = await engine.importBackup(snapshot({ docs: taskDocs }));
    expect(result.imported).toBe(1);
    expect(result.reload).toBe(true);
    expect(group.id).toBe('G'.repeat(43) + '=');
    const list = kv.get(KEYS.docIds);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ type: 'TaskList', name: 'Chores' });
    expect(docHandles.get(list[0].id).doc()).toEqual({ '@type': 'TaskList', name: 'Chores', tasks: {} });
  });

  it('device with a group: reuses the existing identity', async () => {
    const { engine, group, kv } = makeEngine({ userGroupId: ID });
    const result = await engine.importBackup(snapshot({ docs: taskDocs }));
    expect(result.imported).toBe(1);
    expect(group.id).toBe(ID); // unchanged
    expect(kv.get(KEYS.docIds)).toHaveLength(1);
  });

  it('skips schema-invalid docs and reports their names', async () => {
    const { engine } = makeEngine({ userGroupId: ID });
    const result = await engine.importBackup(snapshot({
      docs: [
        { doc: { '@type': 'Bogus', name: 'Bad' }, metadata: { name: 'Bad' } },
        { doc: null as any, metadata: { name: 'Null' } },
        { doc: { '@type': 'TaskList', name: 'Good', tasks: {} }, metadata: { name: 'Good' } },
      ],
    }));
    expect(result.imported).toBe(1);
    expect(result.skipped).toEqual(['Bad', 'Null']);
  });

  it('recreates a doc from its lossless binary, preferring it over doc', async () => {
    const { engine, docHandles } = makeEngine({ userGroupId: ID });
    const result = await engine.importBackup(snapshot({
      docs: [
        {
          // The stale JSON projection must be ignored when the binary is present.
          bin: Automerge.save({ '@type': 'TaskList', name: 'FromBin', tasks: {} }),
          doc: { '@type': 'TaskList', name: 'FromDoc', tasks: {} },
          metadata: { type: 'TaskList', name: 'FromBin' },
        },
      ],
    }));
    expect(result.imported).toBe(1);
    const saved = [...docHandles.values()][0].doc();
    expect(saved.name).toBe('FromBin');
  });

  it('restores a Sentences doc from its binary with content intact', async () => {
    const { engine, docHandles } = makeEngine({ userGroupId: ID });
    const result = await engine.importBackup(snapshot({
      docs: [
        {
          bin: Automerge.save({ '@type': 'Sentences', name: 'Notes', content: 'rich text' }),
          markdown: 'rich text',
          metadata: { type: 'Sentences', name: 'Notes' },
        },
      ],
    }));
    expect(result.imported).toBe(1);
    const saved = [...docHandles.values()][0].doc();
    expect(saved['@type']).toBe('Sentences');
    expect(saved.content).toBe('rich text');
  });

  it('skips a doc whose binary cannot be loaded, reporting its name', async () => {
    const { engine } = makeEngine({ userGroupId: ID });
    const result = await engine.importBackup(snapshot({
      docs: [
        { bin: new Uint8Array([1, 2, 3]), metadata: { name: 'Corrupt' } },
        { bin: Automerge.save({ '@type': 'TaskList', name: 'OK', tasks: {} }), metadata: { name: 'OK' } },
      ],
    }));
    expect(result.imported).toBe(1);
    expect(result.skipped).toEqual(['Corrupt']);
  });
});

describe('settings import', () => {
  it('merges into the synced doc when a user-group exists', async () => {
    const { engine, settingsState } = makeEngine({ userGroupId: ID, sharedSettings: true });
    await engine.importBackup(snapshot({
      settings: { friends: { [ID]: 'Alice' }, deviceNames: { [ID]: 'Laptop' } },
    }));
    expect(settingsState().friends[ID]).toBe('Alice');
    expect(settingsState().deviceNames[ID]).toBe('Laptop');
  });

  it('skips an invalid entry instead of failing the restore', async () => {
    const { engine, settingsState } = makeEngine({ userGroupId: ID, sharedSettings: true });
    await engine.importBackup(snapshot({ settings: { friends: { bad: 'x', [ID]: 'Alice' } } }));
    expect(settingsState().friends[ID]).toBe('Alice');
    expect(settingsState().friends['bad']).toBeUndefined();
  });

  it('device with a group but LOCAL settings: moves them into a fresh synced doc', async () => {
    const { engine, kv, group, docHandles } = makeEngine({ userGroupId: ID }); // settingsMode 'local'
    await engine.importBackup(snapshot({ settings: { friends: { [ID]: 'Alice' } } }));
    // The settings doc is created and the pointer becomes its docId string (SHARED).
    const pointer = kv.get(KEYS.driveSettings);
    expect(typeof pointer).toBe('string');
    expect(docHandles.get(pointer).doc().friends[ID]).toBe('Alice');
    expect(group.id).toBe(ID);
  });

  it('fresh device with no group: seeds the LOCAL blob without minting a group', async () => {
    const { engine, group, kv } = makeEngine();
    await engine.importBackup(snapshot({ settings: { friends: { [ID]: 'Alice' } } }));
    expect(group.id).toBeNull(); // settings alone never mints a group
    const blob = kv.get(KEYS.driveSettings);
    expect(blob?.['@type']).toBe('DriveSettings');
    expect(blob.friends[ID]).toBe('Alice');
  });
});

describe('a snapshot from another keyhive generation', () => {
  // A keyhive reset re-mints every user group and every document, so the ids a
  // pre-reset backup's friends and archive tombstones are keyed by name nothing
  // any more. Restoring them is worse than dropping them: a stale friend id is
  // offered in the share picker and named in the relay watch list, forever.
  const FRIENDS = { [ID]: 'Alice', [ID2]: 'Bob' };

  it('exports are tagged with this build\'s generation', async () => {
    const { engine, kv, docHandles } = makeEngine({ sharedSettings: true });
    kv.set(KEYS.docIds, [{ id: DOC, type: 'Calendar', name: 'Trip' }]);
    docHandles.set(DOC, docHandle({ '@type': 'Calendar', name: 'Trip', events: {} }, DOC));
    const payload = await engine.exportBackup(['docs', 'settings']);
    expect(payload.keyhive).toBe(KEYHIVE_STORAGE_GENERATION);
    expect((parseBackup(serializeBackup(payload)) as any).payload.keyhive).toBe(KEYHIVE_STORAGE_GENERATION);
  });

  it('restores documents and device names, but not friends or archive tombstones', async () => {
    const { engine, settingsState } = makeEngine({ userGroupId: ID, sharedSettings: true });
    const result = await engine.importBackup(preResetSnapshot({
      docs: [{ doc: { '@type': 'Calendar', name: 'Trip', events: {} }, metadata: { type: 'Calendar', name: 'Trip' } }],
      settings: {
        friends: FRIENDS,
        deviceNames: { [ID2]: 'Laptop' },
        archivedDocIds: { [DOC]: { grantSigs: ['sig'] } },
      },
    }));

    expect(result.imported).toBe(1);
    expect(result.skippedFriends).toBe(2);
    expect(settingsState().friends).toEqual({});
    expect(settingsState().archivedDocIds).toEqual({});
    // Device names are keyed by the device's own key, which a reset keeps.
    expect(settingsState().deviceNames[ID2]).toBe('Laptop');
  });

  it('a snapshot tagged with this generation restores everything', async () => {
    const { engine, settingsState } = makeEngine({ userGroupId: ID, sharedSettings: true });
    const result = await engine.importBackup(snapshot({
      settings: { friends: FRIENDS, archivedDocIds: { [DOC]: { grantSigs: ['sig'] } } },
    }));
    expect(result.skippedFriends).toBe(0);
    expect(settingsState().friends).toEqual(FRIENDS);
    expect(settingsState().archivedDocIds[DOC]).toEqual({ grantSigs: ['sig'] });
  });

  it('a snapshot tagged with an OLDER generation is treated like an untagged one', async () => {
    const { engine, settingsState } = makeEngine({ userGroupId: ID, sharedSettings: true });
    const result = await engine.importBackup({ ...preResetSnapshot({ settings: { friends: FRIENDS } }), keyhive: 1 });
    expect(result.skippedFriends).toBe(2);
    expect(settingsState().friends).toEqual({});
  });
});

describe('full restore (staged, applied at the next boot)', () => {
  // The backend owns the storage while the engine runs, so a full restore is
  // put beside the live data and applied by the boot after the reload
  // (src/shared/full-restore.ts; the real boot is in backup-real-engine.test.ts).
  const exported = async () => {
    const source = makeEngine({ sharedSettings: true });
    source.kv.set(KEYS.docIds, [{ id: DOC, type: 'TaskList', name: 'Chores' }]);
    source.kv.set('settings:debug-enable', true);
    source.kv.set('cache:stale', 1);
    source.storage.entries.set('a-chunk', new Uint8Array([7, 8]));
    source.storage.entries.set('keyhive/archive', new Uint8Array([1]));
    const payload = await source.engine.exportBackup(['full']);
    payload.kv!.push({ key: PEER_LAST_SEEN_KEY, value: { [ID]: 1_700_000_000_000 } });
    // Through the file, as a restore gets it.
    return (parseBackup(serializeBackup(payload)) as any).payload as BackupPayload;
  };

  /** A device that already has its own data, which the restore is to replace. */
  const device = () => {
    const target = makeEngine();
    target.kv.set('data:existing', 'should be wiped');
    target.storage.entries.set('old-chunk', new Uint8Array([9]));
    return target;
  };

  it('changes nothing the running engine is using', async () => {
    const target = device();
    const result = await target.engine.importBackup(await exported());
    expect(result).toEqual({ imported: 0, skipped: [], reload: true, skippedFriends: 0 });

    expect(target.kv.get('data:existing')).toBe('should be wiped');
    expect(target.kv.has(KEYS.docIds)).toBe(false);
    expect(target.storage.entries.get('old-chunk')).toEqual(new Uint8Array([9]));
    expect(target.storage.entries.has('a-chunk')).toBe(false);
    expect(target.storage.entries.has('keyhive/archive')).toBe(false);
  });

  it('replaces storage and kv wholesale at the next boot', async () => {
    const target = device();
    await target.engine.importBackup(await exported());

    expect(await applyPendingRestore(target.storage, target.kvStore as any)).toBe(true);

    expect(target.kv.get(KEYS.docIds)).toEqual([{ id: DOC, type: 'TaskList', name: 'Chores' }]);
    expect(target.kv.get('settings:debug-enable')).toBe(true);
    expect(target.kv.has('cache:stale')).toBe(false);
    expect(target.kv.has('data:existing')).toBe(false);
    // Nor does a restore bring in last-seen times, even from a file that names them.
    expect(target.kv.has(PEER_LAST_SEEN_KEY)).toBe(false);
    expect(target.storage.keys()).toEqual(['a-chunk', 'keyhive/archive']);
    expect(target.storage.entries.get('a-chunk')).toEqual(new Uint8Array([7, 8]));
    expect(target.storage.entries.get('keyhive/archive')).toEqual(new Uint8Array([1]));

    // Once only.
    expect(await applyPendingRestore(target.storage, target.kvStore as any)).toBe(false);
  });

  it('a backup taken while a restore is waiting does not carry the waiting one', async () => {
    const target = device();
    await target.engine.importBackup(await exported());
    const again = await target.engine.exportBackup(['full']);
    expect(again.storage!.map((c: any) => c.key)).toEqual(['old-chunk']);
  });

  it('ignores storage entries that are not a key and bytes', async () => {
    const target = device();
    const payload = await exported();
    (payload.storage as any[]).push({ key: ['an', 'array'], data: new Uint8Array([1]) }, { key: 'no-bytes' }, null);
    await target.engine.importBackup(payload);
    await applyPendingRestore(target.storage, target.kvStore as any);
    expect(target.storage.keys()).toEqual(['a-chunk', 'keyhive/archive']);
  });
});
