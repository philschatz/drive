/**
 * Node-only loading for the headless hosts (CLI, CalDAV bridge): the stack's
 * modules and the SQLite storage adapter.
 *
 * Both hosts are compiled to CommonJS (ts-node, `module: commonjs`), where an
 * `await import(...)` in the source becomes a `require`. For the packages here
 * that is the wrong answer twice over:
 *
 *   - keyhive and automerge ship a CommonJS build beside their ES one, and
 *     `require` picks it — a second instance, with its own WASM, of a module
 *     the (ES-only) bridge and Repo have already loaded. A keyhive object made
 *     by one instance is not accepted by the other.
 *   - the SQLite adapter starts its worker thread from `import.meta.url`, which
 *     only exists in a module that was really imported.
 *
 * `new Function('s', 'return import(s)')` is an import the compiler cannot see,
 * so Node resolves it natively, with the `import` condition.
 */
import type { StackModules } from '../shared/keyhive-repo';
import type { DriveStorageAdapter } from '../shared/drive-storage';

const nativeImport = new Function('s', 'return import(s)') as (specifier: string) => Promise<any>;

/** `loadStackModules` (keyhive-repo.ts), imported natively. */
export async function loadStackModulesNode(): Promise<StackModules> {
  // The non-`/slim` entries initialise their WASM as they are imported.
  await nativeImport('@automerge/automerge-repo-subduction');
  const repo = await nativeImport('@automerge/automerge-repo');
  const bridge = await nativeImport('@automerge/automerge-repo-keyhive');
  const keyhive = await nativeImport('@keyhive/keyhive/slim');
  const Automerge = await nativeImport('@automerge/automerge');
  return { repo, bridge, keyhive, Automerge };
}

/** The storage file of a data directory. */
export const STORAGE_FILE = 'drive.sqlite';

/**
 * Open (creating it on first use) the SQLite storage in `file`. The adapter
 * runs SQLite in a worker thread that does not keep the process alive while it
 * is idle.
 */
export async function openSqliteStorage(file: string): Promise<DriveStorageAdapter> {
  const { SQLiteStorageAdapter } = await nativeImport('@automerge/automerge-repo-subduction-storage-sqlite');
  return new SQLiteStorageAdapter(file);
}
