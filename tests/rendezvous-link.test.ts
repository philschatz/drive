/**
 * Linking a device, engine to engine, over a relay that only forwards.
 *
 * The link in a QR is a bearer secret: whoever gets it can ask to become a
 * device of the account. So the device that showed it does not add anything on
 * receipt. It reports who is asking, and adds the device only when the person
 * says so. Until then neither device has changed anything; a link nobody
 * completed stops working after a few minutes.
 *
 * Real rendezvous crypto and the real engine handlers; keyhive is replaced by
 * a stand-in that records what it was asked to do.
 */
import { DriveEngine } from '../src/shared/drive-engine';
import { RDV_SUB, RDV_UNSUB, RDV_MSG, RDV_PEER } from '../src/shared/rendezvous-protocol';
import { KEYS } from '../src/shared/storage-keys';

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));
async function waitFor(check: () => boolean, what: string): Promise<void> {
  const until = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await tick(5);
  }
}

/** A relay as far as rendezvous goes: who is on a topic, and frames passed to everyone else on it. */
function makeRelay() {
  const topics = new Map<string, Set<Device>>();
  const sent: Array<{ from: Device; frame: any }> = [];
  return {
    sent,
    handle(from: Device, frame: any) {
      sent.push({ from, frame });
      const members = topics.get(frame.rendezvousId) ?? new Set<Device>();
      topics.set(frame.rendezvousId, members);
      if (frame.type === RDV_SUB) {
        const others = [...members];
        members.add(from);
        for (const other of others) {
          other.engine.handleRendezvousFrame({ type: RDV_PEER, rendezvousId: frame.rendezvousId });
          from.engine.handleRendezvousFrame({ type: RDV_PEER, rendezvousId: frame.rendezvousId });
        }
      } else if (frame.type === RDV_UNSUB) {
        members.delete(from);
      } else if (frame.type === RDV_MSG) {
        for (const other of members) if (other !== from) other.engine.handleRendezvousFrame(frame);
      }
    },
    /** Hand a frame to a device as if the relay had sent it. */
    deliver(to: Device, frame: any) { to.engine.handleRendezvousFrame(frame); },
    /** A device's socket closed: like the real relay, forget it on every topic. */
    dropSocket(device: Device) { for (const members of topics.values()) members.delete(device); },
    on(rendezvousId: string) { return [...(topics.get(rendezvousId) ?? [])]; },
  };
}

interface Device {
  name: string;
  agentId: string;
  engine: any;
  events: any[];
  linkDevice: jest.Mock;
  /** Mints a prekey on every call in the real keyhive, so the tests count them. */
  getContactCard: jest.Mock;
  putDeviceName: jest.Mock;
  adoptDriveSettingsDoc: jest.Mock;
  status(rendezvousId: string): string[];
  last(rendezvousId: string, status: string): any;
  /** The devices it remembers from a link (what it will present a token for at the relay). */
  remembered(): Record<string, number>;
  /** 'remembered' and 'linked', in the order they happened. */
  order: string[];
}

