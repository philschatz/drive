/**
 * useDevices — shared device-list data hook.
 *
 * Owns the device list: the initial `listDevices()` fetch, a live refresh on
 * rendezvous-link completion and keyhive state changes, and a remove handler.
 * Callers pass `onError`/`onMessage` so each page keeps control of how results are
 * surfaced — the Settings page hands them straight to `showError`/`showToast`, but
 * the hook must not assume that.
 */

import { useState, useEffect, useCallback, useRef, useMemo } from 'preact/hooks';
import {
  listDevices,
  removeDevice as apiRemoveDevice,
  changeDeviceRole as apiChangeDeviceRole,
  onKeyhiveStateChanged,
  onRendezvousEvent,
  type DeviceInfo,
} from './keyhive-api';
import { usePeerList, usePeerTransports, usePeerLastSeen, onDeviceNamesUpdated, type PeerTransport } from '../worker-api';
import { getDeviceName } from '../device-names';
import { generateDefaultDeviceName } from '../lib/device-name';
import { agentIdOfPeerId } from '../../../shared/peer-id';

export function useDevices(opts?: {
  onError?: (msg: string) => void;
  onMessage?: (msg: string) => void;
}) {
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  // Keep callbacks in a ref so refresh stays stable and the subscription
  // effect doesn't re-run every render.
  const cb = useRef(opts);
  cb.current = opts;

  const refresh = useCallback(async () => {
    try {
      const list = await listDevices();
      // Enrich each row with its friendly name from the device-names cache. A
      // remote device only has a name if we learned it at link time (no default
      // — we can't sniff another device's browser); our own row falls back to a
      // generated default so it always reads as "💻 Chrome" until renamed.
      setDevices(list.map(d => ({
        ...d,
        name: getDeviceName(d.agentId) || (d.isMe ? generateDefaultDeviceName() : undefined),
      })));
    } catch (err: any) {
      cb.current?.onError?.(err.message);
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  // Refresh when a link completes, membership syncs over the relay, or a device
  // name arrives (the peer's name is pushed just after linkDevice on both sides).
  useEffect(() => {
    const offRdv = onRendezvousEvent((e) => { if (e.status === 'linked') refresh(); });
    const offState = onKeyhiveStateChanged(() => refresh());
    const offNames = onDeviceNamesUpdated(() => refresh());
    return () => { offRdv(); offState(); offNames(); };
  }, [refresh]);

  const removeDevice = useCallback(async (agentId: string) => {
    try {
      await apiRemoveDevice(agentId);
      cb.current?.onMessage?.('Device removed.');
      await refresh();
    } catch (err: any) {
      cb.current?.onError?.('Failed to remove device: ' + err.message);
    }
  }, [refresh]);

  const changeDeviceRole = useCallback(async (agentId: string, newRole: string) => {
    try {
      await apiChangeDeviceRole(agentId, newRole);
      cb.current?.onMessage?.('Device access updated.');
      await refresh();
    } catch (err: any) {
      cb.current?.onError?.('Failed to change device access: ' + err.message);
    }
  }, [refresh]);

  return { devices, refresh, removeDevice, changeDeviceRole };
}

export interface DeviceStatus {
  online: boolean;
  /** Transport when online: 'direct' WebRTC channel or via the relay. */
  transport?: PeerTransport;
  /**
   * When offline: the last time this device heard from it (epoch ms), if it
   * ever has — see shared/peer-last-seen.ts. Never set on an online status.
   */
  lastSeen?: number;
}

/**
 * Collapse several devices' statuses into a single status for the user/group
 * that owns them, favouring the most-connected: any device on a direct (P2P)
 * channel wins, else any device online via the relay, else offline. Used to
 * summarise a user-group (all a contact's devices) as one presence dot. With
 * none online, the group was last seen when its most recent device was.
 */
export function mostConnectedStatus(
  statuses: Record<string, DeviceStatus>,
  deviceIds: string[],
): DeviceStatus {
  let best: DeviceStatus = { online: false };
  let lastSeen: number | undefined;
  for (const id of deviceIds) {
    const s = statuses[id];
    if (!s?.online) {
      if (s?.lastSeen !== undefined && (lastSeen === undefined || s.lastSeen > lastSeen)) lastSeen = s.lastSeen;
      continue;
    }
    if (s.transport === 'direct') return { online: true, transport: 'direct' };
    best = { online: true, transport: 'relay' };
  }
  return best.online || lastSeen === undefined ? best : { online: false, lastSeen };
}

/**
 * Per-device connectivity from the connected peer list, keyed by base64 agentId.
 *
 * A peerId names one engine boot of a device, not the device (see
 * shared/peer-id.ts), so right after a peer reloads the list can briefly hold
 * two peerIds with the same agentId: the new connection and the old one that
 * has not timed out yet. The device is as connected as its best peerId — a
 * direct channel on either wins, whatever order the list is in.
 *
 * A device that is not connected but has been heard from (`lastSeen`, by
 * agentId) gets an offline status carrying that time. The engine keeps a time
 * for connected devices too; those are not shown, so they are not copied.
 */
export function deviceStatusesFromPeers(
  peers: readonly string[],
  transports: Readonly<Record<string, 'direct' | 'relay'>>,
  lastSeen: Readonly<Record<string, number>> = {},
): Record<string, DeviceStatus> {
  const statuses: Record<string, DeviceStatus> = {};
  for (const peerId of peers) {
    const agentId = agentIdOfPeerId(peerId);
    const transport = transports[peerId] ?? 'relay';
    if (statuses[agentId]?.transport === 'direct') continue;
    statuses[agentId] = { online: true, transport };
  }
  for (const [agentId, at] of Object.entries(lastSeen)) {
    if (!statuses[agentId]) statuses[agentId] = { online: false, lastSeen: at };
  }
  return statuses;
}

/**
 * Live per-device connectivity, keyed by base64 agentId. A device is online iff
 * the relay's peer list contains a peerId whose prefix is that agentId.
 * The map covers every connected peer, not just the user's own devices — callers
 * look up by agentId, so extra keys are harmless. Absent key = offline and
 * never heard from; an offline device that has been carries `lastSeen`.
 */
export function useDeviceStatuses(): Record<string, DeviceStatus> {
  const peers = usePeerList();
  const transports = usePeerTransports();
  const lastSeen = usePeerLastSeen();
  return useMemo(() => deviceStatusesFromPeers(peers, transports, lastSeen), [peers, transports, lastSeen]);
}
