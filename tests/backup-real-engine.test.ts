/**
 * Backups through a real engine: the real keyhive, backend and Repo, with
 * nothing of the engine replaced (tests/support/real-engine.ts).
 *
 * tests/backup-restore.test.ts covers the engine's own logic around a backup
 * with the document layer stubbed out. What a stub cannot show is whether a
 * file this build writes is one this build can read: a document is signed now,
 * a saved one carries its signatures, and reading it back is not the plain
 * `Automerge.load` it used to be.
 */
import { serializeBackup, parseBackup, type BackupPayload } from '../src/shared/backup';
import { saveForBackup } from '../src/shared/legacy-backup';
import { applyRichTextOps } from '../src/shared/rich-text-ops';
import { KEYHIVE_STORAGE_GENERATION } from '../src/shared/keyhive-format';
import { KEYS } from '../src/shared/storage-keys';
import { loadLegacyFixture } from './support/legacy-fixture';
import { boot, stop, stopAll, newDevice, type BootedEngine } from './support/real-engine';

jest.setTimeout(90_000);

afterEach(async () => { await stopAll(); });

/** What reaches a restore: the payload after a trip through the file. */
const throughFile = (payload: BackupPayload): BackupPayload => {
  const parsed = parseBackup(serializeBackup(payload));
  if (parsed.kind === 'invalid') throw new Error('the export did not parse as a backup');
  return parsed.payload;
};

const automergeOf = (h: BootedEngine): any => (h.engine as any).Automerge;
/** The document's handle, opened if it is not open yet. */
const handleOf = (h: BootedEngine, docId: string): Promise<any> => (h.engine as any).getOrLoadHandle(docId);
const task = (title: string) => ({ '@type': 'Task', title });

async function create(h: BootedEngine, initialJson: Record<string, unknown>): Promise<string> {
  const { docId } = await h.ask({
    type: 'create-doc', initialJson, metadata: { type: initialJson['@type'], name: initialJson.name },
  });
  return docId;
}

const historyLength = async (h: BootedEngine, docId: string): Promise<number> =>
  (await h.ask({ type: 'get-doc-history', docId })).length;

/** A device with three documents of real types, each with some history. */
async function deviceWithDocuments() {
  const h = await boot();
  const tasks = await create(h, { '@type': 'TaskList', name: 'Chores', tasks: {} });
  for (const title of ['Sweep', 'Dust', 'Mop']) {
    await h.engine.changeDoc(tasks, (d: any) => { d.tasks[`t${Object.keys(d.tasks).length}`] = { '@type': 'Task', title }; });
  }
  const calendar = await create(h, { '@type': 'Calendar', name: 'Trip', events: {} });
  const notes = await create(h, { '@type': 'Sentences', name: 'Notes', content: '' });
  const A = automergeOf(h);
  await h.engine.changeDoc(notes, (d: any) => applyRichTextOps(A, d, ['content'], [
    { op: 'splitBlock', index: 0, block: { type: 'heading', parents: [], attrs: { level: 1 } } },
    { op: 'splice', index: 1, del: 0, text: 'Title' },
    { op: 'splitBlock', index: 6, block: { type: 'paragraph', parents: [], attrs: {} } },
    { op: 'splice', index: 7, del: 0, text: 'some bold text' },
    { op: 'mark', start: 12, end: 16, name: 'strong', value: true, expand: 'after' },
  ]));
  return { h, tasks, calendar, notes };
}

