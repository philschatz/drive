/**
 * JSON / Markdown document creation, shared by Home's whole-document `.json`
 * importer and the "create examples" offer on the empty home page. Loaded via
 * dynamic import so the Sentences markdown parser stays out of the main chunk.
 */

import { createDoc } from '../worker-api';
import { createSentencesFromMarkdown } from '@/doc-plugins/sentences/import-md';
import { expandRelativeDates } from '../../../shared/relative-dates';
import type { ImportProgress } from '@/doc-plugins/types';

export type { ImportProgress };

/**
 * A pending import. `json` is a whole document; `markdown` becomes a Sentences
 * document (see `createDocFromItem`). Also the shape `examples/` returns.
 */
export type ImportItem =
  | { kind: 'json'; label: string; read: () => Promise<any> }
  | { kind: 'markdown'; label: string; read: () => Promise<string> };

/**
 * Create one document from a payload; resolves to its id. Two kinds:
 *  - `json`     — a whole document, created as-is.
 *  - `markdown` — a Sentences document (`createSentencesFromMarkdown`).
 *
 * Every payload passes through `expandRelativeDates` first, so the examples'
 * `{{today+3d}}` / `{{tu@16:30}}` markup becomes real dates at creation time.
 */
export async function createDocFromItem(item: ImportItem): Promise<string> {
  if (item.kind === 'markdown') {
    return createSentencesFromMarkdown(expandRelativeDates(await item.read()), item.label);
  }
  const data = expandRelativeDates(await item.read());
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid JSON: expected an object');
  const name = data.name || item.label.replace(/\.json$/i, '') || 'Imported';
  const type = typeof data['@type'] === 'string' ? data['@type'] : 'unknown';
  const { docId } = await createDoc(data, { type, name });
  return docId;
}

/**
 * Create one document per payload (`createDocFromItem`), sequentially.
 *
 * Serial rather than parallel: each createDoc is a worker round-trip that
 * mints a keyhive doc and enables sharing. A payload that fails is recorded
 * and skipped — it never aborts the rest of the batch.
 */
export async function createDocsFromItems(
  items: ImportItem[],
  verb: string,
  onProgress: (status: ImportProgress | null) => void,
): Promise<{ created: string[]; failures: string[] }> {
  const created: string[] = [];
  const failures: string[] = [];
  const many = items.length > 1;
  try {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (many) {
        // Same progress banner Home's file importers use. The yield lets it paint.
        onProgress({ label: `${verb} ${i + 1}/${items.length}: ${item.label}`, progress: Math.round((i / items.length) * 100) });
        await new Promise(r => setTimeout(r, 0));
      }
      try {
        created.push(await createDocFromItem(item));
      } catch (err: any) {
        failures.push(`${item.label}: ${err?.message ?? err}`);
      }
    }
  } finally {
    onProgress(null);
  }
  return { created, failures };
}
