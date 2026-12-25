/**
 * The subduction links in isolation: who opens a link, when it counts as up,
 * what happens to it when a peer leaves, comes back, or is not wanted, and
 * which presence frames a device is sent.
 *
 * The secure channel below is a stand-in that delivers in order (which is what
 * the real one guarantees), and the backend above is a stand-in whose handshake
 * is each side telling the other its key — enough to exercise everything the
 * links decide. Real subduction over real links is tests/e2ee-*.test.ts.
 */
import { EventEmitter } from 'events';
import { startSubductionLinks, decodeLinkFrame, type SubductionLinks, type LinkedPeer } from '../src/shared/subduction-links';
import { encodeTopicsFrame, readEphemeralFrame } from '../src/shared/ephemeral-frames';
import { RELAY_PEER_ID } from '../src/shared/relay-identity';

jest.setTimeout(20_000);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/** The channel between devices: ordered delivery, and a record of what was sent. */
class Hub {
  sent: any[] = [];
  private ends = new Map<string, EventEmitter>();
  attach(peerId: string): any {
    const end = new EventEmitter() as any;
    end.send = (message: any) => {
      this.sent.push(message);
      setImmediate(() => this.ends.get(message.targetId)?.emit('message', message));
    };
    this.ends.set(peerId, end);
    return end;
  }
  announce(a: string, b: string): void {
    this.ends.get(a)?.emit('peer-candidate', { peerId: b });
    this.ends.get(b)?.emit('peer-candidate', { peerId: a });
  }
  gone(peerId: string, seenBy: string): void { this.ends.get(seenBy)?.emit('peer-disconnected', { peerId }); }
  inject(message: any): void { this.ends.get(message.targetId)?.emit('message', message); }
  /** The payloads `from` has sent `to` on its links, in order. */
  payloads(from: string, to: string): Uint8Array[] {
    return this.sent.filter((m) => m.senderId === from && m.targetId === to).map((m) => decodeLinkFrame(m.data)!.payload);
  }
}

/**
 * A stand-in for the backend's side of a network adapter (`dial` / `accept`):
 * the handshake is "here is my key", and the peer id it reports is the key it
 * was told — so it is the links' own check of that key that is under test.
 */
