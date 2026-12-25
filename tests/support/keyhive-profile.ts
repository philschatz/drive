/**
 * A small world of real devices, stored by one version of keyhive so that a
 * later version can be booted on it — or, when the later version is a new
 * storage generation, be shown to recognise it (tests/keyhive-compat.test.ts).
 *
 * `captureKeyhiveProfile` plays out, through the real stack of
 * two-peer-harness.ts, what a user's profile holds after a while: a second
 * device linked into the user's group, a friend, a document the two wrote in
 * together, and a document the friend was removed from (so a revocation and
 * the key epochs around it are in the state). It then closes everyone and
 * returns each device's storage, byte for byte.
 *
 * The fixtures of storage generation 2 (keyhive 0.8.0, 0.9.0) hold
 * automerge-repo 2 storage, whose keys are arrays; from generation 3 on a key
 * is a string. `seedDevice` and `seedLegacyDevice` are the two readers.
 *
 * A capture is made on the version that is about to be left:
 *
 *   CAPTURE_KEYHIVE_PROFILE=1 npx jest tests/keyhive-compat.test.ts
 *
 * writes tests/fixtures/keyhive-<installed version>.json. Do it BEFORE the
 * bump — afterwards the old version is not there to write one.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  startRecordingRelay, startPeer, befriend, createSharedDoc, openDoc, waitFor, missingFromSyncStore,
  type HarnessPeer,
} from './two-peer-harness';
import { makeDriveStorage, makeMemStorage, type DriveMemStorage, type MemStorage } from './mem-storage';
import { binFromJson } from './legacy-fixture';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** One device as it was left: what its storage adapter held, and what its key-value store named. */
export interface CapturedDevice {
  agentId: string;
  groupId: string;
  /** Devices remembered from a device link (the engine's `data:auth:linked-devices`). */
  linked: Record<string, number>;
  /** Keys are strings from storage generation 3 on, arrays before it. */
  storage: { key: string | string[]; data: Uint8Array }[];
}

export interface CapturedDoc {
  docId: string;
  khDocId: string;
  /** The document as its owner (alice) had it when everything was closed. */
  content: any;
  /** Automerge heads of that state, sorted. */
  heads: string[];
}

export interface KeyhiveProfile {
  /** The @keyhive/keyhive version that wrote this. */
  keyhive: string;
  capturedAt: string;
  devices: {
    /** The user: founder of her group, owner of both documents. */
    alice: CapturedDevice;
    /** Her second device, linked into her group. */
    laptop: CapturedDevice;
    /** A friend: a member of `shared`, removed from `removed`. */
    bob: CapturedDevice;
  };
  docs: {
    /** Written in by alice, her laptop and bob. */
    shared: CapturedDoc;
    /** Bob wrote in it, was removed, and alice wrote on. */
    removed: CapturedDoc & { /** What bob was left holding. */ bobsContent: any };
  };
}

/** The package does not export its package.json, so it is read by path. */
export const installedKeyhiveVersion = (): string =>
  JSON.parse(readFileSync(resolve(__dirname, '../../node_modules/@keyhive/keyhive/package.json'), 'utf8')).version;

const fixturePath = (version: string) => resolve(__dirname, `../fixtures/keyhive-${version}.json`);

function binToJson(v: any): any {
  if (v instanceof Uint8Array) return { __driveBin: Buffer.from(v).toString('base64') };
  if (Array.isArray(v)) return v.map(binToJson);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, binToJson(val)]));
  return v;
}

const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const headsOf = (peer: HarnessPeer, handle: any): string[] => [...peer.kr.Automerge.getHeads(handle.doc())].sort();

