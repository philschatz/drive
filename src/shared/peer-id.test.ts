import { agentIdOfPeerId, newestPeerPerAgent, presencePeerId } from './peer-id';

const KEY = 'tUakwkAvGgclyhSdcw0sPKbDexSAguoN204IoFttT9M=';

describe('agentIdOfPeerId', () => {
  it('is the base64 verifying key in front of the first "-"', () => {
    expect(agentIdOfPeerId(`${KEY}-drive`)).toBe(KEY);
  });

  it('ignores the per-boot random component the bridge appends', () => {
    // automerge-repo-keyhive >= 0.4 builds `<key>-<label>-<8 random chars>`,
    // new on every engine boot, so only the prefix identifies the device.
    expect(agentIdOfPeerId(`${KEY}-drive-e74z497r`)).toBe(KEY);
    expect(agentIdOfPeerId(`${KEY}-caldav-server-9nimq520`)).toBe(KEY);
  });

  it('returns a bare id unchanged (the relay has no suffix)', () => {
    expect(agentIdOfPeerId(KEY)).toBe(KEY);
  });
});

describe('newestPeerPerAgent', () => {
  it('keeps one peerId per device: the most recently seen', () => {
    // A peer that reloads comes back under a new peerId while its old one is
    // still inside the presence stale window; only the new one is the device.
    const lastSeen = new Map([
      [`${KEY}-drive-old00000`, 1000],
      [`${KEY}-drive-new00000`, 5000],
      ['OTHERKEY=-drive-aaaaaaaa', 2000],
    ]);
    const kept = newestPeerPerAgent(lastSeen.keys(), lastSeen);
    expect([...kept].sort()).toEqual(['OTHERKEY=-drive-aaaaaaaa', `${KEY}-drive-new00000`].sort());
  });

  it('only considers the peers it is given (already-stale ids stay out)', () => {
    const lastSeen = new Map([
      [`${KEY}-drive-old00000`, 9000],
      [`${KEY}-drive-new00000`, 5000],
    ]);
    // The caller passes the fresh set; an id not in it can never be picked,
    // even if its lastSeen is newer.
    expect([...newestPeerPerAgent([`${KEY}-drive-new00000`], lastSeen)]).toEqual([`${KEY}-drive-new00000`]);
  });

  it('is a no-op when every device has a single peerId', () => {
    const lastSeen = new Map([['A=-drive', 1], ['B=-drive', 2]]);
    expect([...newestPeerPerAgent(lastSeen.keys(), lastSeen)].sort()).toEqual(['A=-drive', 'B=-drive']);
  });
});

describe('presencePeerId', () => {
  // The hex of KEY's 32 bytes: what the link reports as a presence message's signer.
  const KEY_HEX = Buffer.from(KEY, 'base64').toString('hex');

  it('is the claimed peerId when its device key is the one that signed', () => {
    expect(presencePeerId({ senderId: KEY_HEX, originId: `${KEY}-drive-e74z497r` })).toBe(`${KEY}-drive-e74z497r`);
    expect(presencePeerId({ senderId: KEY_HEX.toUpperCase(), originId: `${KEY}-drive-e74z497r` })).toBe(`${KEY}-drive-e74z497r`);
  });

  it('is null for a peerId that names another device than the signer', () => {
    // `originId` is whatever the sender put in the message. A member of the
    // document could put a friend's peerId there to show up as that friend.
    const other = Buffer.alloc(32, 7).toString('base64');
    expect(presencePeerId({ senderId: KEY_HEX, originId: `${other}-drive-aaaaaaaa` })).toBeNull();
  });

  it('is null when either half is missing or malformed', () => {
    expect(presencePeerId({ senderId: KEY_HEX })).toBeNull();
    expect(presencePeerId({ originId: `${KEY}-drive-e74z497r` })).toBeNull();
    expect(presencePeerId({ senderId: KEY, originId: `${KEY}-drive-e74z497r` })).toBeNull(); // base64, not hex
    expect(presencePeerId({ senderId: KEY_HEX.slice(2), originId: `${KEY}-drive-e74z497r` })).toBeNull();
    expect(presencePeerId({ senderId: 7, originId: {} })).toBeNull();
  });
});
