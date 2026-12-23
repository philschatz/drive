/**
 * Markdown → Sentences document: the sentences plugin's .md importer, and the
 * path Home's bundled Markdown examples take (`home/import-docs.ts`). Loaded on
 * demand, so the Markdown parser stays out of the main chunk.
 */
import { createDoc, updateDoc, richText } from '../../worker-api';
import { markdownToSpans } from './markdown';
import { expandRelativeDates } from '../../../../shared/relative-dates';

/** The first `# ` heading, used as an imported Markdown document's title. */
function firstHeading(md: string): string | undefined {
  return /^#[ \t]+(.+?)[ \t]*$/m.exec(md)?.[1];
}

/**
 * Create a Sentences document from Markdown; resolves to its id. Named after
 * its first `# ` heading, else after `label` (a file name) without `.md`.
 *
 * Its structure (headings, lists, marks) lives in Automerge block markers and
 * marks, which JSON can't carry, so the doc is created empty and filled with one
 * `updateSpans` op — one change, one undo step — the same path SentencesView's
 * own Markdown import uses.
 */
export async function createSentencesFromMarkdown(md: string, label: string): Promise<string> {
  const name = firstHeading(md) || label.replace(/\.(md|markdown)$/i, '') || 'Sentences';
  const { docId } = await createDoc({ '@type': 'Sentences', name, content: '' }, { type: 'Sentences', name });
  await updateDoc(docId, (d, richText, ops) => { richText(d, ['content'], ops); }, richText,
    [{ op: 'updateSpans', spans: markdownToSpans(md) }]);
  return docId;
}

/** A .md file as a new Sentences document. Like every import, its `{{today+3d}}`
 *  markup becomes real dates first (see `expandRelativeDates`). */
export async function importMarkdownFile(file: File): Promise<string> {
  return createSentencesFromMarkdown(expandRelativeDates(await file.text()), file.name);
}
