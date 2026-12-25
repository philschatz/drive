/**
 * What this build makes of a profile stored by an earlier keyhive.
 *
 * keyhive is pre-1.0 and changes its stored and wire formats between releases.
 * tests/fixtures/keyhive-<version>.json is what three real devices stored
 * under that version (how it was made: tests/support/keyhive-profile.ts).
 * There are two things a later version can owe such a profile:
 *
 *   - **The same storage generation** (src/shared/keyhive-format.ts): it must
 *     keep working. Each test boots the current stack on the profile — the
 *     real keyhive, backend and Repo — and carries on. `PROFILES` lists those
 *     versions; the same tests also run on a profile captured from the
 *     installed version on the spot, so that a device booting on what it
 *     stored itself is always covered, and the capture is known to work when
 *     the next bump needs it.
 *   - **An earlier generation** (`EARLIER`): it cannot be read, and it must be
 *     recognised before anything is started on the device, left byte for byte
 *     as it was, and left behind by a reset that keeps the device's identity.
 *
 * Before a keyhive bump, capture the version being left, unless its fixture is
 * already there (0.11.0's is):
 *
 *   CAPTURE_KEYHIVE_PROFILE=1 npx jest tests/keyhive-compat.test.ts
 *
 * then bump, and add that version to PROFILES — or, if the new keyhive cannot
 * read it, to EARLIER, with a new storage generation.
 */
import {
  startRecordingRelay, startPeer, befriend, shareDoc, openDoc, waitFor,
  type RecordingRelay, type HarnessPeer,
} from './support/two-peer-harness';
import {
  captureKeyhiveProfile, writeKeyhiveProfile, loadKeyhiveProfile, seedDevice, seedLegacyDevice, installedKeyhiveVersion,
  type KeyhiveProfile,
} from './support/keyhive-profile';
import { initKeyhiveWasm } from '@automerge/automerge-repo-keyhive';
import { inspectKeyhiveStorage, resetKeyhiveState, KeyhiveResetRequiredError } from '../src/shared/keyhive-format';
import { loadDocFromStorage } from '../src/shared/legacy-backup';
import { makeDriveStorage } from './support/mem-storage';

initKeyhiveWasm();

jest.setTimeout(300_000);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const headsOf = (peer: HarnessPeer, handle: any): string[] => [...peer.kr.Automerge.getHeads(handle.doc())].sort();

/** Versions of keyhive whose stored profiles this build must open: the ones of its own storage generation. */
// '0.11.0' goes here at the next bump: its fixture is captured already, and
// while 0.11.0 is the installed version the capture on the spot covers it.
const PROFILES: string[] = [];
/** The installed version, captured when the suite runs. */
const INSTALLED = 'this version';
/** Versions whose stored profiles are of an earlier storage generation (2). */
const EARLIER = ['0.8.0', '0.9.0'];

const capturing = !!process.env.CAPTURE_KEYHIVE_PROFILE;

(capturing ? describe : describe.skip)('capture', () => {
  it('stores a profile written by the installed keyhive', async () => {
    const profile = await captureKeyhiveProfile();
    const path = writeKeyhiveProfile(profile);
    process.stdout.write(`\nwrote ${path} (keyhive ${profile.keyhive})\n`);
    expect(profile.docs.shared.content.log).toHaveLength(19);
  });
});