/** Play the scenario on the installed keyhive and return what every device stored. */
export async function captureKeyhiveProfile(): Promise<KeyhiveProfile> {
  const relay = await startRecordingRelay();
  const alice = await startPeer('alice', relay.url);
  const laptop = await startPeer('laptop', relay.url, { deviceOf: alice });
  const bob = await startPeer('bob', relay.url);
  try {
    await befriend(alice, bob);
    await waitFor(() => alice.connectedPeerIds().includes(laptop.peerId), 'alice and her laptop to be connected');

    // A document the three devices write in.
    const shared = await createSharedDoc(alice, bob, { title: 'Shared', log: [] as string[] });
    const bobsShared = await openDoc(bob, shared.docId);
    const laptopsShared = await openDoc(laptop, shared.docId);
    for (let i = 0; i < 8; i++) {
      shared.handle.change((d: any) => { d.log.push(`alice ${i}`); });
      await waitFor(() => bobsShared.doc().log.includes(`alice ${i}`), `bob to have alice's change ${i}`);
      bobsShared.change((d: any) => { d.log.push(`bob ${i}`); });
      await waitFor(() => shared.handle.doc().log.includes(`bob ${i}`), `alice to have bob's change ${i}`);
    }
    await waitFor(() => laptopsShared.doc().log.length === 16, 'the laptop to have caught up');
    for (let i = 0; i < 3; i++) laptopsShared.change((d: any) => { d.log.push(`laptop ${i}`); });
    await waitFor(
      () => shared.handle.doc().log.length === 19 && bobsShared.doc().log.length === 19,
      'everyone to have the laptop\'s changes',
    );

    // A document bob is removed from, with writes on both sides of the removal.
    const removed = await createSharedDoc(alice, bob, { title: 'Bob was removed', log: ['start'] });
    const bobsRemoved = await openDoc(bob, removed.docId);
    bobsRemoved.change((d: any) => { d.log.push('bob while a member'); });
    await waitFor(() => removed.handle.doc().log.length === 2, 'bob\'s change to reach alice');
    await alice.kr.khOps.revokeMember(bob.groupId, removed.khDocId);
    removed.handle.change((d: any) => { d.log.push('alice after removing bob'); });
    await sleep(2_000);

    // At rest: every device's sync store holds everything its documents do.
    const open: [HarnessPeer, any][] = [
      [alice, shared.handle], [alice, removed.handle], [bob, bobsShared], [bob, bobsRemoved], [laptop, laptopsShared],
    ];
    await waitFor(
      () => open.every(([peer, handle]) => missingFromSyncStore(peer, handle).length === 0),
      'every sync store to be complete',
    );

    const docs: KeyhiveProfile['docs'] = {
      shared: { docId: shared.docId, khDocId: shared.khDocId, content: plain(shared.handle.doc()), heads: headsOf(alice, shared.handle) },
      removed: {
        docId: removed.docId, khDocId: removed.khDocId,
        content: plain(removed.handle.doc()), heads: headsOf(alice, removed.handle),
        bobsContent: plain(bobsRemoved.doc()),
      },
    };
    const identities = new Map<HarnessPeer, string>();
    for (const peer of [alice, laptop, bob]) identities.set(peer, (await peer.kr.khOps.getIdentity()).agentId);

    // Closing saves each device's keyhive state and what its Repo had not stored yet.
    for (const peer of [alice, laptop, bob]) await peer.close();
    const device = (peer: HarnessPeer): CapturedDevice => ({
      agentId: identities.get(peer)!,
      groupId: peer.groupId,
      linked: peer.linkedDevices(),
      storage: peer.storage.keys().map((key) => ({ key, data: new Uint8Array(peer.storage.entries.get(key)!) })),
    });
    return {
      keyhive: installedKeyhiveVersion(),
      capturedAt: new Date().toISOString(),
      devices: { alice: device(alice), laptop: device(laptop), bob: device(bob) },
      docs,
    };
  } finally {
    // Closing twice is harmless; this is for the paths that threw before the close above.
    for (const peer of [alice, laptop, bob]) await peer.close().catch(() => {});
    await relay.close();
  }
}

export function writeKeyhiveProfile(profile: KeyhiveProfile): string {
  const path = fixturePath(profile.keyhive);
  writeFileSync(path, JSON.stringify(binToJson(profile)) + '\n');
  return path;
}

export function loadKeyhiveProfile(version: string): KeyhiveProfile {
  return binFromJson(JSON.parse(readFileSync(fixturePath(version), 'utf8')));
}

/** Storage holding what a captured device stored, for `startPeer(…, { profile })`. */
export function seedDevice(device: CapturedDevice): { storage: DriveMemStorage; groupId: string; linked: Record<string, number> } {
  const entries = device.storage.map(({ key, data }): [string, Uint8Array] => {
    if (typeof key !== 'string') throw new Error('this profile is of an earlier storage generation: seedLegacyDevice');
    return [key, data];
  });
  return { storage: makeDriveStorage(entries), groupId: device.groupId, linked: { ...device.linked } };
}

/**
 * What a captured device of storage generation 2 stored, as the old storage
 * this build finds beside its own (`startPeer(…, { legacyStorage })`).
 */
export function seedLegacyDevice(device: CapturedDevice): { storage: MemStorage; groupId: string } {
  const storage = makeMemStorage();
  for (const { key, data } of device.storage) {
    if (typeof key === 'string') throw new Error('this profile is of the current storage generation: seedDevice');
    storage.store.set(key.join('\x00'), { key: [...key], data: new Uint8Array(data) });
  }
  return { storage, groupId: device.groupId };
}
