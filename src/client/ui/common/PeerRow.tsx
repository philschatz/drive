/**
 * PeerRow — the one row for a person or a device, and how reachable they are.
 *
 * The device list, the Sharing page and Friends all list things that can be
 * *offline*, and used to spell the same row out three times: the peer dot, the
 * name (or a muted short id), and a word for how it is reachable. This is that
 * row, so the three read alike and a change to what "reachable" says lands once.
 *
 * The status text is the tri-state of member/device rows — as opposed to the
 * live-peer lists (the connection sheet, Debugging), where nothing is offline
 * and the transport alone is named:
 *
 *   P2P          online, on a direct channel
 *   Via relay    online, relayed
 *   3 hours ago  offline: when this device last heard from it, in place of the
 *                word "Offline" — the grey dot already says that, and the row
 *                stays one line on a phone
 *   Offline      offline, and never heard from
 *
 * A group's status (a friend, a member with several devices) is its
 * most-connected device, or failing that the most recently seen one — see
 * `mostConnectedStatus`.
 *
 * What differs between the pages comes in as props: `detail` (the supporting
 * line), `end` (what trails the status — a role), `start` (in place of the dot,
 * for a row that is not a peer: this device). Omit `status` to show no
 * reachability at all.
 */
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { PeerDot } from './PeerDot';
import type { DeviceStatus } from './use-devices';
import { relativeTime } from '../../../shared/relative-time';

/** How often an offline row's "… ago" is re-read against the clock. */
const LAST_SEEN_REFRESH_MS = 30_000;

/** The time an offline status was last seen, if it is offline and ever was. */
function lastSeenOf(status: DeviceStatus | undefined): number | undefined {
  return status && !status.online ? status.lastSeen : undefined;
}

/** "3 hours ago". Never in the future: a time a moment ahead of this clock is "now". */
function ago(lastSeen: number): string {
  return relativeTime(Math.min(lastSeen, Date.now()));
}

/** The status text of a row: `P2P` | `Via relay` | `3 hours ago` | `Offline`. */
export function peerStatusText(status: DeviceStatus): string {
  if (status.online) return status.transport === 'direct' ? 'P2P' : 'Via relay';
  const lastSeen = lastSeenOf(status);
  return lastSeen === undefined ? 'Offline' : ago(lastSeen);
}

/** The tooltip of that text. The row drops the words "last seen", so they are here, with the date. */
export function peerStatusTitle(status: DeviceStatus): string | undefined {
  const lastSeen = lastSeenOf(status);
  if (lastSeen === undefined) return undefined;
  return `Last seen ${ago(lastSeen)} · ${new Date(lastSeen).toLocaleString()}`;
}

/** Re-render on a timer while `active`: a relative time goes stale by standing still. */
function useClockTick(active: boolean): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setTick((n) => n + 1), LAST_SEEN_REFRESH_MS);
    return () => clearInterval(id);
  }, [active]);
}

export type PeerRowProps = Omit<JSX.IntrinsicElements['md-list-item'], 'name' | 'start' | 'end'> & {
  /** Colours the dot: a user-group id where known, else a device agentId (see PeerDot). */
  identityKey: string;
  /** The friendly name, when there is one. */
  name?: string;
  /** Shown muted in its place when there is not — a shortened id. */
  placeholder: string;
  /** Reachability. Omit for a row that shows none (this device; a list given no statuses). */
  status?: DeviceStatus;
  /** Replaces the peer dot, for a row that is not a peer. */
  start?: ComponentChildren;
  /** The supporting line. */
  detail?: ComponentChildren;
  /** Trails the status text: a role. */
  end?: ComponentChildren;
  /** `data-testid` of the status text. */
  statusTestId?: string;
};

export function PeerRow({
  identityKey, name, placeholder, status, start, detail, end, statusTestId, ...rest
}: PeerRowProps) {
  useClockTick(lastSeenOf(status) !== undefined);

  return (
    <md-list-item type="button" {...rest}>
      <span slot="start" className="inline-flex items-center justify-center w-6">
        {start ?? (
          <PeerDot
            identityKey={identityKey}
            online={status?.online ?? false}
            direct={status?.transport === 'direct'}
            label={name || identityKey}
            sizeClass="w-2.5 h-2.5"
          />
        )}
      </span>

      <div slot="headline" className={name ? undefined : 'text-muted-foreground'} title={identityKey}>
        {name || placeholder}
      </div>

      {detail && <div slot="supporting-text">{detail}</div>}

      {(status || end) && (
        <span slot="end" className="flex items-center gap-2">
          {status && (
            <span
              className="text-xs text-muted-foreground whitespace-nowrap"
              data-testid={statusTestId}
              title={peerStatusTitle(status)}
            >
              {peerStatusText(status)}
            </span>
          )}
          {end}
        </span>
      )}
    </md-list-item>
  );
}