function makeDevice(relay: ReturnType<typeof makeRelay>, name: string, groupId: string | null): Device {
  const events: any[] = [];
  const kv = new Map<string, any>();
  const engine: any = new DriveEngine({
    emit: (e: any) => events.push(e),
    network: { sendOverlayFrame: (frame: any) => relay.handle(device, frame) },
    kv: {
      get: async (k: string) => kv.get(k) ?? null,
      set: async (k: string, v: any) => {
        if (k === KEYS.linkedDevices) order.push('remembered');
        kv.set(k, structuredClone(v));
      },
      del: async (k: string) => { kv.delete(k); },
    },
  } as any);
  const agentId = `agent-${name}`;
  const order: string[] = [];
  const linkDevice = jest.fn(async (_agentId: string, peerGroupId?: string | null) => {
    order.push('linked');
    groupId = groupId ?? peerGroupId ?? null;
    return { userGroupId: groupId, linked: true };
  });
  const getContactCard = jest.fn(async () => `card:${agentId}`);
  engine.khOps = {
    ensureUserGroup: async () => groupId,
    getUserGroupId: async () => groupId,
    previewContactCard: async () => `card:${agentId}`,
    getContactCard,
    getIdentity: async () => ({ agentId }),
    receiveContactCard: async (card: string) => {
      const who = card.replace(/^card:/, '');
      return { agentId: who, isOwnCard: who === agentId, groupId: null };
    },
    linkDevice,
  };
  engine.ensureDriveSettingsDoc = async () => {};
  engine.driveSettingsDocId = groupId ? `settings-of-${name}` : null;
  const putDeviceName = jest.fn(async () => {});
  const adoptDriveSettingsDoc = jest.fn(async () => {});
  engine.putDeviceName = putDeviceName;
  engine.adoptDriveSettingsDoc = adoptDriveSettingsDoc;
  engine.reconcileHomeDocsAfterLink = async () => {};
  engine.addKnownFriendGroup = async () => false;
  engine.putFriendName = async () => {};
  const rdvEvents = (rid: string) => events.filter((e) => e.type === 'kh-rdv-event' && e.rendezvousId === rid);
  const device: Device = {
    name, agentId, engine, events, linkDevice, getContactCard, putDeviceName, adoptDriveSettingsDoc,
    status: (rid) => rdvEvents(rid).map((e) => e.status),
    last: (rid, status) => rdvEvents(rid).filter((e) => e.status === status).at(-1),
    remembered: () => kv.get(KEYS.linkedDevices) ?? {},
    order,
  };
  return device;
}

let nextRequest = 1;
async function request(device: Device, msg: Record<string, any>): Promise<any> {
  const id = nextRequest++;
  await device.engine.handleMessage({ ...msg, id });
  const result = device.events.find((e) => e.type === 'result' && e.id === id);
  if (!result) throw new Error(`no result for ${msg.type}`);
  if (result.error) throw new Error(result.error);
  return result.result;
}

/** The laptop shows a link; the phone opens it. Returns once the laptop is asking its user. */
async function untilAsked(opts: { ttlMs?: number } = {}) {
  const relay = makeRelay();
  const laptop = makeDevice(relay, 'laptop', 'group-phil');
  const phone = makeDevice(relay, 'phone', null);
  if (opts.ttlMs) { laptop.engine.rdvHostTtlMs = opts.ttlMs; phone.engine.rdvHostTtlMs = opts.ttlMs; }
  const { rendezvousId, key } = await request(laptop, { type: 'kh-rdv-link-create', deviceName: 'Laptop' });
  const joining: Promise<{ ok: true }> = phone.engine.rendezvousLinkJoin(rendezvousId, key, 'Phone');
  joining.catch(() => { /* asserted by the test that expects it */ });
  await waitFor(() => laptop.status(rendezvousId).includes('confirm'), 'the laptop to ask');
  await waitFor(() => phone.status(rendezvousId).includes('confirm'), 'the phone to say it is waiting for the answer');
  // Yes is the confirm message; no is walking away from the link.
  const answer = (accept: boolean) => laptop.engine.handleMessage(
    accept ? { type: 'kh-rdv-link-confirm', rendezvousId } : { type: 'kh-rdv-cancel', rendezvousId });
  return { relay, laptop, phone, rendezvousId, key, joining, answer };
}

