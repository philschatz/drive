import type { Repo, DocHandle, DocumentId } from '@automerge/automerge-repo';
import { createLogger } from '../shared/logger';

const log = createLogger('caldav');

/**
 * `repo.handles` holds the documents that are open, and a handle only exists
 * for a document that has loaded. On the keyhive repo, caldav-keyhive.ts opens
 * every document the server can reach.
 */

/**
 * List all documents whose @type matches the given type.
 */
export function listByType(repo: Repo, type: string): { documentId: string; doc: any }[] {
  return Object.values(repo.handles)
    .filter(h => (h.doc() as any)?.['@type'] === type)
    .map(h => ({ documentId: h.documentId, doc: h.doc() }));
}

/**
 * Get a DocHandle by ID, optionally filtering by @type.
 * Returns undefined if not found, not loaded, or type mismatch.
 */
export function getHandle(repo: Repo, id: string, type?: string): DocHandle<any> | undefined {
  const handle = repo.handles[id as DocumentId] as DocHandle<any> | undefined;
  if (!handle) return undefined;
  if (type && (handle.doc() as any)?.['@type'] !== type) return undefined;
  return handle;
}

/**
 * Get the Automerge heads hash for a document (used as CalDAV sync token / etag).
 */
export function getHeadsHash(repo: Repo, id: string): string | undefined {
  const handle = getHandle(repo, id);
  if (!handle) return undefined;
  return handle.heads().join('');
}

/**
 * Make a change. It is applied before this returns (and `fn` throwing throws
 * here); storing it happens afterwards and can fail — on the keyhive repo, when
 * the server may read the document but not write it. That is logged: the
 * request has been answered by then.
 */
export function changeDoc(handle: DocHandle<any>, fn: (doc: any) => void): void {
  Promise.resolve(handle.change(fn)).catch((err) => {
    log.warn(`a change to ${handle.documentId} was not stored:`, err instanceof Error ? err.message : String(err));
  });
}
