/**
 * The last-seen tracker (src/shared/peer-last-seen.ts): what time a device is
 * given when it disappears, and what is stored and pushed, and when.
 */
import { PeerLastSeen, type LastSeenMap } from '../src/shared/peer-last-seen';

const ANA_1 = 'ana-drive-boot1';
const ANA_2 = 'ana-drive-boot2';
const BEN = 'ben-drive-boot1';

function setup(stored?: unknown) {
  let clock = 1_000;
  const saved: LastSeenMap[] = [];
  const announced: LastSeenMap[] = [];
  const tracker = new PeerLastSeen({
    stored,
    save: (seen) => { saved.push(seen); },
    announce: (seen) => { announced.push(seen); },
    now: () => clock,
  });
  return { tracker, saved, announced, at: (ms: number) => { clock = ms; } };
}

describe('PeerLastSeen', () => {
  it('gives a device that disappears the time of its last message, not of the disconnect', () => {
    const { tracker, saved, announced, at } = setup();
    at(1_000); tracker.connected(ANA_1);
    at(2_000); tracker.heard(ANA_1);
    at(5_000); tracker.heard(ANA_1);
    // The session ends hours later: this device slept, and its relay socket
    // reopening is what ended it. Ana was last really there at 5 s.
    at(9_000_000); tracker.disconnected(ANA_1);

    expect(announced).toEqual([{ ana: 5_000 }]);
    expect(saved).toEqual([{ ana: 5_000 }]);
  });

  it('counts the handshake itself as hearing from the device', () => {
    const { tracker, announced, at } = setup();
    at(4_000); tracker.connected(ANA_1);
    at(4_500); tracker.disconnected(ANA_1);
    expect(announced).toEqual([{ ana: 4_000 }]);
  });

  it('keeps a device online while another boot of it is connected', () => {
    const { tracker, saved, announced, at } = setup();
    at(1_000); tracker.connected(ANA_1);
    // Ana reloads: the new boot connects before the old one has timed out.
    at(2_000); tracker.connected(ANA_2);
    at(3_000); tracker.disconnected(ANA_1);
    expect(announced).toEqual([]);
    expect(saved).toEqual([]);

    at(6_000); tracker.heard(ANA_2);
    at(7_000); tracker.disconnected(ANA_2);
    expect(announced).toEqual([{ ana: 6_000 }]);
  });

  it('tracks each device by itself', () => {
    const { tracker, announced, at } = setup();
    at(1_000); tracker.connected(ANA_1);
    at(1_500); tracker.connected(BEN);
    at(2_000); tracker.heard(BEN);
    at(3_000); tracker.disconnected(ANA_1);
    expect(announced).toEqual([{ ana: 1_000 }]);
    at(4_000); tracker.disconnected(BEN);
    expect(announced[1]).toEqual({ ana: 1_000, ben: 2_000 });
  });

  it('ignores a peer that was never connected', () => {
    const { tracker, saved, announced } = setup();
    tracker.heard(ANA_1);
    tracker.disconnected(ANA_1);
    tracker.flush();
    expect(saved).toEqual([]);
    expect(announced).toEqual([]);
  });

  it('stores connected devices on a flush, only when something changed, and pushes nothing', () => {
    const { tracker, saved, announced, at } = setup();
    at(1_000); tracker.connected(ANA_1);
    tracker.flush();
    expect(saved).toEqual([{ ana: 1_000 }]);

    tracker.flush(); // nothing heard since
    expect(saved).toHaveLength(1);

    at(8_000); tracker.heard(ANA_1);
    tracker.flush();
    expect(saved).toEqual([{ ana: 1_000 }, { ana: 8_000 }]);
    // The UI shows a connected device as online; its time is not news.
    expect(announced).toEqual([]);
  });

  it('starts from what an earlier run stored, and replaces it when the device is seen again', () => {
    const { tracker, announced, at } = setup({ ana: 500, ben: 700 });
    expect(tracker.current()).toEqual({ ana: 500, ben: 700 });
    at(9_000); tracker.connected(ANA_1);
    at(9_500); tracker.disconnected(ANA_1);
    expect(announced).toEqual([{ ana: 9_000, ben: 700 }]);
  });

  it('reads nothing from a stored value that is not a map of times', () => {
    expect(setup('nonsense').tracker.current()).toEqual({});
    expect(setup([1, 2]).tracker.current()).toEqual({});
    expect(setup({ ana: 'yesterday', ben: 700, cy: Infinity }).tracker.current()).toEqual({ ben: 700 });
  });

  it('hands out copies, so a caller cannot change the record', () => {
    const { tracker } = setup({ ana: 500 });
    tracker.current().ana = 1;
    expect(tracker.current()).toEqual({ ana: 500 });
  });

  it('prunes devices that are no longer related, but never one that is connected', () => {
    const { tracker, saved, announced, at } = setup({ ana: 500, ben: 700, cy: 900 });
    at(2_000); tracker.connected(BEN);
    tracker.prune((device) => device === 'ana');
    // cy is dropped; ben is not related either, but is connected right now.
    expect(announced).toEqual([{ ana: 500, ben: 700 }]);
    expect(saved).toEqual([{ ana: 500, ben: 700 }]);

    tracker.prune((device) => device === 'ana'); // nothing left to drop
    expect(announced).toHaveLength(1);
  });
});