describe('linking a device', () => {
  it('asks first, naming the device, and neither has changed anything', async () => {
    const { laptop, phone, rendezvousId } = await untilAsked();
    expect(laptop.last(rendezvousId, 'confirm').deviceName).toBe('Phone');
    // The phone says where the answer has to come from (this is what the CLI prints).
    expect(phone.last(rendezvousId, 'confirm').message).toMatch(/confirm there/i);

    expect(laptop.linkDevice).not.toHaveBeenCalled();
    expect(phone.linkDevice).not.toHaveBeenCalled();
    expect(phone.adoptDriveSettingsDoc).not.toHaveBeenCalled();
    expect(laptop.status(rendezvousId)).not.toContain('linked');
  });

  it('links both ways once the person confirms', async () => {
    const { relay, laptop, phone, rendezvousId, joining, answer } = await untilAsked();
    // Asked, not answered: neither presents anything for the other yet.
    expect(laptop.remembered()).toEqual({});
    expect(phone.remembered()).toEqual({});
    await answer(true);
    await expect(joining).resolves.toEqual({ ok: true });

    // The laptop added the phone (which had no group of its own); the phone adopted the laptop's.
    expect(laptop.linkDevice).toHaveBeenCalledWith(phone.agentId, null);
    expect(phone.linkDevice).toHaveBeenCalledWith(laptop.agentId, 'group-phil');
    expect(phone.adoptDriveSettingsDoc).toHaveBeenCalledWith('settings-of-laptop');
    expect(laptop.putDeviceName).toHaveBeenCalledWith(phone.agentId, 'Phone');
    expect(laptop.putDeviceName).toHaveBeenCalledWith(laptop.agentId, 'Laptop');
    expect(laptop.status(rendezvousId).at(-1)).toBe('linked');
    expect(phone.status(rendezvousId).at(-1)).toBe('linked');
    // Each remembers the other from the link — which is how the relay will
    // introduce them before the group has reached the phone — and did so
    // before it asked keyhive to link.
    expect(Object.keys(laptop.remembered())).toEqual([phone.agentId]);
    expect(Object.keys(phone.remembered())).toEqual([laptop.agentId]);
    expect(laptop.order).toEqual(['remembered', 'linked']);
    expect(phone.order).toEqual(['remembered', 'linked']);
    // Both have left the topic, and neither keeps a session.
    expect(relay.on(rendezvousId)).toEqual([]);
    expect(laptop.engine.rdvSessions.size + phone.engine.rdvSessions.size).toBe(0);
  });

  it('adds nothing when the person says it is not their device', async () => {
    const { relay, laptop, phone, rendezvousId, joining, answer } = await untilAsked();
    await answer(false);
    await expect(joining).rejects.toThrow(/did not accept/);
    expect(laptop.linkDevice).not.toHaveBeenCalled();
    expect(phone.linkDevice).not.toHaveBeenCalled();
    expect(phone.adoptDriveSettingsDoc).not.toHaveBeenCalled();
    expect(phone.status(rendezvousId).at(-1)).toBe('error');
    expect(relay.on(rendezvousId)).toEqual([]);
    // Neither will present anything for the other at the relay.
    expect(laptop.remembered()).toEqual({});
    expect(phone.remembered()).toEqual({});
    // The answer was final: saying yes afterwards does nothing.
    await answer(true);
    expect(laptop.linkDevice).not.toHaveBeenCalled();
  });

  it('asks about the first device only: a second one holding the link cannot take its place', async () => {
    const { relay, laptop, phone, rendezvousId, key, joining, answer } = await untilAsked();
    // Someone else has the link too, and asks while the question is on screen.
    const intruder = makeDevice(relay, 'intruder', null);
    const intruding: Promise<unknown> = intruder.engine.rendezvousLinkJoin(rendezvousId, key, 'Not the phone');
    intruding.catch(() => {});
    await waitFor(() => intruder.status(rendezvousId).includes('confirm'), 'the intruder to have sent its card');
    await tick(20);

    // The laptop is still asking about the phone, and only about the phone.
    expect(laptop.status(rendezvousId).filter((s) => s === 'confirm')).toHaveLength(1);
    expect(laptop.last(rendezvousId, 'confirm').deviceName).toBe('Phone');
    await answer(true);
    await expect(joining).resolves.toEqual({ ok: true });
    expect(laptop.linkDevice).toHaveBeenCalledTimes(1);
    expect(laptop.linkDevice).toHaveBeenCalledWith(phone.agentId, null);
  });

  it('a link nobody completed stops working', async () => {
    const relay = makeRelay();
    const laptop = makeDevice(relay, 'laptop', 'group-phil');
    laptop.engine.rdvHostTtlMs = 40;
    const { rendezvousId, key } = await request(laptop, { type: 'kh-rdv-link-create', deviceName: 'Laptop' });
    await waitFor(() => laptop.status(rendezvousId).includes('expired'), 'the link to expire');
    expect(laptop.engine.rdvSessions.has(rendezvousId)).toBe(false);
    expect(relay.on(rendezvousId)).toEqual([]);

    // Opening it afterwards reaches nobody.
    const phone = makeDevice(relay, 'phone', null);
    const joining: Promise<unknown> = phone.engine.rendezvousLinkJoin(rendezvousId, key, 'Phone');
    joining.catch(() => {});
    await tick(60);
    expect(laptop.status(rendezvousId)).not.toContain('confirm');
    expect(phone.status(rendezvousId)).toEqual(['waiting']);
    await phone.engine.handleMessage({ type: 'kh-rdv-cancel', rendezvousId });
  });

  it('a question nobody answered expires too, and tells the waiting device no', async () => {
    const { laptop, phone, rendezvousId, joining } = await untilAsked({ ttlMs: 150 });
    await expect(joining).rejects.toThrow(/did not accept/);
    await waitFor(() => laptop.status(rendezvousId).includes('expired'), 'the link to expire');
    expect(laptop.linkDevice).not.toHaveBeenCalled();
    expect(phone.linkDevice).not.toHaveBeenCalled();
  });

  it('a device is not fooled by its own message handed back to it', async () => {
    const relay = makeRelay();
    const laptop = makeDevice(relay, 'laptop', 'group-phil');
    const { rendezvousId } = await request(laptop, { type: 'kh-rdv-link-create', deviceName: 'Laptop' });
    // Something joins the topic, so the laptop sends its card …
    relay.deliver(laptop, { type: RDV_PEER, rendezvousId });
    await waitFor(() => relay.sent.some((s) => s.from === laptop && s.frame.type === RDV_MSG), 'the laptop to send its card');
    const own = relay.sent.find((s) => s.from === laptop && s.frame.type === RDV_MSG)!.frame;
    // … and the relay hands that very frame back, as if it were the other device's.
    relay.deliver(laptop, own);
    await tick(30);
    expect(laptop.status(rendezvousId)).not.toContain('confirm');
    expect(laptop.status(rendezvousId)).not.toContain('receiving');
    // The session is still there for the real device: a reflected frame cancels nothing.
    expect(laptop.engine.rdvSessions.has(rendezvousId)).toBe(true);
    await laptop.engine.handleMessage({ type: 'kh-rdv-cancel', rendezvousId });
  });

  it('the device showing the link is still found after its relay socket reopens', async () => {
    const relay = makeRelay();
    const laptop = makeDevice(relay, 'laptop', 'group-phil');
    const { rendezvousId, key } = await request(laptop, { type: 'kh-rdv-link-create', deviceName: 'Laptop' });
    // The socket closed and a new one opened: the relay no longer has the laptop on the topic.
    relay.dropSocket(laptop);
    laptop.engine.resubscribeRendezvous();

    const phone = makeDevice(relay, 'phone', null);
    const joining: Promise<unknown> = phone.engine.rendezvousLinkJoin(rendezvousId, key, 'Phone');
    joining.catch(() => {});
    await waitFor(() => laptop.status(rendezvousId).includes('confirm'), 'the laptop to ask');
    expect(laptop.last(rendezvousId, 'confirm').deviceName).toBe('Phone');
    await laptop.engine.handleMessage({ type: 'kh-rdv-cancel', rendezvousId });
  });
});

