/**
 * Which generation of this app's storage a device holds — and the deliberate
 * reset for a generation this build cannot read.
 *
 *   1 — keyhive alpha.58 and earlier (bincode). Never marked.
 *   2 — keyhive 0.6 … 0.9 on automerge-repo 2. Everything in one automerge-repo
 *       storage adapter under array keys (legacy-storage.ts): keyhive's state
 *       under `keyhive-db`, the device key, each document's Automerge chunks in
 *       the clear, and the sync stores. Marked `['drive-format','keyhive']` = 2.
 *   3 — keyhive 0.11 on automerge-repo 3 (this build). Everything belongs to
 *       the backend, in its own key/value storage (drive-storage.ts): keyhive's
 *       state (`KHA` archives — no earlier keyhive wrote them, and this one
 *       reads nothing else), and the documents as ciphertext only. Marked
 *       `drive/format` = 3.
 *
 * Generation 3 lives in a different place from the ones before it — a new
 * database in the browser, a new file on disk — so old state is never handed to
 * the backend, and nothing this build writes can damage it. What has to be
 * decided at boot is therefore only: is this storage ours (marked), and if it
 * is still empty, did an earlier build leave something behind? If it did, the
 * device is asked to reset (`KeyhiveResetRequiredError`) rather than quietly
 * starting empty beside a list of documents it can no longer open.
 *
 * Nothing of generation 2 can be converted in place: keyhive's membership
 * graph and keys cannot be read, document ids are keyhive document ids and so
 * change, and a generation-3 document is attested — every change in it is
 * signed by the device that made it — so the unsigned history of an old
 * document cannot be imported into one. What carries over is the device key
 * (same device, same agentId) and each document's content, through a backup
 * (legacy-backup.ts) that is imported as new documents.
 *
 * No automerge or keyhive import: this runs before either is initialised.
 */
import type { KVStore } from './engine-host';
import { KEYS, CACHE_PREFIX } from './storage-keys';
import { DRIVE_SETTINGS_TYPE } from './schemas/drive-settings';
import { DEVICE_KEY_STORAGE_KEY, type DriveStorageAdapter } from './drive-storage';
import {
  LEGACY_FORMAT_MARKER_KEY, LEGACY_KEYHIVE_DB, LEGACY_SYNC_STORE_PREFIXES, readLegacyDeviceSeed, type LegacyStorage,
} from './legacy-storage';
import { createLogger } from './logger';

const log = createLogger('keyhive');

/** The generation this build reads and writes. Bump when an upgrade again cannot read what the previous one wrote. */
export const KEYHIVE_STORAGE_GENERATION = 3;

/** Marker entry: one byte, the generation. Outside `keyhive/` and `subduction/`, which the backend owns. */
export const STORAGE_FORMAT_KEY = 'drive/format';

/** The slice of the storage this module needs. */
export type FormatStorage = Pick<DriveStorageAdapter, 'loadMany' | 'saveBatch' | 'compareAndSwap'>;

export type KeyhiveStorageState =
  /** Nothing here and nothing from an earlier build (a new profile). */
  | { kind: 'fresh' }
  /** This build's. */
  | { kind: 'current' }
  /** An earlier build's state is on this device and this build's storage has not been started. */
  | { kind: 'legacy'; generation: number }
  /** Marked by a LATER generation than this build knows (an old build on new data). */
  | { kind: 'newer'; found: number };

/** Thrown by the guard when the device still holds an earlier generation's state. */
export class KeyhiveResetRequiredError extends Error {
  /** The generation found. */
  readonly generation: number;
  /** The same, in words, for a log line or a message. */
  readonly reason: string;
  constructor(generation: number) {
    super(`this device's saved state was written by an older version (storage generation ${generation}); a reset is required`);
    this.name = 'KeyhiveResetRequiredError';
    this.generation = generation;
    this.reason = `storage generation ${generation}`;
  }
}

/** The generation of what an earlier build left in `legacy`, or null when it holds nothing of the kind. */
async function legacyGeneration(legacy: LegacyStorage): Promise<number | null> {
  const marker = await legacy.load(LEGACY_FORMAT_MARKER_KEY);
  if (marker && marker.length > 0) return marker[0];
  // Generation 1 was never marked; its keyhive state is how it is recognised.
  const keyhive = await legacy.loadRange([LEGACY_KEYHIVE_DB]);
  return keyhive.length > 0 ? 1 : null;
}

/**
 * Classify what is in `storage`, and — while it is still unmarked — whether an
 * earlier build left state in `legacy`. Read-only. Once a profile is marked
 * this is a single small read and `legacy` is not opened at all.
 */
export async function inspectKeyhiveStorage(storage: FormatStorage, legacy?: LegacyStorage): Promise<KeyhiveStorageState> {
  const [marker] = await storage.loadMany([STORAGE_FORMAT_KEY]);
  if (marker && marker.length > 0) {
    const found = marker[0];
    if (found === KEYHIVE_STORAGE_GENERATION) return { kind: 'current' };
    if (found > KEYHIVE_STORAGE_GENERATION) return { kind: 'newer', found };
    return { kind: 'legacy', generation: found };
  }
  const generation = legacy ? await legacyGeneration(legacy) : null;
  return generation === null ? { kind: 'fresh' } : { kind: 'legacy', generation };
}

/** Record that `storage` holds this build's generation. */
export async function markKeyhiveFormat(storage: FormatStorage): Promise<void> {
  await storage.saveBatch([[STORAGE_FORMAT_KEY, Uint8Array.of(KEYHIVE_STORAGE_GENERATION)]]);
}