describe('a snapshot', () => {
  it('is read back by another device: same content, same history, new documents', async () => {
    const { h: a, tasks, notes } = await deviceWithDocuments();
    const exported = await a.ask({ type: 'export-backup', tiers: ['docs', 'settings'] });
    expect(exported.keyhive).toBe(KEYHIVE_STORAGE_GENERATION);
    const markdown = exported.docs.find((d: any) => d.metadata.name === 'Notes').markdown;
    expect(markdown).toBe('# Title\n\nsome **bold** text');
    const before = {
      tasks: await a.engine.getDocJson(tasks),
      tasksHistory: await historyLength(a, tasks),
      notesSpans: automergeOf(a).spans((await handleOf(a, notes)).doc(), ['content']),
    };
    expect(before.tasksHistory).toBeGreaterThan(3);

    const b = await boot();
    const result = await b.ask({ type: 'import-backup', payload: throughFile(exported) });
    expect(result).toMatchObject({ imported: 3, skipped: [] });

    const list: { id: string; name?: string; type?: string }[] = await b.ask({ type: 'get-doc-list' });
    expect(list.map((d) => `${d.type}:${d.name}`).sort()).toEqual(['Calendar:Trip', 'Sentences:Notes', 'TaskList:Chores']);
    const idOf = (name: string) => list.find((d) => d.name === name)!.id;
    // New documents: a restore beside the originals must not collide with them.
    expect(idOf('Chores')).not.toBe(tasks);

    expect(await b.engine.getDocJson(idOf('Chores'))).toEqual(before.tasks);
    expect(await historyLength(b, idOf('Chores'))).toBe(before.tasksHistory);
    expect(automergeOf(b).spans((await handleOf(b, idOf('Notes'))).doc(), ['content'])).toEqual(before.notesSpans);

    // They are this device's now: writable, and still there after a reload.
    await b.engine.changeDoc(idOf('Chores'), (d: any) => { d.tasks.added = task('Rinse'); });
    await stop(b);
    const reloaded = await boot(b);
    expect((await reloaded.engine.getDocJson(idOf('Chores'))).tasks.added).toEqual(task('Rinse'));
    const again = await reloaded.ask({ type: 'export-backup', tiers: ['docs'] });
    expect(again.docs.find((d: any) => d.metadata.name === 'Notes').markdown).toBe(markdown);
  });

  it('is read back by the device that made it, as copies beside the originals', async () => {
    const { h, tasks } = await deviceWithDocuments();
    const exported = throughFile(await h.ask({ type: 'export-backup', tiers: ['docs'] }));

    expect(await h.ask({ type: 'import-backup', payload: exported })).toMatchObject({ imported: 3, skipped: [] });

    const list: { id: string; name?: string }[] = await h.ask({ type: 'get-doc-list' });
    const chores = list.filter((d) => d.name === 'Chores').map((d) => d.id);
    expect(chores).toHaveLength(2);
    expect(chores).toContain(tasks);
    const copy = chores.find((id) => id !== tasks)!;
    expect(await h.engine.getDocJson(copy)).toEqual(await h.engine.getDocJson(tasks));
    // Independent of each other from here on.
    await h.engine.changeDoc(copy, (d: any) => { d.tasks.onlyInTheCopy = task('x'); });
    expect((await h.engine.getDocJson(tasks)).tasks.onlyInTheCopy).toBeUndefined();
  });

  it('holds a change that was not signed yet, as a copy of the content', async () => {
    // A change is signed as it is stored. Until then `Automerge.save` leaves it
    // out, and a backup made of that would lack it without saying so.
    const { h, notes } = await deviceWithDocuments();
    const A = automergeOf(h);
    const handle = await handleOf(h, notes);
    const stored = handle.change((d: any) => applyRichTextOps(A, d, ['content'], [
      { op: 'splice', index: 21, del: 0, text: ' and a draft' },
    ]));
    const doc = handle.doc();
    expect(A.hasUnpublishedChanges(doc)).toBe(true);

    const withoutTheDraft = (h.engine as any).khRepo.readSaved(A.save(doc));
    expect(withoutTheDraft.content).not.toContain('draft');   // the trap
    const saved = saveForBackup(A, doc);
    const read = (h.engine as any).khRepo.readSaved(saved);
    expect(read.content).toContain('and a draft');
    expect(A.spans(read, ['content'])).toEqual(A.spans(doc, ['content']));
    expect(read['@type']).toBe('Sentences');
    await stored;

    // And such a file restores: its content is copied into a new document.
    const b = await boot();
    const result = await b.ask({
      type: 'import-backup',
      payload: throughFile({
        format: 'drive-backup', version: 1, kind: 'snapshot', exportedAt: '', keyhive: KEYHIVE_STORAGE_GENERATION,
        docs: [{ bin: saved, metadata: { type: 'Sentences', name: 'Notes' } }],
      }),
    });
    expect(result).toMatchObject({ imported: 1, skipped: [] });
    const [entry] = await b.ask({ type: 'get-doc-list' });
    expect(automergeOf(b).spans((await handleOf(b, entry.id)).doc(), ['content'])).toEqual(A.spans(doc, ['content']));
  });

  it('waits for a change made a moment ago to be signed, so that it is saved with its history', async () => {
    const { h, tasks } = await deviceWithDocuments();
    const A = automergeOf(h);
    const handle = await handleOf(h, tasks);
    const changing = handle.change((d: any) => { d.tasks.newest = task('Newest'); });
    expect(A.hasUnpublishedChanges(handle.doc())).toBe(true);

    const doc = await (h.engine as any).signedDoc(tasks, handle);

    expect(A.hasUnpublishedChanges(doc)).toBe(false);
    expect(doc.tasks.newest).toEqual(task('Newest'));
    // So what is saved is the signed document, whole.
    const read = (h.engine as any).khRepo.readSaved(saveForBackup(A, doc));
    expect(A.getAllChanges(read)).toHaveLength(A.getAllChanges(doc).length);
    await changing;
  });

  it('exported right after a change, has that change and the history before it', async () => {
    const { h, tasks } = await deviceWithDocuments();
    const handle = await handleOf(h, tasks);
    const changing = handle.change((d: any) => { d.tasks.last = task('Last'); });
    const exported = throughFile(await h.ask({ type: 'export-backup', tiers: ['docs'] }));
    await changing;

    const b = await boot();
    await b.ask({ type: 'import-backup', payload: exported });
    const list: { id: string; name?: string }[] = await b.ask({ type: 'get-doc-list' });
    const id = list.find((d) => d.name === 'Chores')!.id;
    expect((await b.engine.getDocJson(id)).tasks.last).toEqual(task('Last'));
    expect(await historyLength(b, id)).toBe(await historyLength(h, tasks));
  });

  it('skips bytes that are not a document, and says which', async () => {
    const h = await boot();
    const result = await h.ask({
      type: 'import-backup',
      payload: {
        format: 'drive-backup', version: 1, kind: 'snapshot', exportedAt: '', keyhive: KEYHIVE_STORAGE_GENERATION,
        docs: [{ bin: new Uint8Array([1, 2, 3]), metadata: { name: 'Corrupt' } }],
      },
    });
    expect(result).toMatchObject({ imported: 0, skipped: ['Corrupt'] });
  });
});

