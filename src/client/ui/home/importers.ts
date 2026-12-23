/**
 * The file formats Home imports, and the one path every imported file takes —
 * picked from a Create-sheet row or dropped on the page.
 *
 * The formats come from the doc-type plugins (`DocTypePlugin.importers`), plus
 * whole-document `.json`, which no type owns. Home reads `allImporters()` for
 * its Create-sheet rows, its picker's `accept` and the formats it takes on a
 * drop, so a plugin that declares an importer needs no change here or in Home.
 *
 * Statically imported by Home: keep it free of parsers (each importer loads its
 * own on demand).
 */
import { DOC_PLUGINS, type DocImporter, type ImportProgress } from '@/doc-plugins';

/** Any document, as the JSON its source view shows (`@type` picks the view). */
export const JSON_IMPORTER: DocImporter = {
  label: 'Import .json',
  icon: 'code',
  extensions: ['.json'],
  mimeTypes: ['application/json'],
  import: file => import('./import-docs').then(m => m.createDocFromItem({
    kind: 'json',
    label: file.name,
    read: () => file.text().then(JSON.parse),
  })),
};

/** Every importer: the plugins' in registry order, then `.json`. */
export function allImporters(): DocImporter[] {
  return [...DOC_PLUGINS.flatMap(p => p.importers ?? []), JSON_IMPORTER];
}

/**
 * The importer for a file: by the extension of its name (case ignored), else by
 * its MIME type. The name decides first because MIME types are unreliable:
 * Windows reports a .csv as `application/vnd.ms-excel`, and many systems report
 * a .md as nothing at all.
 */
export function importerFor(file: File, importers: DocImporter[]): DocImporter | undefined {
  const name = file.name.toLowerCase();
  const byExtension = importers.find(imp => imp.extensions.some(ext => name.endsWith(ext)));
  if (byExtension) return byExtension;
  const type = (file.type || '').toLowerCase();
  return type ? importers.find(imp => imp.mimeTypes?.includes(type)) : undefined;
}

/** The file input's `accept` for these importers. */
export function acceptFor(importers: DocImporter[]): string {
  return importers.flatMap(imp => [...imp.extensions, ...(imp.mimeTypes ?? [])]).join(',');
}

/** Every extension, for prose: ".ics, .xlsx, .csv, …". */
export function extensionList(importers: DocImporter[]): string {
  return importers.flatMap(imp => imp.extensions).join(', ');
}

/** How many unsupported file names a failure message spells out. */
const NAMES_LISTED = 3;

/**
 * Import each file with its importer, one at a time: each is a worker
 * round-trip that mints a keyhive document. A file that fails is recorded as
 * `name: reason` and the rest go on; files no importer takes become one failure
 * naming them. One file shows its importer's own progress; several show
 * `Importing 2/5: name` over the whole batch.
 */
export async function importFiles(
  files: File[],
  importers: DocImporter[],
  onProgress: (status: ImportProgress | null) => void,
): Promise<{ created: string[]; failures: string[] }> {
  const created: string[] = [];
  const failures: string[] = [];
  const unsupported: string[] = [];
  const work: { file: File; importer: DocImporter }[] = [];
  for (const file of files) {
    const importer = importerFor(file, importers);
    if (importer) work.push({ file, importer });
    else unsupported.push(file.name);
  }

  try {
    for (let i = 0; i < work.length; i++) {
      const { file, importer } = work[i];
      const report = work.length === 1
        ? onProgress
        : (p: ImportProgress) => onProgress({
          label: `Importing ${i + 1}/${work.length}: ${file.name}`,
          progress: Math.round(((i + p.progress / 100) / work.length) * 100),
        });
      report({ label: `Importing ${file.name}`, progress: 0 });
      await new Promise(r => setTimeout(r, 0)); // let the banner paint
      try {
        created.push(await importer.import(file, report));
      } catch (err: any) {
        failures.push(`${file.name}: ${err?.message ?? err}`);
      }
    }
  } finally {
    onProgress(null);
  }

  if (unsupported.length) {
    const named = unsupported.slice(0, NAMES_LISTED).join(', ');
    const more = unsupported.length > NAMES_LISTED ? ` and ${unsupported.length - NAMES_LISTED} more` : '';
    failures.push(`Not a format drive imports: ${named}${more} (it imports ${extensionList(importers)})`);
  }
  return { created, failures };
}

/**
 * The files of a drop, with the files inside any dropped folder (and its
 * subfolders) in place of the folder, which `dataTransfer.files` would hand
 * over as one unreadable entry. Hidden files (`.DS_Store`) inside folders are
 * left out. Must be called during the drop event: the browser empties the
 * DataTransfer once the handler returns, so the entries are taken first.
 */
export function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const items = Array.from(dt.items ?? []);
  const entries = items.map(item => (item.kind === 'file' ? item.webkitGetAsEntry?.() : null) ?? null);
  // No entry API (or nothing it understood): the plain file list is all there is.
  if (entries.length === 0 || entries.some(e => e === null)) return Promise.resolve(Array.from(dt.files ?? []));
  return Promise.all(entries.map(e => filesOfEntry(e!, true))).then(lists => lists.flat());
}

function filesOfEntry(entry: FileSystemEntry, topLevel: boolean): Promise<File[]> {
  if (!topLevel && entry.name.startsWith('.')) return Promise.resolve([]);
  if (entry.isFile) {
    return new Promise((resolve, reject) => (entry as FileSystemFileEntry).file(f => resolve([f]), reject));
  }
  if (entry.isDirectory) {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const all: FileSystemEntry[] = [];
    // readEntries hands back a batch at a time (100 in Chrome); empty = done.
    const readAll = (): Promise<FileSystemEntry[]> => new Promise((resolve, reject) =>
      reader.readEntries(batch => {
        if (batch.length === 0) resolve(all);
        else { all.push(...batch); readAll().then(resolve, reject); }
      }, reject));
    return readAll()
      .then(children => children.sort((a, b) => a.name.localeCompare(b.name)))
      .then(children => Promise.all(children.map(c => filesOfEntry(c, false))))
      .then(lists => lists.flat());
  }
  return Promise.resolve([]);
}