function fakeHost(myKey: Uint8Array, opts: { claimKey?: Uint8Array; failFirstDial?: boolean } = {}) {
  const state = { dials: 0, accepts: 0, disconnectCallbacks: 0, dialsClosed: 0, failNext: !!opts.failFirstDial };
  const transports: any[] = [];
  const host = {
    dial(dialer: { connect(signal: AbortSignal): Promise<any> }) {
      state.dials++;
      let status: any = { state: 'connecting' };
      const listeners = new Set<(status: any) => void>();
      const set = (next: any) => { status = next; for (const listener of [...listeners]) listener(next); };
      void (async () => {
        try {
          if (state.failNext) { state.failNext = false; throw new Error('handshake refused'); }
          const t = await dialer.connect(new AbortController().signal);
          transports.push(t);
          t.onDisconnect(() => { state.disconnectCallbacks++; });
          await t.sendBytes(opts.claimKey ?? myKey);
          set({ state: 'connected', peerId: hex(await t.recvBytes()) });
        } catch (err) {
          set({ state: 'closed', lastFailure: String((err as Error).message) });
        }
      })();
      return {
        get status() { return status; },
        subscribe(listener: (status: any) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
        async close() { state.dialsClosed++; set({ state: 'closed' }); },
      };
    },
    async accept(t: any) {
      state.accepts++;
      transports.push(t);
      t.onDisconnect(() => { state.disconnectCallbacks++; });
      const theirs = await t.recvBytes();
      await t.sendBytes(opts.claimKey ?? myKey);
      return hex(theirs);
    },
  };
  return { state, transports, host };
}

interface Device {
  peerId: string;
  key: Uint8Array;
  links: SubductionLinks;
  backend: ReturnType<typeof fakeHost>;
  up: LinkedPeer[];
  down: LinkedPeer[];
  wanted: { value: boolean };
  /** Topics (hex) the other device may be told of; null = every one. */
  nameable: { topics: Set<string> | null; delayMs: number };
}

const devices: Device[] = [];
function device(hub: Hub, opts: { key?: Uint8Array; backend?: Parameters<typeof fakeHost>[1]; wanted?: boolean } = {}): Device {
  const key = opts.key ?? crypto.getRandomValues(new Uint8Array(32));
  const peerId = `${Buffer.from(key).toString('base64')}-drive-${Math.random().toString(36).slice(2, 10)}`;
  const backend = fakeHost(key, opts.backend);
  const up: LinkedPeer[] = [];
  const down: LinkedPeer[] = [];
  const wanted = { value: opts.wanted ?? true };
  const nameable: Device['nameable'] = { topics: null, delayMs: 0 };
  const links = startSubductionLinks({
    channel: hub.attach(peerId),
    relayPeerId: RELAY_PEER_ID,
    localPeerId: peerId,
    mayLink: async () => wanted.value,
    mayName: async (_device, topic) => {
      if (nameable.delayMs) await sleep(nameable.delayMs);
      return nameable.topics === null || nameable.topics.has(hex(topic));
    },
    onLinkUp: (p) => up.push(p),
    onLinkDown: (p) => down.push(p),
    timings: { handshakeMs: 300, retryBaseMs: 20, retryMaxMs: 60 },
  });
  links.adapter.start(backend.host as any);
  const d = { peerId, key, links, backend, up, down, wanted, nameable };
  devices.push(d);
  return d;
}
afterEach(async () => { for (const d of devices.splice(0)) await d.links.stop(); });

/** Two devices in peerId order, so the first is the one that initiates. */
function pair(hub: Hub, opts: { low?: Parameters<typeof device>[1]; high?: Parameters<typeof device>[1] } = {}): [Device, Device] {
  for (;;) {
    const a = device(hub, opts.low);
    const b = device(hub, opts.high);
    if (a.peerId < b.peerId) return [a, b];
    // Wrong order for the options given: discard and draw again.
    devices.splice(devices.indexOf(a), 1); devices.splice(devices.indexOf(b), 1);
    void a.links.stop(); void b.links.stop();
  }
}

/** Two devices with a link up between them. */
async function linkedPair(hub: Hub): Promise<[Device, Device]> {
  const [low, high] = pair(hub);
  hub.announce(low.peerId, high.peerId);
  await until(() => low.up.length === 1 && high.up.length === 1, 'both ends up');
  return [low, high];
}

describe('opening a link', () => {
  it('has the lower peerId dial and the other accept, and reports the link up on both', async () => {
    const hub = new Hub();
    const [low, high] = await linkedPair(hub);

    expect([low.backend.state.dials, low.backend.state.accepts]).toEqual([1, 0]);
    expect([high.backend.state.dials, high.backend.state.accepts]).toEqual([0, 1]);
    expect(low.links.linked().map((p) => p.peerId)).toEqual([high.peerId]);
    expect(Buffer.from(low.up[0].deviceKey).equals(Buffer.from(high.key))).toBe(true);
    expect(low.up[0].subductionPeerId).toBe(hex(high.key));
    expect(low.links.describe()).toEqual([{ peerId: high.peerId, state: 'up', framesOut: 1 }]);
    expect(low.links.bytesSent()).toBeGreaterThan(32);
    // Only the first frame of a link carries the open flag.
    const fromLow = hub.sent.filter((m) => m.senderId === low.peerId).map((m) => decodeLinkFrame(m.data)!.flags & 1);
    expect(fromLow[0]).toBe(1);
    expect(fromLow.slice(1).every((f) => f === 0)).toBe(true);
  });

  it('does nothing until the backend has started the adapter', async () => {
    const hub = new Hub();
    const key = crypto.getRandomValues(new Uint8Array(32));
    const peerId = `${Buffer.from(key).toString('base64')}-drive-late`;
    const other = device(hub);
    const backend = fakeHost(key);
    const links = startSubductionLinks({
      channel: hub.attach(peerId), relayPeerId: RELAY_PEER_ID, localPeerId: peerId, mayLink: async () => true,
      timings: { handshakeMs: 300, retryBaseMs: 20, retryMaxMs: 60 },
    });
    try {
      hub.announce(peerId, other.peerId);
      await sleep(60);
      expect(links.linked()).toEqual([]);
      expect(backend.state.dials + backend.state.accepts).toBe(0);

      // The announcement was kept, and acted on once there is a backend to dial with.
      links.adapter.start(backend.host as any);
      await until(() => links.linked().length === 1 && other.up.length === 1, 'the link once the adapter started');
    } finally {
      await links.stop();
    }
  });

  it('never links with the relay', async () => {
    const hub = new Hub();
    const a = device(hub);
    hub.attach(RELAY_PEER_ID);
    hub.announce(a.peerId, RELAY_PEER_ID);
    await sleep(50);
    expect(hub.sent).toEqual([]);
    expect(a.links.describe()).toEqual([]);
  });

  it('ignores frames from a peer the channel never announced', async () => {
    const hub = new Hub();
    const [low, high] = pair(hub);
    hub.inject({ type: 'subduction-connection', senderId: low.peerId, targetId: high.peerId, data: Uint8Array.from([1, 1, ...new Array(8).fill(9), 42]) });
    await sleep(50);
    expect(high.backend.state.accepts).toBe(0);
  });

  it('drops a link whose handshake reports a different key than the peerId\'s', async () => {
    const hub = new Hub();
    const [low, high] = pair(hub, { high: { backend: { claimKey: crypto.getRandomValues(new Uint8Array(32)) } } });
    hub.announce(low.peerId, high.peerId);
    await until(() => low.backend.state.dials >= 2, 'the initiator to have tried again');
    expect(low.up).toEqual([]);
    expect(low.links.linked()).toEqual([]);
    // The dial that met the wrong key was closed, so the backend let that device go.
    expect(low.backend.state.dialsClosed).toBeGreaterThanOrEqual(1);
  });

  it('tries again when a handshake fails', async () => {
    const hub = new Hub();
    const [low, high] = pair(hub, { low: { backend: { failFirstDial: true } } });
    hub.announce(low.peerId, high.peerId);
    await until(() => low.up.length === 1 && high.up.length === 1, 'the retry to succeed');
    expect(low.backend.state.dials).toBe(2);
  });

  it('does not link with a device that is not wanted, until it is', async () => {
    const hub = new Hub();
    const [low, high] = pair(hub, { low: { wanted: false } });
    hub.announce(low.peerId, high.peerId);
    await sleep(80);
    expect(hub.sent).toEqual([]);
    expect(low.links.describe()).toEqual([{ peerId: high.peerId, state: 'refused', framesOut: 0 }]);

    low.wanted.value = true;
    low.links.reevaluate();
    await until(() => low.up.length === 1 && high.up.length === 1, 'the link once wanted');
  });
});

describe('a link that is up', () => {
  it('carries the backend\'s frames to the peer, whole and in order', async () => {
    const hub = new Hub();
    const [low, high] = await linkedPair(hub);
    const heard: string[] = [];
    const stop = low.links.watchSent((peerId, payload) => heard.push(`${peerId === high.peerId ? 'high' : '?'}:${Buffer.from(payload).toString()}`));

    for (const text of ['one', 'two', 'three']) await low.backend.transports[0].sendBytes(Buffer.from(text));
    const farEnd = high.backend.transports[0];
    expect(Buffer.from(await farEnd.recvBytes()).toString()).toBe('one');
    expect(Buffer.from(await farEnd.recvBytes()).toString()).toBe('two');
    expect(Buffer.from(await farEnd.recvBytes()).toString()).toBe('three');
    // What a listener hears is what went to that peer.
    expect(heard).toEqual(['high:one', 'high:two', 'high:three']);
    stop();
    await low.backend.transports[0].sendBytes(Buffer.from('four'));
    expect(heard.length).toBe(3);
  });

  it('ends honestly when the peer leaves: reads fail, the backend is told, the dial is closed', async () => {
    const hub = new Hub();
    const [low, high] = await linkedPair(hub);

    const pendingRead = low.backend.transports[0].recvBytes();
    hub.gone(high.peerId, low.peerId);
    await expect(pendingRead).rejects.toThrow(/closed/);
    await until(() => low.down.length === 1, 'the link to be reported down');
    expect(low.backend.state.disconnectCallbacks).toBe(1);
    expect(low.backend.state.dialsClosed).toBe(1);
    expect(low.links.linked()).toEqual([]);
    await expect(low.backend.transports[0].sendBytes(Buffer.from('x'))).rejects.toThrow(/closed/);
  });

  it('is replaced when the device comes back under a new peerId', async () => {
    const hub = new Hub();
    const a = device(hub);
    const b1 = device(hub);
    hub.announce(a.peerId, b1.peerId);
    await until(() => a.up.length === 1, 'the first link');

    // The same device, rebooted: same key, new peerId. The old one has not been reported gone.
    const b2 = device(hub, { key: b1.key });
    hub.announce(a.peerId, b2.peerId);
    await until(() => a.up.length === 2, 'the second link');

    expect(a.down.map((p) => p.peerId)).toEqual([b1.peerId]);
    expect(a.links.linked().map((p) => p.peerId)).toEqual([b2.peerId]);
    // The backend knows a device by key: it heard the old wire was gone before it was handed the new one.
    expect(a.backend.state.disconnectCallbacks).toBe(1);
  });

  it('is dropped when the peer says it has dropped it', async () => {
    const hub = new Hub();
    const [low, high] = await linkedPair(hub);

    await high.backend.transports[0].disconnect(); // the backend on the far side gives the link up
    await until(() => low.down.length === 1, 'the near side to hear of it');
    // …and the initiator opens a new one.
    await until(() => low.up.length === 2 && high.up.length === 2, 'a new link');
  });
});

describe('what a peer is told', () => {
  const topic = (fill: number) => new Uint8Array(32).fill(fill);
  /** A presence message on `t`, in subduction's layout: header, sender, topic, nonce, time, payload, signature. */
  const message = (t: Uint8Array) => {
    const frame = new Uint8Array(5 + 32 + 32 + 8 + 8 + 1 + 3 + 64);
    frame.set([0x53, 0x55, 0x45, 0x00, 0]);
    frame.set(t, 5 + 32);
    return frame;
  };
  /** The presence frames `from` has sent `to`, read. */
  const presence = (hub: Hub, from: Device, to: Device) =>
    hub.payloads(from.peerId, to.peerId).map((payload) => readEphemeralFrame(payload)).filter(Boolean);

  it('holds back a subscription to a document the device is not in, and sends it once it is', async () => {
    const hub = new Hub();
    const [low, high] = await linkedPair(hub);
    const wire = low.backend.transports[0];
    low.nameable.topics = new Set([hex(topic(1))]);

    await wire.sendBytes(encodeTopicsFrame('subscribe', [topic(1), topic(2), topic(3)]));
    // Only the document it is in is named.
    expect(presence(hub, low, high)).toEqual([{ kind: 'subscribe', topics: [topic(1)] }]);

    // Nothing changed: asking again sends nothing.
    low.links.reevaluate();
    await sleep(30);
    expect(presence(hub, low, high).length).toBe(1);

    // It is let into one more.
    low.nameable.topics.add(hex(topic(3)));
    low.links.reevaluate();
    await until(() => presence(hub, low, high).length === 2, 'the held subscription to be sent');
    expect(presence(hub, low, high)[1]).toEqual({ kind: 'subscribe', topics: [topic(3)] });
    // …and only once.
    low.links.reevaluate();
    await sleep(30);
    expect(presence(hub, low, high).length).toBe(2);
  });

  it('sends nothing at all when every topic of a frame is held back', async () => {
    const hub = new Hub();
    const [low, high] = await linkedPair(hub);
    low.nameable.topics = new Set();
    const before = hub.payloads(low.peerId, high.peerId).length;
    await low.backend.transports[0].sendBytes(encodeTopicsFrame('subscribe', [topic(1), topic(2)]));
    expect(hub.payloads(low.peerId, high.peerId).length).toBe(before);
  });

  it('does not take back a subscription the device was never sent', async () => {
    const hub = new Hub();
    const [low, high] = await linkedPair(hub);
    const wire = low.backend.transports[0];
    low.nameable.topics = new Set([hex(topic(1))]);

    await wire.sendBytes(encodeTopicsFrame('subscribe', [topic(1), topic(2)]));
    await wire.sendBytes(encodeTopicsFrame('unsubscribe', [topic(1), topic(2)]));
    expect(presence(hub, low, high)).toEqual([
      { kind: 'subscribe', topics: [topic(1)] },
      { kind: 'unsubscribe', topics: [topic(1)] },
    ]);

    // The document was closed while held back: being let in later sends nothing.
    low.nameable.topics.add(hex(topic(2)));
    low.links.reevaluate();
    await sleep(30);
    expect(presence(hub, low, high).length).toBe(2);
  });

  it('drops a message about a document the device is not in, and a presence frame it cannot read', async () => {
    const hub = new Hub();
    const [low, high] = await linkedPair(hub);
    const wire = low.backend.transports[0];
    low.nameable.topics = new Set([hex(topic(1))]);

    await wire.sendBytes(message(topic(2)));
    await wire.sendBytes(message(topic(1)));
    await wire.sendBytes(Uint8Array.from([0x53, 0x55, 0x45, 0x00, 9, 1, 2, 3])); // an ephemeral frame of no known kind
    expect(presence(hub, low, high)).toEqual([{ kind: 'message', topic: topic(1) }]);
  });

  it('passes a rejection and every other frame of the backend\'s on untouched', async () => {
    const hub = new Hub();
    const [low, high] = await linkedPair(hub);
    const wire = low.backend.transports[0];
    low.nameable.topics = new Set();
    const before = hub.payloads(low.peerId, high.peerId).length;

    // A rejection names topics the other device asked for itself.
    const rejected = encodeTopicsFrame('subscribe', [topic(5)]);
    rejected[4] = 3;
    const sync = Uint8Array.from([0x53, 0x55, 0x4b, 0x01, ...topic(5)]); // not presence: the sync policy's business
    await wire.sendBytes(rejected);
    await wire.sendBytes(sync);
    expect(hub.payloads(low.peerId, high.peerId).slice(before).map(hex)).toEqual([hex(rejected), hex(sync)]);
  });

  it('keeps the order the backend wrote, however long keyhive takes to answer', async () => {
    const hub = new Hub();
    const [low, high] = await linkedPair(hub);
    const wire = low.backend.transports[0];
    low.nameable.delayMs = 40;
    const before = hub.payloads(low.peerId, high.peerId).length;

    // Not awaited one by one: the second is written while the first is still being decided.
    await Promise.all([
      wire.sendBytes(encodeTopicsFrame('subscribe', [topic(1)])),
      wire.sendBytes(Buffer.from('after the subscription')),
      wire.sendBytes(message(topic(1))),
      wire.sendBytes(Buffer.from('last')),
    ]);
    const sent = hub.payloads(low.peerId, high.peerId).slice(before);
    expect(sent.map((payload) => readEphemeralFrame(payload)?.kind ?? Buffer.from(payload).toString()))
      .toEqual(['subscribe', 'after the subscription', 'message', 'last']);
  });
});