(capturing ? describe.skip : describe).each([...PROFILES, INSTALLED])('a profile stored by keyhive %s', (version) => {
  let profile: KeyhiveProfile;
  let relay: RecordingRelay;
  let alice: HarnessPeer;
  let laptop: HarnessPeer | undefined;
  let bob: HarnessPeer | undefined;
  let carol: HarnessPeer | undefined;

  beforeAll(async () => {
    profile = version === INSTALLED ? await captureKeyhiveProfile() : loadKeyhiveProfile(version);
    relay = await startRecordingRelay();
  });

  afterAll(async () => {
    for (const peer of [alice, laptop, bob, carol]) await peer?.close();
    await relay?.close();
  });

  it('was stored by the version it is filed under', () => {
    if (version === INSTALLED) {
      expect(profile.keyhive).toBe(installedKeyhiveVersion());
    } else {
      // Not the one installed, or this proves nothing.
      expect(profile.keyhive).toBe(version);
      expect(installedKeyhiveVersion()).not.toBe(version);
    }
  });

  it('can decode every stored commit (the format of ciphertext has not changed)', async () => {
    // The quick form of what the tests below show end to end: keyhive 0.10
    // moved ciphertext to a new version and stopped decoding the old one, which
    // showed only as a document that never loaded for a member added later.
    const { Encrypted } = await import('@keyhive/keyhive/slim');
    const blobs = profile.devices.alice.storage.filter((c) => /\/commits\/blob\/[^/]+$/.test(c.key as string));
    expect(blobs.length).toBeGreaterThan(20);
    for (const blob of blobs) expect(() => Encrypted.fromBytes(blob.data).free()).not.toThrow();
  });

  it('is of the current storage generation, and boots', async () => {
    const seed = seedDevice(profile.devices.alice);
    expect(await inspectKeyhiveStorage(seed.storage)).toEqual({ kind: 'current' });

    alice = await startPeer('alice', relay.url, { profile: seed });
    const identity = await alice.kr.khOps.getIdentity();
    expect(identity.agentId).toBe(profile.devices.alice.agentId);
    expect(alice.groupId).toBe(profile.devices.alice.groupId);
  });

  it('still knows its devices, its friend and who is in each document', async () => {
    const devices = await alice.kr.khOps.listGroupDevices();
    expect(devices.map((d) => d.agentId).sort()).toEqual([profile.devices.alice.agentId, profile.devices.laptop.agentId].sort());
    expect(devices.find((d) => d.isMe)).toMatchObject({ agentId: profile.devices.alice.agentId, role: 'admin', isFounder: true });
    expect(devices.find((d) => !d.isMe)?.role).not.toBeNull();

    const groupsIn = async (khDocId: string) =>
      (await alice.kr.khOps.getDocMembers(khDocId)).filter((m) => m.type === 'group').map((m) => m.agentId).sort();
    const { alice: a, bob: b } = profile.devices;
    expect(await groupsIn(profile.docs.shared.khDocId)).toEqual([a.groupId, b.groupId].sort());
    expect(await groupsIn(profile.docs.removed.khDocId)).toEqual([a.groupId]);
    expect(await alice.kr.khOps.getMyAccess(profile.docs.shared.khDocId)).toBe('Admin');

    const related = await alice.kr.relations.get();
    expect([...related.keys()].sort()).toEqual(expect.arrayContaining([profile.devices.laptop.agentId, b.agentId]));
  });

  it('opens its documents as they were left', async () => {
    for (const doc of [profile.docs.shared, profile.docs.removed]) {
      const handle = await openDoc(alice, doc.docId);
      expect(plain(handle.doc())).toEqual(doc.content);
      expect(headsOf(alice, handle)).toEqual(doc.heads);
    }
  });

  it('carries on with the other devices, each booted on its own stored profile', async () => {
    laptop = await startPeer('laptop', relay.url, { profile: seedDevice(profile.devices.laptop) });
    bob = await startPeer('bob', relay.url, { profile: seedDevice(profile.devices.bob) });
    alice.watch([bob.groupId]);
    bob.watch([alice.groupId]);
    laptop.watch([]);
    await waitFor(
      () => [laptop!.peerId, bob!.peerId].every((id) => alice.connectedPeerIds().includes(id)),
      'alice to be connected to her laptop and to bob',
    );

    const shared = profile.docs.shared;
    const alices = await openDoc(alice, shared.docId);
    const bobs = await openDoc(bob, shared.docId);
    const laptops = await openDoc(laptop, shared.docId);
    expect(plain(bobs.doc())).toEqual(shared.content);
    expect(plain(laptops.doc())).toEqual(shared.content);

    // Each writes; each write is encrypted by this keyhive from the stored key state
    // and has to open on the other two.
    alices.change((d: any) => { d.log.push('alice after the upgrade'); });
    await waitFor(() => bobs.doc().log.includes('alice after the upgrade') && laptops.doc().log.includes('alice after the upgrade'), 'alice\'s change to reach both');
    bobs.change((d: any) => { d.log.push('bob after the upgrade'); });
    await waitFor(() => alices.doc().log.includes('bob after the upgrade') && laptops.doc().log.includes('bob after the upgrade'), 'bob\'s change to reach both');
    laptops.change((d: any) => { d.log.push('laptop after the upgrade'); });
    await waitFor(() => alices.doc().log.includes('laptop after the upgrade') && bobs.doc().log.includes('laptop after the upgrade'), 'the laptop\'s change to reach both');
    expect(alices.doc().log).toHaveLength(shared.content.log.length + 3);
  });

  it('keeps a removed member removed', async () => {
    const removed = profile.docs.removed;
    const alices = await openDoc(alice, removed.docId);
    alices.change((d: any) => { d.log.push('alice, after the upgrade'); });

    // What bob holds of the document is ciphertext, and it opens only for a
    // member: once he has been removed, his own stored copy does not load.
    const bobs = bob!.kr.repo.query(removed.docId);
    await sleep(2_500);
    expect(bobs.state().status).not.toBe('ready');
    expect(await bob!.kr.khOps.getMyAccess(removed.khDocId)).toBeNull();
    expect(await alice.kr.khOps.getMyAccess(removed.khDocId)).toBe('Admin');
    expect(plain(alices.doc()).log).toEqual([...removed.content.log, 'alice, after the upgrade']);
  });

  it('gives a member added now the whole history, from ciphertext that keyhive stored', async () => {
    // carol has never seen this document. What reaches her is the sync store —
    // commits encrypted under the old version, with the keys chained from one
    // to the next — so every one of them has to open on this version.
    carol = await startPeer('carol', relay.url);
    await carol.kr.khOps.receiveContactCard(await alice.kr.khOps.getContactCard());
    await alice.kr.khOps.receiveContactCard(await carol.kr.khOps.getContactCard());
    alice.watch([bob!.groupId, carol.groupId]);
    carol.watch([alice.groupId]);
    await waitFor(() => alice.connectedPeerIds().includes(carol!.peerId), 'alice and carol to be connected');

    const shared = profile.docs.shared;
    // What the Sharing page does on opening a document after a reload.
    await alice.kr.khOps.registerSharingGroup(shared.khDocId);
    await shareDoc(alice, carol, shared.khDocId);
    const alices = await openDoc(alice, shared.docId);
    const carols = await openDoc(carol, shared.docId);
    await waitFor(() => headsOf(carol!, carols).join() === headsOf(alice, alices).join(), 'carol to have every change');
    expect(plain(carols.doc())).toEqual(plain(alices.doc()));
    expect(carols.doc().log.slice(0, shared.content.log.length)).toEqual(shared.content.log);
  });

  it('boots again on what this version stored', async () => {
    const before = {
      shared: plain((await openDoc(alice, profile.docs.shared.docId)).doc()),
      devices: (await alice.kr.khOps.listGroupDevices()).map((d) => d.agentId).sort(),
    };
    await sleep(1_500); // let the last changes be saved
    await alice.close();
    alice = await startPeer('alice', relay.url, { reloadOf: alice });

    expect(await inspectKeyhiveStorage(alice.storage)).toEqual({ kind: 'current' });
    expect((await alice.kr.khOps.getIdentity()).agentId).toBe(profile.devices.alice.agentId);
    expect((await alice.kr.khOps.listGroupDevices()).map((d) => d.agentId).sort()).toEqual(before.devices);
    expect(plain((await openDoc(alice, profile.docs.shared.docId)).doc())).toEqual(before.shared);

    // And it still writes for the others.
    alice.watch([bob!.groupId, carol!.groupId]);
    await waitFor(() => alice.connectedPeerIds().includes(bob!.peerId), 'the reloaded alice to be connected to bob');
    const alices = await openDoc(alice, profile.docs.shared.docId);
    const bobs = await openDoc(bob!, profile.docs.shared.docId);
    alices.change((d: any) => { d.log.push('alice after a reload'); });
    await waitFor(() => bobs.doc().log.includes('alice after a reload'), 'bob to have the reloaded alice\'s change');
  });
});

