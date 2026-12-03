/**
 * When this device last heard from each other device — what a row shows for a
 * device that is not connected ("3 hours ago" where it used to say "Offline").
 *
 * **Last seen is the last message received**, not the moment of the
 * disconnect. A disconnect is not always the peer leaving: when this device's
 * own relay socket reopens, the engine ends every session itself
 * (`channel.resetAll()`), and after a sleep or a network drop that is long
 * after the peer was really there — stamping "now" would claim a friend was
 * here a few seconds ago. Connected devices send each other a keyhive sync
 * check every `syncRequestInterval` (2 s), so the last message is within a
 * couple of seconds of a real departure, and right in the other cases without
 * modelling them. That steady traffic is the assumption this rests on
 * (`tests/e2ee-reconnect.test.ts` pins it): were a peer to go quiet while
 * connected, its time would read too early, never too late.
 *
 * Keyed by **device** (the agentId in a peerId), because a peerId names one
 * boot: a device that reloaded is briefly connected twice, and is gone only
 * when its last boot is.
 *
 * Device-local. The map is this device's own observation: it is stored under
 * `PEER_LAST_SEEN_KEY` (a `cache:` key — never backed up, never restored),
 * pushed to this device's UI, and sent to no peer.
 *
 * Pure: the engine supplies the clock, the storage and the push.
 */
import { agentIdOfPeerId } from './peer-id';

/** Device agentId → epoch ms this device last heard from it. */
export type LastSeenMap = Record<string, number>;

export interface PeerLastSeenOptions {
  /** What an earlier run stored. Anything that is not a map of times is ignored. */
  stored?: unknown;
  /** Persist the whole map. */
  save(seen: LastSeenMap): void;
  /** Tell the UI: a device went offline, or entries were dropped. */
  announce(seen: LastSeenMap): void;
  now?: () => number;
}

/** Keep only what a stored map can legitimately hold: finite times by device. */
function readStored(stored: unknown): LastSeenMap {
  const seen: LastSeenMap = {};
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return seen;
  for (const [device, at] of Object.entries(stored)) {
    if (typeof at === 'number' && Number.isFinite(at)) seen[device] = at;
  }
  return seen;
}

export class PeerLastSeen {
  private readonly seen: LastSeenMap;
  /** The connected peerIds of each connected device. */
  private readonly boots = new Map<string, Set<string>>();
  /** Each connected device's last message. In memory until it leaves, or the next flush. */
  private readonly heardAt = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly opts: PeerLastSeenOptions) {
    this.seen = readStored(opts.stored);
    this.now = opts.now ?? Date.now;
  }

  /** The map as it stands. A connected device's entry may be up to a flush old. */
  current(): LastSeenMap {
    return { ...this.seen };
  }

  /** The secure channel announced this peer: its handshake just proved its key. */
  connected(peerId: string): void {
    const device = agentIdOfPeerId(peerId);
    let boots = this.boots.get(device);
    if (!boots) this.boots.set(device, boots = new Set());
    boots.add(peerId);
    this.heardAt.set(device, this.now());
  }

  /** A message from this peer opened on the secure channel. Called per message: a map write, nothing else. */
  heard(peerId: string): void {
    const device = agentIdOfPeerId(peerId);
    if (this.boots.has(device)) this.heardAt.set(device, this.now());
  }

  /**
   * This peer is gone. When it was the device's last boot, the device is
   * offline: its last message becomes its last-seen time, stored and announced.
   */
  disconnected(peerId: string): void {
    const device = agentIdOfPeerId(peerId);
    const boots = this.boots.get(device);
    if (!boots?.delete(peerId)) return;
    if (boots.size > 0) return;
    this.boots.delete(device);
    const at = this.heardAt.get(device);
    this.heardAt.delete(device);
    if (at !== undefined) this.seen[device] = at;
    this.opts.save(this.current());
    this.opts.announce(this.current());
  }

  /**
   * Store the connected devices' times. Nothing announces a tab being closed,
   * so this is what a device that was connected then is left with. No push to
   * the UI: it shows those devices as online.
   */
  flush(): void {
    let changed = false;
    for (const [device, at] of this.heardAt) {
      if (this.seen[device] === at) continue;
      this.seen[device] = at;
      changed = true;
    }
    if (changed) this.opts.save(this.current());
  }

  /** Drop the devices `keep` rejects (no longer related to this one), unless connected right now. */
  prune(keep: (device: string) => boolean): void {
    let changed = false;
    for (const device of Object.keys(this.seen)) {
      if (this.boots.has(device) || keep(device)) continue;
      delete this.seen[device];
      changed = true;
    }
    if (!changed) return;
    this.opts.save(this.current());
    this.opts.announce(this.current());
  }
}
