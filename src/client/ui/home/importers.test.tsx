/**
 * Which importer takes a file, and how a batch of files is imported: the one
 * path a picked or dropped file takes on Home. The importers here are fakes;
 * the real ones are tested beside their plugins (e.g. datagrid/import-xlsx).
 */
import type { DocImporter } from '@/doc-plugins';
import { acceptFor, allImporters, importerFor, importFiles, JSON_IMPORTER, filesFromDrop } from './importers';

/** jsdom's File has no `.text()`; the importers here read nothing anyway. */
const file = (name: string, type = '') => ({ name, type }) as File;

const fake = (label: string, extensions: string[], mimeTypes?: string[], run?: (f: File) => Promise<string>): DocImporter => ({
  label, icon: 'x', extensions, mimeTypes,
  import: jest.fn(run ?? (async (f: File) => `doc:${f.name}`)),
});

const ics = fake('Import .ics', ['.ics'], ['text/calendar']);
const grid = fake('Import .xlsx / .csv', ['.xlsx', '.csv'], ['text/csv']);
const json = fake('Import .json', ['.json'], ['application/json']);
const importers = [ics, grid, json];

describe('importerFor', () => {
  it('matches the extension, case ignored', () => {
    expect(importerFor(file('Holidays.ICS'), importers)).toBe(ics);
    expect(importerFor(file('budget.xlsx'), importers)).toBe(grid);
    expect(importerFor(file('a.b.csv'), importers)).toBe(grid);
  });

  it('falls back to the MIME type for a name with no claimed extension', () => {
    expect(importerFor(file('calendar', 'text/calendar'), importers)).toBe(ics);
  });

  it('trusts the name over the MIME type: Windows calls a .csv application/vnd.ms-excel', () => {
    expect(importerFor(file('spend.csv', 'application/vnd.ms-excel'), importers)).toBe(grid);
    expect(importerFor(file('notes.json', 'text/calendar'), importers)).toBe(json);
  });

  it('takes nothing it has no importer for', () => {
    expect(importerFor(file('photo.png', 'image/png'), importers)).toBeUndefined();
    expect(importerFor(file('README'), importers)).toBeUndefined();
    expect(importerFor(file('old.xls'), importers)).toBeUndefined();
  });
});

describe('acceptFor', () => {
  it('offers every extension and MIME type', () => {
    expect(acceptFor([ics, grid])).toBe('.ics,text/calendar,.xlsx,.csv,text/csv');
  });
});

describe('allImporters', () => {
  it('lists the plugins\u2019 importers, then whole-document .json last', () => {
    const all = allImporters();
    expect(all[all.length - 1]).toBe(JSON_IMPORTER);
    const extensions = all.flatMap(i => i.extensions);
    for (const ext of ['.ics', '.xlsx', '.csv', '.md', '.json']) expect(extensions).toContain(ext);
    expect(extensions).not.toContain('.xls'); // ExcelJS can't read it
  });
});

describe('importFiles', () => {
  beforeEach(() => jest.clearAllMocks());

  it('hands each file to its own importer, in order', async () => {
    const files = [file('a.ics'), file('b.csv'), file('c.json')];
    const { created, failures } = await importFiles(files, importers, jest.fn());
    expect(created).toEqual(['doc:a.ics', 'doc:b.csv', 'doc:c.json']);
    expect(failures).toEqual([]);
    expect(ics.import).toHaveBeenCalledWith(files[0], expect.any(Function));
    expect(grid.import).toHaveBeenCalledWith(files[1], expect.any(Function));
  });

  it('records a failing file and goes on to the next', async () => {
    const broken = fake('Import .ics', ['.ics'], [], async () => { throw new Error('bad VCALENDAR'); });
    const { created, failures } = await importFiles([file('x.ics'), file('y.json')], [broken, json], jest.fn());
    expect(created).toEqual(['doc:y.json']);
    expect(failures).toEqual(['x.ics: bad VCALENDAR']);
  });

  it('names the files it can\u2019t import in one failure, with what it does import', async () => {
    const files = ['a.pdf', 'b.png', 'c.doc', 'd.zip'].map(n => file(n));
    const { created, failures } = await importFiles([...files, file('ok.ics')], importers, jest.fn());
    expect(created).toEqual(['doc:ok.ics']);
    expect(failures).toEqual([
      'Not a format drive imports: a.pdf, b.png, c.doc and 1 more (it imports .ics, .xlsx, .csv, .json)',
    ]);
  });

  it('shows one file\u2019s own progress, and several files\u2019 place in the batch', async () => {
    const reporting = fake('Import .ics', ['.ics'], [], async (f) => `doc:${f.name}`);
    (reporting.import as jest.Mock).mockImplementation(async (f: File, onProgress: any) => {
      onProgress({ label: 'Parsing events...', progress: 50 });
      return `doc:${f.name}`;
    });

    const single = jest.fn();
    await importFiles([file('one.ics')], [reporting], single);
    expect(single).toHaveBeenCalledWith({ label: 'Parsing events...', progress: 50 });
    expect(single).toHaveBeenLastCalledWith(null);

    const batch = jest.fn();
    await importFiles([file('a.ics'), file('b.ics')], [reporting], batch);
    expect(batch).toHaveBeenCalledWith({ label: 'Importing 1/2: a.ics', progress: 25 });
    expect(batch).toHaveBeenCalledWith({ label: 'Importing 2/2: b.ics', progress: 75 });
    expect(batch).toHaveBeenLastCalledWith(null);
  });
});

describe('filesFromDrop', () => {
  /** A FileSystemEntry tree, as webkitGetAsEntry hands one back. */
  const fileEntry = (f: File): any => ({ name: f.name, isFile: true, isDirectory: false, file: (ok: any) => ok(f) });
  const dirEntry = (name: string, children: any[]): any => ({
    name, isFile: false, isDirectory: true,
    createReader: () => {
      // Two batches, then the empty one that ends it — as Chrome reads 100 at a time.
      const batches = [children.slice(0, 1), children.slice(1), []];
      return { readEntries: (ok: any) => ok(batches.shift()) };
    },
  });
  const item = (entry: any) => ({ kind: 'file', webkitGetAsEntry: () => entry });

  it('puts a dropped folder\u2019s files, subfolders included, in place of the folder, skipping hidden ones', async () => {
    const a = file('a.md'), b = file('b.json'), c = file('c.ics'), top = file('top.csv');
    const dt = {
      items: [
        item(fileEntry(top)),
        item(dirEntry('notes', [fileEntry(b), fileEntry(file('.DS_Store')), fileEntry(a), dirEntry('more', [fileEntry(c)])])),
      ],
      files: [],
    } as unknown as DataTransfer;
    expect(await filesFromDrop(dt)).toEqual([top, a, b, c]);
  });

  it('falls back to the plain file list without the entry API', async () => {
    const a = file('a.md');
    const dt = { items: [{ kind: 'file' }], files: [a] } as unknown as DataTransfer;
    expect(await filesFromDrop(dt)).toEqual([a]);
    expect(await filesFromDrop({ files: [a] } as unknown as DataTransfer)).toEqual([a]);
  });
});