describe.each(EARLIER)('a profile stored by keyhive %s, an earlier storage generation', (version) => {
  let profile: KeyhiveProfile;
  let relay: RecordingRelay;
  let alice: HarnessPeer | undefined;

  beforeAll(async () => {
    profile = loadKeyhiveProfile(version);
    relay = await startRecordingRelay();
  });

  afterAll(async () => {
    await alice?.close();
    await relay?.close();
  });

  it('cannot be read by this keyhive (why it is another generation)', async () => {
    const { Archive } = await import('@keyhive/keyhive/slim');
    const archives = profile.devices.alice.storage.filter((c) => c.key[0] === 'keyhive-db' && c.key[1] === '/archives/');
    expect(archives.length).toBeGreaterThan(0);
    for (const archive of archives) expect(() => new Archive(archive.data)).toThrow();
  });

  it('is recognised before anything is started, and nothing of it is touched', async () => {
    const { storage: legacy } = seedLegacyDevice(profile.devices.alice);
    const storage = makeDriveStorage();
    const before = legacy.keys();

    const err = await startPeer('alice', relay.url, { profile: { storage }, legacyStorage: legacy }).catch((e) => e);

    expect(err).toBeInstanceOf(KeyhiveResetRequiredError);
    expect((err as KeyhiveResetRequiredError).generation).toBe(2);
    expect(legacy.keys()).toEqual(before);
    // Not even a device key: a boot that got as far as making one would be a second identity.
    expect(storage.keys()).toEqual([]);
  });

  it('after the reset the device boots as the same device, with nothing else carried over', async () => {
    const { storage: legacy } = seedLegacyDevice(profile.devices.alice);
    const storage = makeDriveStorage();
    await resetKeyhiveState(storage, legacy);

    alice = await startPeer('alice', relay.url, { profile: { storage }, legacyStorage: legacy });

    // The same device key, so the same agentId: what device names are keyed by,
    // and what the user's other devices know this one as.
    expect((await alice.kr.khOps.getIdentity()).agentId).toBe(profile.devices.alice.agentId);
    // Its group, its devices, its friend and its documents were keyhive state, which is gone.
    expect(alice.groupId).not.toBe(profile.devices.alice.groupId);
    expect((await alice.kr.khOps.listGroupDevices()).map((d) => d.agentId)).toEqual([profile.devices.alice.agentId]);
    expect((await alice.kr.khOps.enumerateUserDocs()).reachableKhIds).toEqual([]);
  });

  it('still has every document\'s content in the old storage, to come back as a new document', async () => {
    const { storage: legacy } = seedLegacyDevice(profile.devices.alice);
    await resetKeyhiveState(makeDriveStorage(), legacy);

    for (const doc of [profile.docs.shared, profile.docs.removed]) {
      const old = await loadDocFromStorage(legacy, alice!.kr.Automerge, doc.docId);
      expect(plain(old)).toEqual(doc.content);

      // What the import does with it (engine: createKeyhiveDocHandleFromBinary):
      // an old document has no signatures, so it cannot be imported as it is…
      await expect(alice!.kr.importDocument(alice!.kr.Automerge.save(old))).rejects.toThrow();
      // …and comes back by content, under a new id.
      const restored = await alice!.kr.createDocument(plain(old));
      expect(plain(restored.doc())).toEqual(doc.content);
      expect(restored.documentId).not.toBe(doc.docId);
    }
  });
});