/**
 * The guard in front of the backend. Returns normally when the backend may be
 * given `storage`; throws `KeyhiveResetRequiredError` when an earlier
 * generation's state is still on the device, or a plain Error for storage from
 * a later generation. Never deletes anything.
 *
 * A fresh profile is marked HERE, before anything else is written to it, so
 * every storage this build has started in reads as its own from then on.
 */
export async function ensureKeyhiveStorageUsable(storage: FormatStorage, legacy?: LegacyStorage): Promise<void> {
  const state = await inspectKeyhiveStorage(storage, legacy);
  switch (state.kind) {
    case 'legacy':
      throw new KeyhiveResetRequiredError(state.generation);
    case 'newer':
      throw new Error(
        `This data was written by a newer version of the app (storage generation ${state.found}, ` +
        `this build reads ${KEYHIVE_STORAGE_GENERATION}). Reload to pick up the update.`,
      );
    case 'fresh':
      await markKeyhiveFormat(storage);
      return;
    case 'current':
      return;
  }
}

/** The home list a reset recorded: the ids of documents whose chunks are still in the old storage. */
export type PreResetDocs = { id: string; type?: string; name?: string }[];

/** What `resetKeyhiveState` records before clearing it (KEYS.preResetState). */
export interface PreResetState {
  /** The home list as it was. */
  docs: PreResetDocs;
  /** The KEYS.driveSettings value as it was: a settings-doc id (string) or the local blob. */
  settings: unknown;
  userGroupId: string | null;
  /** ISO time of the first reset attempt. */
  resetAt: string;
  /** The generation that was reset away from. Absent on a record written before the field existed: 1. */
  generation?: number;
  /**
   * The lists earlier resets recorded, oldest first. Their documents are still
   * in the old storage too, but they are not offered for export: whoever reset
   * before either restored them — and they are in `docs` under new ids — or
   * chose not to. Kept so that nothing is ever unlisted.
   */
  earlier?: { docs: PreResetDocs; resetAt: string; generation: number }[];
}

/**
 * Leave an earlier generation behind: record what the device had, clear the
 * pointers into it, carry the device key over, and start this build's storage.
 *
 * In the app's key/value store: the user-group id, a synced-settings pointer,
 * the home list, seen-state and caches all go (they are keyed by ids that are
 * about to mean nothing). A device-local settings blob keeps its device names
 * and loses its friends and archive tombstones, for the same reason.
 *
 * In the old storage: keyhive's state and the sync stores are removed —
 * nothing can read them again. EVERY document chunk stays, and the old device
 * key with it: the documents' ids are recorded in KEYS.preResetState so they
 * can still be exported afterwards.
 *
 * In this build's storage: the device key (unless one is already there), then
 * the marker.
 *
 * Each step is idempotent and the order makes a crash recoverable: the record
 * is written first (and never overwritten by a re-run of the same reset), the
 * key is carried before anything is removed, and the marker is written last —
 * so an interrupted reset still reads as legacy and simply runs again.
 *
 * Refuses unless the state is legacy (`force` is for tests and tooling).
 */
export async function resetKeyhiveState(
  storage: FormatStorage,
  legacy: LegacyStorage | undefined,
  kv?: KVStore,
  opts: { force?: boolean } = {},
): Promise<void> {
  const state = await inspectKeyhiveStorage(storage, legacy);
  if (state.kind !== 'legacy' && !opts.force) {
    throw new Error(`refusing to reset: this device's saved state is not from an older version (it is ${state.kind})`);
  }
  const generation = state.kind === 'legacy' ? state.generation : KEYHIVE_STORAGE_GENERATION;

  if (kv) {
    const settings = await kv.get<unknown>(KEYS.driveSettings);
    const previous = await kv.get<PreResetState>(KEYS.preResetState);
    // A record of this same reset means a re-run: the list has been emptied
    // since, and what was recorded the first time is the truth.
    if (!previous || (previous.generation ?? 1) < generation) {
      const record: PreResetState = {
        docs: (await kv.get<PreResetDocs>(KEYS.docIds)) ?? [],
        settings,
        userGroupId: await kv.get<string>(KEYS.userGroupId),
        resetAt: new Date().toISOString(),
        generation,
        ...(previous ? {
          earlier: [
            ...(previous.earlier ?? []),
            { docs: previous.docs ?? [], resetAt: previous.resetAt, generation: previous.generation ?? 1 },
          ],
        } : {}),
      };
      await kv.set(KEYS.preResetState, record);
    }

    await kv.del(KEYS.userGroupId);
    await kv.del(KEYS.linkedDevices);
    if (settings && typeof settings === 'object') {
      const blob = settings as { deviceNames?: Record<string, string> };
      await kv.set(KEYS.driveSettings, {
        '@type': DRIVE_SETTINGS_TYPE, friends: {}, deviceNames: blob.deviceNames ?? {}, archivedDocIds: {},
      });
    } else {
      await kv.del(KEYS.driveSettings);
    }
    await kv.set(KEYS.docIds, []);
    await kv.del(KEYS.lastViewedHeads);
    await kv.delPrefix(CACHE_PREFIX);
    await kv.settingSet('last-opened-doc', null);
  }

  if (legacy) {
    // Same device, same agentId: device names keep matching, and the other
    // devices recognise this one when it is linked again.
    const seed = await readLegacyDeviceSeed(legacy);
    if (seed) await storage.compareAndSwap(DEVICE_KEY_STORAGE_KEY, null, seed);
    else log.warn('the old device key could not be read; this device will have a new identity');
    // What a backup or the reset screen's export reads is each document's own
    // chunks, under its id. These are not that, and nothing reads them again.
    await legacy.removeRange([LEGACY_KEYHIVE_DB]);
    for (const prefix of LEGACY_SYNC_STORE_PREFIXES) await legacy.removeRange([prefix]);
  }
  await markKeyhiveFormat(storage);
}
