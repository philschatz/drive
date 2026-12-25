/**
 * Presence frames: which documents one names, and who is sent it.
 *
 * Subduction tells every connected peer which documents a device has open (its
 * presence subscriptions). src/shared/ephemeral-frames.ts reads its frames and
 * a link (src/shared/subduction-links.ts) holds back what names a document the
 * other device is not in.
 *
 * The first half is the layout, by itself. The second half holds it to what
 * the installed subduction really sends, with real peers through the real
 * relay: the reader was written from subduction's source, and a layout that
 * moved under it would make a link drop every presence frame — or, worse, pass
 * one it should have held.
 */
import { readEphemeralFrame, encodeTopicsFrame } from '../src/shared/ephemeral-frames';
import {
  startRecordingRelay, startPeer, createSharedDoc, shareDoc, openDoc, waitFor,
  type RecordingRelay, type HarnessPeer,
} from './support/two-peer-harness';

jest.setTimeout(120_000);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const topic = (fill: number) => new Uint8Array(32).fill(fill);
const SUE = [0x53, 0x55, 0x45, 0x00];

describe('the layout', () => {
  it('reads back the topics of a subscribe and an unsubscribe frame', () => {
    for (const kind of ['subscribe', 'unsubscribe'] as const) {
      const frame = encodeTopicsFrame(kind, [topic(1), topic(2), topic(3)]);
      expect(frame.byteLength).toBe(4 + 1 + 2 + 3 * 32);
      expect(readEphemeralFrame(frame)).toEqual({ kind, topics: [topic(1), topic(2), topic(3)] });
    }
  });

  it('reads a rejection, which names topics the receiver asked for itself', () => {
    const frame = encodeTopicsFrame('subscribe', [topic(7)]);
    frame[4] = 3;
    expect(readEphemeralFrame(frame)).toEqual({ kind: 'rejected', topics: [topic(7)] });
  });

  it('reads the topic of a message: after the header and the sender\'s key', () => {
    // header (5), sender (32), topic (32), nonce (8), time (8), payload length (1), payload (4), signature (64)
    const frame = new Uint8Array(5 + 32 + 32 + 8 + 8 + 1 + 4 + 64);
    frame.set(SUE);
    frame.set(topic(9), 5);       // the sender's key
    frame.set(topic(4), 5 + 32);  // the topic
    expect(readEphemeralFrame(frame)).toEqual({ kind: 'message', topic: topic(4) });
  });

  it('is not an ephemeral frame at all: null, for the link to pass on', () => {
    expect(readEphemeralFrame(new Uint8Array())).toBeNull();
    expect(readEphemeralFrame(Uint8Array.from([0x53, 0x55, 0x4b, 0x01, 1, 2, 3]))).toBeNull(); // keyhive's "SUK\x01"
    expect(readEphemeralFrame(Uint8Array.from([0x53, 0x55, 0x45, 0x01, 1, 0, 1, ...topic(1)]))).toBeNull(); // a later version
  });

  it('calls an ephemeral frame it cannot place unreadable, never nothing', () => {
    const good = encodeTopicsFrame('subscribe', [topic(1), topic(2)]);
    const unknownTag = good.slice(); unknownTag[4] = 9;
    const cases: Record<string, Uint8Array> = {
      'an unknown tag': unknownTag,
      'a topic cut short': good.slice(0, good.byteLength - 1),
      'a byte too many': Uint8Array.from([...good, 0]),
      'a count of zero': Uint8Array.from([...SUE, 1, 0, 0]),
      'a count with no topics': Uint8Array.from([...SUE, 1, 0, 2]),
      'no count': Uint8Array.from([...SUE, 2]),
      'a message too short to hold a topic and a signature': Uint8Array.from([...SUE, 0, ...topic(1), ...topic(2)]),
    };
    for (const [what, frame] of Object.entries(cases)) {
      expect([what, readEphemeralFrame(frame)]).toEqual([what, { kind: 'unreadable' }]);
    }
  });

  it('refuses to encode no topics, or a topic that is not 32 bytes', () => {
    expect(() => encodeTopicsFrame('subscribe', [])).toThrow(RangeError);
    expect(() => encodeTopicsFrame('subscribe', [new Uint8Array(31)])).toThrow(RangeError);
  });
});