describe('a full backup', () => {
  it('makes the device it is restored on the device it was taken from, at the next boot', async () => {
    const { h: a, tasks, calendar, notes } = await deviceWithDocuments();
    const identity = await a.ask({ type: 'kh-get-identity' });
    const tasksJson = await a.engine.getDocJson(tasks);
    const notesSpans = automergeOf(a).spans((await handleOf(a, notes)).doc(), ['content']);
    const exported = throughFile(await a.ask({ type: 'export-backup', tiers: ['full'] }));
    expect(exported.kind).toBe('full');
    // The original is gone: one engine per identity.
    await stop(a);

    // A device with an identity and a document of its own.
    const device = newDevice();
    const b = await boot(device);
    const own = await create(b, { '@type': 'TaskList', name: 'Mine', tasks: {} });
    const ownIdentity = await b.ask({ type: 'kh-get-identity' });
    expect(ownIdentity.agentId).not.toBe(identity.agentId);

    expect(await b.ask({ type: 'import-backup', payload: exported }))
      .toEqual({ imported: 0, skipped: [], reload: true, skippedFriends: 0 });
    // Until the reload it is still itself.
    expect((await b.ask({ type: 'kh-get-identity' })).agentId).toBe(ownIdentity.agentId);
    expect((await b.ask({ type: 'get-doc-list' })).map((d: any) => d.id)).toEqual([own]);
    await stop(b);

    const restored = await boot(device);
    expect(restored.types()).toContain('ready');
    expect(await restored.ask({ type: 'kh-get-identity' })).toEqual(identity);
    const list: { id: string; name?: string }[] = await restored.ask({ type: 'get-doc-list' });
    expect(list.map((d) => d.id).sort()).toEqual([tasks, calendar, notes].sort());
    expect(list.map((d) => d.id)).not.toContain(own);
    expect(await restored.engine.getDocJson(tasks)).toEqual(tasksJson);
    expect(automergeOf(restored).spans((await handleOf(restored, notes)).doc(), ['content'])).toEqual(notesSpans);
    // Writable as before, and nothing is applied a second time.
    await restored.engine.changeDoc(tasks, (d: any) => { d.tasks.after = task('After the restore'); });
    await stop(restored);
    const again = await boot(device);
    expect((await again.engine.getDocJson(tasks)).tasks.after).toEqual(task('After the restore'));
  });

  it('from an earlier storage generation comes back as documents, not as the device', async () => {
    // What a build before the upgrade wrote as its full backup: every stored
    // chunk under an array key, and no generation tag.
    const fx = loadLegacyFixture();
    const payload = throughFile({
      format: 'drive-backup', version: 1, kind: 'full', exportedAt: '',
      storage: fx.full.storage as any, kv: fx.full.kv,
    });

    const device = newDevice();
    const h = await boot(device);
    const identity = await h.ask({ type: 'kh-get-identity' });
    const result = await h.ask({ type: 'import-backup', payload });

    expect(result).toMatchObject({ imported: 3, skipped: [] });
    expect(identity.agentId).not.toBe(fx.agentId);
    const list: { id: string; name?: string }[] = await h.ask({ type: 'get-doc-list' });
    expect(list.map((d) => d.name).sort()).toEqual(['Chores', 'Notes', 'Trip']);
    const exportedBy = (name: string) => fx.snapshot.docs.find((d) => d.metadata?.name === name)!;
    for (const name of ['Chores', 'Trip']) {
      expect(await h.engine.getDocJson(list.find((d) => d.name === name)!.id)).toEqual(exportedBy(name).doc);
    }
    const again = await h.ask({ type: 'export-backup', tiers: ['docs'] });
    expect(again.docs.find((d: any) => d.metadata?.name === 'Notes').markdown).toBe(exportedBy('Notes').markdown);

    // Nothing was staged: the next boot is this same device, with the documents.
    await stop(h);
    const reloaded = await boot(device);
    expect(await reloaded.ask({ type: 'kh-get-identity' })).toMatchObject({ agentId: identity.agentId });
    expect((await reloaded.ask({ type: 'get-doc-list' })).map((d: any) => d.id).sort()).toEqual(list.map((d) => d.id).sort());
    expect(await device.kv.get(KEYS.docIds)).toHaveLength(3);
  });
});
