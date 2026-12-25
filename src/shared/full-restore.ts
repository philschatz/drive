/**
 * A full backup's restore, applied at boot.
 *
 * A full backup is everything in the device's storage (drive-storage.ts) and
 * in its key/value store. It cannot be written back while the engine runs: the
 * backend owns the storage, holds keyhive's state in memory and saves it when
 * it sees fit, so part of what was restored would be overwritten before the
 * page had reloaded. So a restore is two steps:
 *
 *   `stageFullRestore`     puts the backup beside the live data, under a prefix
 *                          the backend never reads, in one atomic batch;
 *   `applyPendingRestore`  the first thing the next boot does, before the
 *                          backend exists: replaces the live data with it.
 *
 * Applying is idempotent, and the staged copy is removed last, so a boot that
 * is interrupted half-way applies it again from the start.
 */
import { Encoder, decode } from 'cbor-x';
import type { KVStore } from './engine-host';
import type { DriveStorageAdapter } from './drive-storage';
import { CACHE_PREFIX } from './storage-keys';

/** Everything staged is under this; the two below start with it. */
const STAGED = 'drive/restore';
const STAGED_ENTRY = `${STAGED}/`;
/** The key/value pairs, and — being written in the same batch — the sign that a restore is waiting. */
const STAGED_KV = `${STAGED}-kv`;

const cbor = new Encoder({ tagUint8Array: false, useRecords: false });

type RestoreStorage = Pick<DriveStorageAdapter, 'loadMany' | 'loadPrefix' | 'list' | 'saveBatch' | 'removeBatch' | 'removeRange'>;

/** Whether `key` belongs to a staged restore and not to the live data. */
export const isStagedRestoreKey = (key: string): boolean => key.startsWith(STAGED);

/** Put a full backup where the next boot will find it. Replaces one staged earlier. */
export async function stageFullRestore(
  storage: RestoreStorage,
  entries: readonly { key: string; data: Uint8Array }[],
  kv: readonly { key: string; value: unknown }[],
): Promise<void> {
  await storage.removeRange(STAGED);
  await storage.saveBatch([
    ...entries.map(({ key, data }): [string, Uint8Array] => [STAGED_ENTRY + key, data]),
    [STAGED_KV, cbor.encode(kv.map(({ key, value }) => [key, value]))],
  ]);
}

/**
 * Replace the live data with a staged backup, if there is one. Call before
 * anything else reads `storage` or the home list. Returns whether one was applied.
 */
export async function applyPendingRestore(storage: RestoreStorage, kv: KVStore): Promise<boolean> {
  const [stagedKv] = await storage.loadMany([STAGED_KV]);
  if (!stagedKv) return false;

  await storage.removeBatch((await storage.list('')).filter((key) => !isStagedRestoreKey(key)));
  const staged = await storage.loadPrefix(STAGED_ENTRY);
  await storage.saveBatch(staged.map(([key, data]): [string, Uint8Array] => [key.slice(STAGED_ENTRY.length), data]));

  await kv.delPrefix('data:');
  await kv.delPrefix('settings:');
  await kv.delPrefix(CACHE_PREFIX);
  for (const pair of decode(stagedKv) as [string, unknown][]) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || pair[0].startsWith(CACHE_PREFIX)) continue;
    await kv.set(pair[0], pair[1]);
  }

  await storage.removeRange(STAGED);
  return true;
}
