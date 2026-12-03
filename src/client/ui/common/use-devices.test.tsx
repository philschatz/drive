// use-devices pulls in worker-api (import.meta, a real Worker); the pure
// function under test needs none of it.
jest.mock('../worker-api');

import { deviceStatusesFromPeers, mostConnectedStatus } from './use-devices';

const KEY = 'tUakwkAvGgclyhSdcw0sPKbDexSAguoN204IoFttT9M=';

describe('deviceStatusesFromPeers', () => {
  it('keys a device by its agentId, whatever the peerId suffix', () => {
    const statuses = deviceStatusesFromPeers([`${KEY}-drive-e74z497r`], {});
    expect(statuses).toEqual({ [KEY]: { online: true, transport: 'relay' } });
  });

  it('reports direct when either of a device\'s two peerIds is direct', () => {
    // After a peer reloads, its old peerId can linger beside the new one. The
    // last one iterated used to win, so a direct device could read as relayed.
    const stale = `${KEY}-drive-old00000`;
    const live = `${KEY}-drive-new00000`;
    const transports = { [live]: 'direct' as const, [stale]: 'relay' as const };

    expect(deviceStatusesFromPeers([live, stale], transports)[KEY].transport).toBe('direct');
    expect(deviceStatusesFromPeers([stale, live], transports)[KEY].transport).toBe('direct');
  });

  it('leaves a device with no connected peerId out of the map (offline)', () => {
    expect(deviceStatusesFromPeers([], {})).toEqual({});
  });

  it('gives an offline device that was heard from its last-seen time', () => {
    expect(deviceStatusesFromPeers([], {}, { [KEY]: 1_700_000_000_000 }))
      .toEqual({ [KEY]: { online: false, lastSeen: 1_700_000_000_000 } });
  });

  it('shows no last-seen time for a device that is connected', () => {
    // The engine keeps a time for connected devices too (up to a minute old);
    // it is not what an online row is about.
    const statuses = deviceStatusesFromPeers([`${KEY}-drive-e74z497r`], {}, { [KEY]: 1_700_000_000_000 });
    expect(statuses).toEqual({ [KEY]: { online: true, transport: 'relay' } });
  });
});

describe('mostConnectedStatus', () => {
  it('is the best-connected of the devices', () => {
    const statuses = {
      a: { online: true, transport: 'relay' as const },
      b: { online: true, transport: 'direct' as const },
      c: { online: false, lastSeen: 5 },
    };
    expect(mostConnectedStatus(statuses, ['a', 'b', 'c'])).toEqual({ online: true, transport: 'direct' });
    expect(mostConnectedStatus(statuses, ['c', 'a'])).toEqual({ online: true, transport: 'relay' });
  });

  it('with none online, was last seen when its most recent device was', () => {
    const statuses = { a: { online: false, lastSeen: 100 }, b: { online: false, lastSeen: 900 }, c: { online: false } };
    expect(mostConnectedStatus(statuses, ['a', 'b', 'c', 'unknown'])).toEqual({ online: false, lastSeen: 900 });
  });

  it('is plain offline when no device was ever seen', () => {
    expect(mostConnectedStatus({ c: { online: false } }, ['c', 'unknown'])).toEqual({ online: false });
    expect(mostConnectedStatus({}, [])).toEqual({ online: false });
  });
});