describe('what the installed subduction sends', () => {
  let relay: RecordingRelay;
  let alice: HarnessPeer;
  let bob: HarnessPeer;
  let carol: HarnessPeer;
  /** Every presence frame a peer handed a link, by sender and receiver name. */
  const sent: Array<{ from: string; to: string; payload: Uint8Array }> = [];
  const nameOf = new Map<string, string>();

  beforeAll(async () => {
    relay = await startRecordingRelay();
    alice = await startPeer('alice', relay.url);
    bob = await startPeer('bob', relay.url);
    carol = await startPeer('carol', relay.url);
    const everyone = [alice, bob, carol];
    for (const a of everyone) {
      for (const b of everyone) {
        if (a !== b) await a.kr.khOps.receiveContactCard(await b.kr.khOps.getContactCard());
      }
    }
    for (const peer of everyone) {
      nameOf.set(peer.peerId, peer.name);
      peer.watch(everyone.filter((p) => p !== peer).map((p) => p.groupId));
      peer.kr.links.watchSent((peerId, payload) => {
        if (readEphemeralFrame(payload)) sent.push({ from: peer.name, to: nameOf.get(peerId) ?? peerId, payload });
      });
    }
    await waitFor(() => everyone.every((p) => p.kr.links.linked().length === 2), 'all three to be linked to each other');
  });

  afterAll(async () => {
    await alice?.close();
    await bob?.close();
    await carol?.close();
    await relay?.close();
  });

  const hearing = (handle: any) => {
    const heard: any[] = [];
    handle.on('ephemeral-message', (m: any) => heard.push(m.message));
    return heard;
  };

  it('reads every presence frame, and a document reaches only the devices in it — until one is let in', async () => {
    const { docId, khDocId, handle } = await createSharedDoc(alice, bob, { v: 1 });
    const bobsCopy = await openDoc(bob, docId);
    const id = Buffer.from(alice.kr.khDocIdFromAm(docId).toBytes());
    const naming = (from: string, to: string, kind: string) => sent.filter((f) => {
      const frame = readEphemeralFrame(f.payload)!;
      const topics = frame.kind === 'message' ? [frame.topic] : frame.kind === 'unreadable' ? [] : frame.topics;
      return f.from === from && f.to === to && frame.kind === kind && topics.some((t) => id.equals(Buffer.from(t)));
    }).length;

    // Both have it open, and have told each other so.
    await waitFor(() => naming('alice', 'bob', 'subscribe') > 0 && naming('bob', 'alice', 'subscribe') > 0, 'alice and bob to subscribe with each other');

    const bobHears = hearing(bobsCopy);
    const aliceHears = hearing(handle);
    handle.broadcast({ from: 'alice', n: 1 });
    await waitFor(() => bobHears.length === 1, 'bob to hear alice');
    expect(bobHears[0]).toEqual({ from: 'alice', n: 1 });
    expect(naming('alice', 'bob', 'message')).toBe(1);

    // Every presence frame so far was one this build can read…
    expect(sent.length).toBeGreaterThan(0);
    for (const f of sent) expect(readEphemeralFrame(f.payload)!.kind).not.toBe('unreadable');
    // …and carol, linked to both and in nothing, was sent none of them.
    await sleep(300);
    expect(sent.filter((f) => f.to === 'carol')).toEqual([]);

    // carol is let in. What was held back from her is sent now, so presence
    // works both ways without anyone reopening the document.
    await shareDoc(alice, carol, khDocId);
    const carolsCopy = await openDoc(carol, docId);
    const carolHears = hearing(carolsCopy);
    await waitFor(
      () => naming('alice', 'carol', 'subscribe') > 0 && naming('bob', 'carol', 'subscribe') > 0,
      'alice and bob to send carol the subscriptions they held back',
    );
    await waitFor(() => naming('carol', 'alice', 'subscribe') > 0, 'carol to subscribe with alice');

    await waitFor(async () => {
      carolsCopy.broadcast({ from: 'carol' });
      handle.broadcast({ from: 'alice', n: 2 });
      await sleep(150);
      return aliceHears.some((m) => m.from === 'carol') && carolHears.some((m) => m.from === 'alice');
    }, 'alice and carol to hear each other');
    expect(bobHears.some((m) => m.from === 'carol')).toBe(true);
  });
});
