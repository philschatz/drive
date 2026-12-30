/** Replacing a document with parsed JSON (`replace-doc`), through a real engine. */
import { boot, stop, stopAll, type BootedEngine } from './support/real-engine';

jest.setTimeout(90_000);
afterEach(async () => { await stopAll(); });

const LIST = {
  '@type': 'TaskList', name: 'Chores',
  tasks: { a: { '@type': 'Task', title: 'Sweep' }, b: { '@type': 'Task', title: 'Dust' } },
};
const EDITED = {
  '@type': 'TaskList', name: 'Chores',
  tasks: { a: { '@type': 'Task', title: 'Sweep the hall' }, c: { '@type': 'Task', title: 'Mop' } },
};

const create = async (h: BootedEngine, initialJson: any): Promise<string> =>
  (await h.ask({ type: 'create-doc', initialJson, metadata: { type: initialJson['@type'], name: initialJson.name } })).docId;
const versions = async (h: BootedEngine, docId: string): Promise<number> =>
  (await h.ask({ type: 'get-doc-history', docId })).length;

it('adds one version, which can be taken back, and is there after a reload', async () => {
  const h = await boot();
  const docId = await create(h, LIST);
  const before = await versions(h, docId);

  await h.ask({ type: 'replace-doc', docId, json: EDITED });
  expect(await h.engine.getDocJson(docId)).toEqual(EDITED);
  expect(await versions(h, docId)).toBe(before + 1);

  await h.ask({ type: 'replace-doc', docId, json: EDITED });
  expect(await versions(h, docId)).toBe(before + 1); // the same file again is no change

  await stop(h);
  const again = await boot(h);
  expect(await again.engine.getDocJson(docId)).toEqual(EDITED);
  await again.ask({ type: 'restore-doc-to-version', docId, version: before - 1 });
  expect(await again.engine.getDocJson(docId)).toEqual(LIST);
});

it('may change the type, but not to or from DriveSettings', async () => {
  const h = await boot();
  const docId = await create(h, LIST);
  const calendar = { '@type': 'Calendar', name: 'Trip', events: {} };
  await h.ask({ type: 'replace-doc', docId, json: calendar });
  expect(await h.engine.getDocJson(docId)).toEqual(calendar);

  await expect(h.ask({ type: 'replace-doc', docId, json: { '@type': 'DriveSettings' } })).rejects.toThrow(/DriveSettings/);
  expect(await h.engine.getDocJson(docId)).toEqual(calendar);

  const settings = await create(h, { '@type': 'DriveSettings' });
  await expect(h.ask({ type: 'replace-doc', docId: settings, json: calendar })).rejects.toThrow(/DriveSettings/);
});
