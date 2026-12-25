// Thin re-export facade — new code should import from '../worker-api' directly.
export type { PresencePeer as PeerState } from '../../../shared/worker-protocol';
export { workerReady, keyhiveReady, useConnectionStatus, useWsStatus, whenWsConnected, usePeerList, usePeerTransports, getWorkerPeerId } from '../worker-api';
