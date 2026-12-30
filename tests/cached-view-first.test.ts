/** The cached view of a document goes out before the load, which blocks the engine. */
import { boot, stop, stopAll } from './support/real-engine';

jest.setTimeout(90_000);
afterEach(async () => { await stopAll(); });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const NAME = '.name';
const TASKS = '.tasks';

it('answers from the cache, and the question that follows, before it loads the document', async () => {
  const first = await boot();
  const { docId } = await first.ask({
    type: 'create-doc', initialJson: { '@type': 'TaskList', name: 'Chores', tasks: { a: { '@type': 'Task', title: 'Sweep' } } },
  });
  await first.engine.handleMessage({ type: 'subscribe-query', subId: 1, docId, filter: NAME } as any);
  await first.engine.handleMessage({ type: 'subscribe-query', subId: 2, docId, filter: TASKS } as any);
  await stop(first);

  const again = await boot(first);
  const order: string[] = [];
  const repo = (again.engine as any).khRepo;
  const open = repo.openDocument;
  repo.openDocument = (...args: any[]) => { order.push('load'); return open(...args); };
  const ask = async (subId: number, filter: string) => {
    await again.engine.handleMessage({ type: 'subscribe-query', subId, docId, filter } as any);
    if (again.emitted.some((e) => e.type === 'query-result' && e.subId === subId)) order.push(filter);
  };

  // As a page does: the view and the document at once, then what the view leads to.
  const name = ask(1, NAME);
  const opened = again.ask({ type: 'open-doc', docId });
  await name;
  await sleep(200);
  await ask(2, TASKS);
  await opened;
  expect(order.slice(0, 3)).toEqual([NAME, TASKS, 'load']);
});

it('loads at once when nothing is cached', async () => {
  const first = await boot();
  const { docId } = await first.ask({ type: 'create-doc', initialJson: { '@type': 'TaskList', name: 'Chores', tasks: {} } });
  await stop(first);
  const again = await boot(first);
  const wait = jest.spyOn(globalThis, 'setTimeout');
  await (again.engine as any).cachedAnswersSent();
  expect(wait).not.toHaveBeenCalled();
  wait.mockRestore();
  await again.ask({ type: 'open-doc', docId });
});