describe('a friend link', () => {
  it('stops working when nobody opened it in time', async () => {
    const relay = makeRelay();
    const alice = makeDevice(relay, 'alice', 'group-alice');
    alice.engine.rdvHostTtlMs = 40;
    const { rendezvousId } = await request(alice, { type: 'kh-rdv-create-share', displayName: 'Alice' });
    await waitFor(() => alice.status(rendezvousId).includes('expired'), 'the link to expire');
    expect(alice.engine.rdvSessions.has(rendezvousId)).toBe(false);
    expect(relay.on(rendezvousId)).toEqual([]);
  });

  /** Bob opens Alice's link. Not awaited: the receive only returns once the exchange is over. */
  function open(bob: Device, rendezvousId: string, key: string): void {
    void bob.engine.handleMessage({ type: 'kh-rdv-receive', id: nextRequest++, rendezvousId, key, displayName: 'Bob' });
  }

  it('still works after the relay socket of the device showing it reopens', async () => {
    // A phone that showed the link and went off to a chat app to send it: in
    // the background it stops answering the relay's pings, the relay closes its
    // socket — and forgets it on the topic — and it reconnects on coming back.
    const relay = makeRelay();
    const alice = makeDevice(relay, 'alice', 'group-alice');
    const { rendezvousId, key } = await request(alice, { type: 'kh-rdv-create-share', displayName: 'Alice' });
    relay.dropSocket(alice);
    alice.engine.resubscribeRendezvous();

    const bob = makeDevice(relay, 'bob', 'group-bob');
    open(bob, rendezvousId, key);
    await waitFor(() => bob.status(rendezvousId).includes('received'), 'Bob to add Alice');
    await waitFor(() => alice.status(rendezvousId).includes('received'), 'Alice to add Bob');
    expect(alice.last(rendezvousId, 'received').friendGroupId).toBe('group-bob');
    expect(alice.getContactCard).toHaveBeenCalledTimes(1);
    expect(relay.on(rendezvousId)).toEqual([]);
  });

  it('a friend waiting on the link is found again when both sockets reopen', async () => {
    const relay = makeRelay();
    const alice = makeDevice(relay, 'alice', 'group-alice');
    const { rendezvousId, key } = await request(alice, { type: 'kh-rdv-create-share', displayName: 'Alice' });
    relay.dropSocket(alice); // Alice is away …
    const bob = makeDevice(relay, 'bob', 'group-bob');
    open(bob, rendezvousId, key);
    await waitFor(() => bob.status(rendezvousId).includes('waiting'), 'Bob to wait');
    relay.dropSocket(bob); // … and Bob's socket drops while he waits.
    alice.engine.resubscribeRendezvous();
    bob.engine.resubscribeRendezvous();
    await waitFor(() => bob.status(rendezvousId).includes('received'), 'Bob to add Alice');
    await waitFor(() => alice.status(rendezvousId).includes('received'), 'Alice to add Bob');
  });

  it('meeting the friend again re-sends the same card, and mints no second one', async () => {
    // After a re-subscribe the relay announces a friend who is still on the
    // topic a second time. Every card minted spends a prekey meant for one contact.
    const relay = makeRelay();
    const alice = makeDevice(relay, 'alice', 'group-alice');
    const { rendezvousId } = await request(alice, { type: 'kh-rdv-create-share', displayName: 'Alice' });
    const cardsSent = () => relay.sent.filter((s) => s.from === alice && s.frame.type === RDV_MSG).length;
    relay.deliver(alice, { type: RDV_PEER, rendezvousId });
    await waitFor(() => cardsSent() === 1, 'the first card');
    relay.deliver(alice, { type: RDV_PEER, rendezvousId });
    await waitFor(() => cardsSent() === 2, 'the card again');
    expect(alice.getContactCard).toHaveBeenCalledTimes(1);
    await alice.engine.handleMessage({ type: 'kh-rdv-cancel', rendezvousId });
  });
});
