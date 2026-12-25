/**
 * `KeyhiveRepo.openDocument`: the handle of a document once it is readable
 * here, however long that takes.
 *
 * `repo.find` answers "nothing has it right now" with a rejection, which is
 * right for a request and wrong for the settings document and the watcher:
 * for those the document is simply not here *yet* — the peer that has it is
 * not linked, or the key that opens it has not arrived.
 */
import {
  startRecordingRelay, startPeer, befriend, createDoc, shareDoc,
  type RecordingRelay, type HarnessPeer,
} from './support/two-peer-harness';

jest.setTimeout(120_000);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Whether `promise` has settled `ms` from now. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  await sleep(ms);
  return settled;
}

describe('openDocument', () => {
  let relay: RecordingRelay;
  let alice: HarnessPeer;
  let bob: HarnessPeer;

  beforeAll(async () => {
    relay = await startRecordingRelay();
    alice = await startPeer('alice', relay.url);
    bob = await startPeer('bob', relay.url);
    await befriend(alice, bob);
  });

  afterAll(async () => {
    await alice?.close();
    await bob?.close();
    await relay?.close();
  });

  it('gives the handle of a document that is here', async () => {
    const { docId } = await createDoc(alice, { title: 'mine' });
    const handle = await alice.kr.openDocument(docId);
    expect(handle.documentId).toBe(docId);
    expect(handle.doc()).toEqual({ title: 'mine' });
  });

  it('waits for a document this device is not in yet, and opens it when it is let in', async () => {
    const { docId, khDocId } = await createDoc(alice, { title: 'shared later' });

    // The control: `repo.find` gives up on it.
    await expect(bob.kr.repo.find(docId)).rejects.toThrow();

    const opening = bob.kr.openDocument(docId);
    expect(await settledWithin(opening, 1_500)).toBe(false);

    await shareDoc(alice, bob, khDocId);
    const handle = await opening;
    expect(handle.doc()).toEqual({ title: 'shared later' });
  });

  it('waits for the device that has the document to be linked', async () => {
    const dave = await startPeer('dave', relay.url);
    try {
      // alice has dave's card and shares with him, but the relay has not
      // introduced the two devices: dave is in the document and nobody he is
      // linked to has it.
      await alice.kr.khOps.receiveContactCard(await dave.kr.khOps.getContactCard());
      const { docId, khDocId } = await createDoc(alice, { title: 'for dave' });
      await shareDoc(alice, dave, khDocId);

      const opening = dave.kr.openDocument(docId);
      expect(await settledWithin(opening, 1_500)).toBe(false);

      await befriend(alice, dave);
      expect((await opening).doc()).toEqual({ title: 'for dave' });
    } finally {
      await dave.close();
    }
  });

  it('stops waiting when it is told to, with the reason it was given', async () => {
    const { docId } = await createDoc(alice, { title: 'never shared' });
    const stop = new AbortController();
    const opening = bob.kr.openDocument(docId, stop.signal);
    expect(await settledWithin(opening, 500)).toBe(false);
    stop.abort(new Error('the page was closed'));
    await expect(opening).rejects.toThrow('the page was closed');
  });

  it('does not start waiting for a signal that has already fired', async () => {
    const { docId } = await createDoc(alice, { title: 'never asked for' });
    await expect(bob.kr.openDocument(docId, AbortSignal.abort(new Error('too late')))).rejects.toThrow('too late');
  });

  it('rejects when the document is deleted here while it is waited for', async () => {
    const { docId } = await createDoc(alice, { title: 'given up on' });
    const opening = bob.kr.openDocument(docId);
    expect(await settledWithin(opening, 500)).toBe(false);
    await bob.kr.repo.delete(docId);
    await expect(opening).rejects.toThrow(/deleted/);
  });

  it('treats a document deleted here earlier like any other that is not here', async () => {
    // Deleting forgets the document; it does not remember that it was deleted.
    // Asked for again, it is waited for — and would come back from a peer that
    // still has it, if this device is still in it.
    const { docId } = await createDoc(alice, { title: 'deleted, then asked for' });
    await alice.kr.repo.delete(docId);
    const stop = new AbortController();
    const opening = alice.kr.openDocument(docId, stop.signal);
    expect(await settledWithin(opening, 1_000)).toBe(false);
    stop.abort(new Error('enough'));
    await expect(opening).rejects.toThrow('enough');
  });
});
