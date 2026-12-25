/**
 * What this build still does with the storage of a build from before
 * generation 3 (src/shared/legacy-storage.ts), and the Node hosts' reader of it
 * (src/cli/legacy-fs-storage.ts).
 *
 * The directory layout is automerge-repo 2's NodeFS adapter's, which is no
 * longer installed: `<dir>/<first two characters of the first key part>/<the
 * rest of it>/<the other parts…>`. The files here are laid out by that rule by
 * hand, from a profile a real 0.9.0 device stored.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { legacyFsStorage } from '../src/cli/legacy-fs-storage';
import {
  LEGACY_DEVICE_KEY, LEGACY_FORMAT_MARKER_KEY, LEGACY_KEYHIVE_DB, legacyStorageOf, readLegacyDeviceSeed,
} from '../src/shared/legacy-storage';

/** The old NodeFS adapter's path for a key. */
const oldPathOf = (dir: string, [first, ...rest]: string[]) => path.join(dir, first.slice(0, 2), first.slice(2), ...rest);

function writeOld(dir: string, key: string[], data: Uint8Array): void {
  const file = oldPathOf(dir, key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

/** A device key as the old stack stored it: a JSON pair of JWKs, the seed in the private one's `d`. */
function oldDeviceKey(seed: Uint8Array): Uint8Array {
  const d = Buffer.from(seed).toString('base64url');
  return new TextEncoder().encode(JSON.stringify({
    publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'unused-here' },
    privateKey: { kty: 'OKP', crv: 'Ed25519', x: 'unused-here', d },
  }));
}

const sortKeys = (chunks: { key: string[] }[]) => chunks.map((c) => c.key.join('|')).sort();

describe('legacyFsStorage', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-legacy-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
  const docId = '2pV7qWkEtpyvQe4AAAAAAAAAAAAA';
  function layOut(): void {
    writeOld(dir, LEGACY_DEVICE_KEY, oldDeviceKey(seed));
    writeOld(dir, LEGACY_FORMAT_MARKER_KEY, new Uint8Array([2]));
    writeOld(dir, [LEGACY_KEYHIVE_DB, 'archive', 'aaaa'], new Uint8Array([1, 2, 3]));
    writeOld(dir, [LEGACY_KEYHIVE_DB, 'ops', 'bbbb'], new Uint8Array([4]));
    writeOld(dir, [docId, 'snapshot', 'cccc'], new Uint8Array([5, 6]));
    writeOld(dir, [docId, 'incremental', 'dddd'], new Uint8Array([7]));
    writeOld(dir, ['subduction', 'commits', 'eeee'], new Uint8Array([8]));
    // A write that was in flight when the old process died.
    fs.mkdirSync(path.join(dir, '.tmp'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.tmp', '123.abcdef'), new Uint8Array([9]));
  }

  it('reads a chunk by its key', async () => {
    layOut();
    const legacy = legacyFsStorage(dir);
    expect(await legacy.load(LEGACY_FORMAT_MARKER_KEY)).toEqual(new Uint8Array([2]));
    expect(await legacy.load([docId, 'snapshot', 'cccc'])).toEqual(new Uint8Array([5, 6]));
    expect(await legacy.load(['nothing', 'here'])).toBeUndefined();
    // A key that names a directory is not a chunk.
    expect(await legacy.load([LEGACY_KEYHIVE_DB])).toBeUndefined();
  });

  it('reads a range, with each chunk under the key it was stored with', async () => {
    layOut();
    const legacy = legacyFsStorage(dir);
    expect(sortKeys(await legacy.loadRange([LEGACY_KEYHIVE_DB]))).toEqual(['keyhive-db|archive|aaaa', 'keyhive-db|ops|bbbb']);
    const docChunks = await legacy.loadRange([docId]);
    expect(sortKeys(docChunks)).toEqual([`${docId}|incremental|dddd`, `${docId}|snapshot|cccc`]);
    expect(docChunks.find((c) => c.key[1] === 'snapshot')?.data).toEqual(new Uint8Array([5, 6]));
    expect(await legacy.loadRange(['nothing'])).toEqual([]);
  });

  it('removes a range and nothing beside it', async () => {
    layOut();
    const legacy = legacyFsStorage(dir);
    await legacy.removeRange([LEGACY_KEYHIVE_DB]);
    expect(await legacy.loadRange([LEGACY_KEYHIVE_DB])).toEqual([]);
    expect(await legacy.load(LEGACY_DEVICE_KEY)).toBeDefined();
    expect(await legacy.load(LEGACY_FORMAT_MARKER_KEY)).toBeDefined();
    expect(sortKeys(await legacy.loadRange([docId]))).toHaveLength(2);
    // Removing what is not there is not an error.
    await legacy.removeRange(['nothing']);
  });

  it('carries the device seed out of the old key pair', async () => {
    layOut();
    expect(await readLegacyDeviceSeed(legacyFsStorage(dir))).toEqual(seed);
  });

  it('reads a directory that was never there as empty, and does not create it', async () => {
    const absent = path.join(dir, 'secure');
    const legacy = legacyFsStorage(absent);
    expect(await legacy.load(LEGACY_FORMAT_MARKER_KEY)).toBeUndefined();
    expect(await legacy.loadRange([LEGACY_KEYHIVE_DB])).toEqual([]);
    await legacy.removeRange([LEGACY_KEYHIVE_DB]);
    expect(await readLegacyDeviceSeed(legacy)).toBeNull();
    expect(fs.existsSync(absent)).toBe(false);
  });
});

describe('readLegacyDeviceSeed', () => {
  const withKey = (data: Uint8Array) => legacyStorageOf([{ key: LEGACY_DEVICE_KEY, data }]);

  it('is null when the stored pair cannot give a 32-byte seed', async () => {
    expect(await readLegacyDeviceSeed(legacyStorageOf([]))).toBeNull();
    expect(await readLegacyDeviceSeed(withKey(new TextEncoder().encode('not json')))).toBeNull();
    expect(await readLegacyDeviceSeed(withKey(new TextEncoder().encode('{"privateKey":{}}')))).toBeNull();
    expect(await readLegacyDeviceSeed(withKey(oldDeviceKey(new Uint8Array(16))))).toBeNull();
  });
});

describe('legacyStorageOf', () => {
  const chunks = [
    { key: ['doc', 'snapshot', 'a'], data: new Uint8Array([1]) },
    { key: ['doc', 'incremental', 'b'], data: new Uint8Array([2]) },
    { key: ['doc2', 'snapshot', 'c'], data: new Uint8Array([3]) },
  ];

  it('answers from the chunks it was given, by whole key parts', async () => {
    const legacy = legacyStorageOf(chunks);
    expect(await legacy.load(['doc', 'snapshot', 'a'])).toEqual(new Uint8Array([1]));
    expect(await legacy.load(['doc', 'snapshot'])).toBeUndefined();
    // `doc` is not a prefix of `doc2`: a prefix is whole parts.
    expect(sortKeys(await legacy.loadRange(['doc']))).toEqual(['doc|incremental|b', 'doc|snapshot|a']);
  });

  it('refuses to remove: a backup is not the device', async () => {
    await expect(legacyStorageOf(chunks).removeRange(['doc'])).rejects.toThrow(/read-only/);
  });
});
