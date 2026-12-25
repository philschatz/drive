/**
 * engine-presence.ts sends one presence message past automerge-repo's Presence
 * class: a snapshot of our state, to make a peer answer with its own (the class
 * only does that by itself the first time it hears from a peer). To do so it
 * wraps the message under the key the class uses, which the package does not
 * export. This pins that key, and the message's shape, against the class that
 * is installed: if either moves in an upgrade, this fails instead of presence
 * quietly never recovering.
 */
import { EventEmitter } from 'eventemitter3';
import { Presence } from '@automerge/automerge-repo';
import { PRESENCE_MESSAGE_MARKER } from '../src/shared/engine-presence';

/** What Presence needs of a document handle: `broadcast`, and the `ephemeral-message` event. */
function fakeHandle() {
  const handle = new EventEmitter() as EventEmitter & { broadcast(message: unknown): void; sent: any[] };
  handle.sent = [];
  handle.broadcast = (message) => { handle.sent.push(message); };
  return handle;
}

const SENDER = 'ab'.repeat(32);
const ORIGIN = 'peer-b';

describe('the presence announce the engine sends by hand', () => {
  let presence: any;
  afterEach(() => { presence?.stop(); });

  it('uses the key the Presence class wraps its own messages under', () => {
    const handle = fakeHandle();
    presence = new Presence({ handle: handle as any });
    presence.start({ initialState: { focus: 'a' }, heartbeatMs: 60_000 });

    // The class's own first message is the same snapshot the engine builds.
    expect(handle.sent).toEqual([{ [PRESENCE_MESSAGE_MARKER]: { type: 'snapshot', state: { focus: 'a' } } }]);
  });

  it('is taken by a receiving Presence as that peer\'s state', () => {
    const handle = fakeHandle();
    presence = new Presence({ handle: handle as any });
    presence.start({ initialState: {}, heartbeatMs: 60_000 });
    const snapshots: any[] = [];
    presence.on('snapshot', (e: any) => snapshots.push(e));

    // Exactly what announcePresence broadcasts, as the receiving handle delivers it.
    const announced = { [PRESENCE_MESSAGE_MARKER]: { type: 'snapshot', state: { focus: 'title', cursor: 3 } } };
    handle.emit('ephemeral-message', { message: announced, senderId: SENDER, originId: ORIGIN });

    expect(snapshots).toEqual([{ type: 'snapshot', senderId: SENDER, originId: ORIGIN, state: { focus: 'title', cursor: 3 } }]);
    const states = Object.values(presence.getPeerStates().value) as any[];
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ senderId: SENDER, originId: ORIGIN, value: { focus: 'title', cursor: 3 } });
  });

  it('a message under any other key is not presence at all', () => {
    const handle = fakeHandle();
    presence = new Presence({ handle: handle as any });
    presence.start({ initialState: {}, heartbeatMs: 60_000 });

    handle.emit('ephemeral-message', {
      message: { presence: { type: 'snapshot', state: { focus: 'title' } } }, senderId: SENDER, originId: ORIGIN,
    });

    expect(Object.keys(presence.getPeerStates().value)).toHaveLength(0);
  });
});
