/**
 * Server-side keyhive initialization for CalDAV.
 *
 * Initializes a keyhive-enabled Automerge Repo that connects to the relay
 * running in the same process via a localhost WebSocket. The server becomes
 * a proper keyhive participant and can be invited to access documents.
 *
 * The stack is the one the browser worker and the CLI boot, through
 * createKeyhiveRepo() (src/shared/keyhive-repo.ts). The CalDAV server participates
 * as a single device (Individual); it does not form a multi-device user group, so
 * the user-group side-effects are in-memory no-ops.
 *
 * A Repo only holds the documents somebody opened, and the CalDAV handler lists
 * calendars from the open ones (doc-store.ts). So this opens every document
 * keyhive says the server can reach, and again whenever keyhive's state changes.
 */
import * as path from 'path';
import { KeyhiveOps, base64ToBytes, errMsg } from '../shared/keyhive-ops';
import { createKeyhiveRepo, type KeyhiveRepo } from '../shared/keyhive-repo';
import { RelayClientAdapter } from '../shared/net-adapter';
import { loadStackModulesNode, openSqliteStorage, STORAGE_FILE } from '../cli/keyhive-node-shim';
import { legacyFsStorage } from '../cli/legacy-fs-storage';
import { createLogger } from '../shared/logger';

const log = createLogger('caldav-keyhive');

export interface CaldavKeyhive {
  repo: any;
  khOps: KeyhiveOps;
  /** This boot's peerId. */
  peerId: string;
}

/**
 * Initialize a keyhive-enabled Repo for CalDAV.
 * Must be called after the HTTP server + relay are listening.
 *
 * `dataDir` holds the storage file. A directory from before storage generation
 * 3 held one file per chunk instead (legacy-fs-storage.ts); finding that makes
 * this throw `KeyhiveResetRequiredError`.
 */
export async function initCaldavKeyhive(
  dataDir: string,
  wsUrl: string,
): Promise<CaldavKeyhive> {
  const storage = await openSqliteStorage(path.join(dataDir, STORAGE_FILE));

  let serverUserGroupId: string | null = null;
  let kh: KeyhiveRepo | null = null;
  // Documents an open was started for. A document that is not here yet stays
  // wanted until it arrives, so one start each is enough.
  const wanted = new Set<string>();
  const openReachable = async (): Promise<void> => {
    if (!kh) return;
    try {
      const { reachableKhIds } = await kh.khOps.enumerateUserDocs();
      for (const khDocId of reachableKhIds) {
        const docId = kh.amDocIdFromBytes(base64ToBytes(khDocId));
        if (wanted.has(docId)) continue;
        wanted.add(docId);
        kh.openDocument(docId).catch((err) => {
          wanted.delete(docId);
          log.warn(`could not open ${docId}:`, errMsg(err));
        });
      }
    } catch (err) {
      log.warn('could not list the reachable documents:', errMsg(err));
    }
  };

  kh = await createKeyhiveRepo({
    storage,
    legacyStorage: legacyFsStorage(dataDir),
    networkAdapter: new RelayClientAdapter(wsUrl),
    peerIdSuffix: 'caldav-server',
    loadModules: loadStackModulesNode,
    getUserGroupId: async () => serverUserGroupId,
    setUserGroupId: async (groupId: string) => { serverUserGroupId = groupId; },
    onKeyhiveChanged: () => { void openReachable(); },
  });
  await openReachable();

  log.info('initialized, peerId:', kh.peerId);

  return { repo: kh.repo, khOps: kh.khOps, peerId: kh.peerId };
}
