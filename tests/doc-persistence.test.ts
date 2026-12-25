/**
 * A document is there after a reload.
 *
 * The backend stores every change as it is made — encrypted under the
 * document's key, in the device's storage (src/shared/drive-storage.ts) — and
 * the promise `handle.change` returns settles when that has happened. So a
 * device that boots again on the same storage, with nobody to sync with, must
 * find its documents as they were left. This is the real stack
 * (createKeyhiveRepo), on a relay nobody else is on.
 *
 * Two peers across a reload: tests/e2ee-reconnect.test.ts.
 */
import {
  startRecordingRelay, startPeer, createDoc, storedRecords,
  type RecordingRelay, type HarnessPeer,
} from './support/two-peer-harness';

jest.setTimeout(60_000);

const initialDoc = { '@type': 'Calendar', name: 'Test', events: {} };
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

describe('document persistence', () => {
  let relay: RecordingRelay;
  let alice: HarnessPeer;

  beforeAll(async () => {
    relay = await startRecordingRelay();
    alice = await startPeer('alice', relay.url);
  });

  afterAll(async () => {
    await alice?.close();
    await relay?.close();
  });

  it('a created document is in storage, and not in the clear', async () => {
    const { docId } = await createDoc(alice, { ...initialDoc, name: 'A name to look for' });
    const blobs = storedRecords(alice, docId).filter((r) => r.part === 'blob');
    expect(blobs.length).toBeGreaterThan(0);
    for (const blob of blobs) expect(Buffer.from(blob.bytes).includes('A name to look for')).toBe(false);
  });

  it('a change is in storage once its promise has settled', async () => {
    const { docId, handle } = await createDoc(alice, initialDoc);
    const before = storedRecords(alice, docId).length;
    await handle.change((d: any) => { d.name = 'Edited'; });
    expect(storedRecords(alice, docId).length).toBeGreaterThan(before);
  });

  it('across a reload: the device finds the document as it was left', async () => {
    const { docId, handle } = await createDoc(alice, initialDoc);
    await handle.change((d: any) => { d.name = 'Edited before the reload'; });
    await handle.change((d: any) => { d.events.e1 = { title: 'Dentist' }; });
    const left = plain(handle.doc());
    const heads = handle.heads();

    await alice.close();
    alice = await startPeer('alice', relay.url, { reloadOf: alice });

    const reloaded = await alice.kr.repo.find(docId);
    expect(plain(reloaded.doc())).toEqual(left);
    expect(reloaded.heads()).toEqual(heads);
    // And it is still the same document to write in.
    await reloaded.change((d: any) => { d.name = 'Edited after the reload'; });
    expect(reloaded.doc().name).toBe('Edited after the reload');
  });

  it('across a reload: a document that was never opened again is still found by its id', async () => {
    const first = await createDoc(alice, { ...initialDoc, name: 'First' });
    const second = await createDoc(alice, { ...initialDoc, name: 'Second' });

    await alice.close();
    alice = await startPeer('alice', relay.url, { reloadOf: alice });
    await alice.close();
    alice = await startPeer('alice', relay.url, { reloadOf: alice });

    expect((await alice.kr.repo.find(second.docId)).doc().name).toBe('Second');
    expect((await alice.kr.repo.find(first.docId)).doc().name).toBe('First');
  });
});
