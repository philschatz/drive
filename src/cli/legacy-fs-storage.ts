/**
 * The Node hosts' LegacyStorage (src/shared/legacy-storage.ts): what a build
 * from before storage generation 3 left in a data directory.
 *
 * That was automerge-repo 2's NodeFS storage adapter: one file per chunk, at
 * `<dir>/<first two characters of the first key part>/<the rest of it>/<the
 * other parts…>`, with a `.tmp` directory beside them for writes in flight.
 *
 * Nothing here creates the directory: a data directory that never had one reads
 * as empty.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { LegacyStorage } from '../shared/legacy-storage';

const TMP_DIR = '.tmp';

const missing = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

async function filesUnder(dir: string): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (missing(err)) return [];
    throw err;
  }
  const found = await Promise.all(entries.map((entry) => {
    if (entry.isDirectory() && entry.name === TMP_DIR) return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  }));
  return found.flat();
}

export function legacyFsStorage(baseDirectory: string): LegacyStorage {
  const pathOf = ([first, ...rest]: string[]): string =>
    path.join(baseDirectory, first.slice(0, 2), first.slice(2), ...rest);

  /** The key a file was stored under: its path, with the two-character shard joined back on. */
  const keyOf = (file: string): string[] => {
    const [shard, restOfFirst, ...rest] = path.relative(baseDirectory, file).split(path.sep);
    return [shard + restOfFirst, ...rest];
  };

  const read = async (file: string): Promise<Uint8Array | undefined> => {
    try {
      return new Uint8Array(await fs.promises.readFile(file));
    } catch (err) {
      if (missing(err) || (err as NodeJS.ErrnoException)?.code === 'EISDIR') return undefined;
      throw err;
    }
  };

  return {
    load: (key) => read(pathOf(key)),
    loadRange: async (prefix) => {
      const files = await filesUnder(pathOf(prefix));
      return Promise.all(files.map(async (file) => ({ key: keyOf(file), data: await read(file) })));
    },
    removeRange: async (prefix) => {
      await fs.promises.rm(pathOf(prefix), { recursive: true, force: true });
    },
  };
}
