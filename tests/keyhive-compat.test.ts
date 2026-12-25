/**
 * A profile written by the keyhive this app shipped before must keep working
 * on the keyhive it ships now.
 *
 * keyhive is pre-1.0 and changes its stored and wire formats between releases.
 * When it cannot read what the previous release wrote, that is a new storage
 * generation and a reset on every device (src/shared/keyhive-format.ts). When
 * it is meant to, this is the check: tests/fixtures/keyhive-<version>.json is
 * what three real devices stored under that version (how it was made:
 * tests/support/keyhive-profile.ts), and each test boots the current stack on
 * it — the real keyhive, bridge and Repo — and carries on.
 *
 * Before the next keyhive bump, capture the version being left:
 *
 *   CAPTURE_KEYHIVE_PROFILE=1 npx jest tests/keyhive-compat.test.ts
 *
 * then bump, and add that version to PROFILES below.
 */
import {
  startRecordingRelay, startPeer, befriend, shareDoc, openDoc, waitFor,
  type RecordingRelay, type HarnessPeer,
} from './support/two-peer-harness';
import {
  captureKeyhiveProfile, writeKeyhiveProfile, loadKeyhiveProfile, seedDevice, installedKeyhiveVersion,
  type KeyhiveProfile,
} from './support/keyhive-profile';
import { initKeyhiveWasm } from '@automerge/automerge-repo-keyhive';
import { inspectKeyhiveStorage } from '../src/shared/keyhive-format';

initKeyhiveWasm();

jest.setTimeout(300_000);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const headsOf = (peer: HarnessPeer, handle: any): string[] => [...peer.kr.Automerge.getHeads(handle.doc())].sort();

/** Versions of keyhive whose stored profiles this build must open. */
const PROFILES = ['0.8.0'];

const capturing = !!process.env.CAPTURE_KEYHIVE_PROFILE;

(capturing ? describe : describe.skip)('capture', () => {
  it('stores a profile written by the installed keyhive', async () => {
    const profile = await captureKeyhiveProfile();
    const path = writeKeyhiveProfile(profile);
    process.stdout.write(`\nwrote ${path} (keyhive ${profile.keyhive})\n`);
    expect(profile.docs.shared.content.log).toHaveLength(19);
  });
});

(capturing ? describe.skip : describe).each(PROFILES)('a profile stored by keyhive %s', (version) => {
  let profile: KeyhiveProfile;
  let relay: RecordingRelay;
  let alice: HarnessPeer;
  let laptop: HarnessPeer | undefined;
  let bob: HarnessPeer | undefined;
  let carol: HarnessPeer | undefined;

  beforeAll(async () => {
    profile = loadKeyhiveProfile(version);
    relay = await startRecordingRelay();
  });

  afterAll(async () => {
    for (const peer of [alice, laptop, bob, carol]) await peer?.close();
    await relay?.close();
  });

  it('is not the version installed (else this proves nothing)', () => {
    expect(profile.keyhive).toBe(version);
    expect(installedKeyhiveVersion()).not.toBe(version);
  });

  it('can decode every stored commit (the format of ciphertext has not changed)', async () => {
    // The quick form of what the tests below show end to end: keyhive 0.10
    // moved ciphertext to a new version and stopped decoding the old one, which
    // showed only as a document that never loaded for a member added later.
    const { Encrypted } = await import('@keyhive/keyhive/slim');
    const blobs = profile.devices.alice.storage.filter((c) => c.key[0] === 'subduction-interceptor' && c.key[1] === 'blobs');
    expect(blobs.length).toBeGreaterThan(20);
    for (const blob of blobs) expect(() => Encrypted.fromBytes(blob.data).free()).not.toThrow();
  });

  it('is of the current storage generation, and boots', async () => {
    const seed = seedDevice(profile.devices.alice);
    expect(await inspectKeyhiveStorage(seed.storage)).toEqual({ kind: 'current', marked: true });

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
    const bobs = await openDoc(bob!, removed.docId);
    expect(plain(bobs.doc())).toEqual(removed.bobsContent);

    alices.change((d: any) => { d.log.push('alice, after the upgrade'); });
    bobs.change((d: any) => { d.log.push('bob, after the upgrade'); });
    await sleep(2_500);
    expect(bobs.doc().log).not.toContain('alice, after the upgrade');
    expect(alices.doc().log).not.toContain('bob, after the upgrade');
    expect(await alice.kr.khOps.getMyAccess(removed.khDocId)).toBe('Admin');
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

    expect(await inspectKeyhiveStorage(alice.storage)).toEqual({ kind: 'current', marked: true });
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
