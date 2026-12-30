/** Dropping a JSON file on the source inspector replaces the document. */
import { render, screen, fireEvent, waitFor } from '@testing-library/preact';

jest.mock('../worker-api');
import * as api from '../worker-api';
import { SourceViewer } from './SourceViewer';
import { Toaster } from '@/components/ui/toast';

const mock = api as any;
const DOC = 'doc-replace';
const DATA = { '@type': 'TaskList', name: 'Chores', tasks: { a: { '@type': 'Task', title: 'Sweep' } } };
const NEXT = { '@type': 'TaskList', name: 'Chores', tasks: {} };

/** A dropped file as the view reads it (jsdom's File has no .text()). */
const file = (name: string, content: unknown) =>
  ({ name, text: async () => (typeof content === 'string' ? content : JSON.stringify(content)) }) as unknown as File;
const transfer = (...files: File[]) => ({ dataTransfer: { types: ['Files'], files, dropEffect: 'none' } });

let confirmed: jest.SpyInstance;
beforeEach(async () => {
  mock.__reset();
  window.location.hash = `#/source/${DOC}`;
  confirmed = jest.spyOn(window, 'confirm').mockReturnValue(true);
  mock.__setDoc(DOC, JSON.parse(JSON.stringify(DATA)));
});
afterEach(() => jest.restoreAllMocks());

async function open(props: { readOnly?: boolean } = {}) {
  render(<><Toaster /><SourceViewer docId={DOC} {...props} /></>);
  await waitFor(() => expect(document.querySelector('[data-testid="source-row"]')).toBeTruthy());
  // Write access arrives asynchronously; the Add button shows once it has.
  if (!props.readOnly) await screen.findByLabelText('Add property');
}

it('uses the manual worker-api mock', () => expect(mock.__isMock).toBe(true));

it('shows the overlay during the drag and replaces the document on OK', async () => {
  await open();
  fireEvent.dragEnter(document.body, transfer());
  expect((await screen.findByTestId('drop-overlay')).textContent).toContain('Drop to replace this document');

  fireEvent.drop(document.body, transfer(file('chores.json', NEXT)));
  await waitFor(() => expect(mock.__getDoc(DOC)).toEqual(NEXT));
  expect(screen.queryByTestId('drop-overlay')).toBeNull();
  const question = confirmed.mock.calls[0][0];
  expect(question).toContain('Replace "Chores" with chores.json?');
  expect(question).toContain('Keys: 6 now, 3 in the file.');
  expect(question).not.toContain('type changes');
});

it('says so when the type changes, and writes nothing on Cancel', async () => {
  confirmed.mockReturnValue(false);
  await open();
  fireEvent.drop(document.body, transfer(file('trip.json', { '@type': 'Calendar', name: 'Trip', events: {} })));
  await waitFor(() => expect(confirmed).toHaveBeenCalled());
  expect(confirmed.mock.calls[0][0]).toContain('The type changes from TaskList to Calendar.');
  expect(mock.__getDoc(DOC)).toEqual(DATA);
});

it.each([
  ['two files', [file('a.json', NEXT), file('b.json', NEXT)], /Drop one JSON file/],
  ['a file that is not JSON', [file('a.txt', 'hello')], /not readable as JSON/],
  ['a JSON array', [file('a.json', [1])], /expected a JSON object/],
])('refuses %s', async (_name, files, message) => {
  await open();
  fireEvent.drop(document.body, transfer(...files));
  expect(await screen.findByText(message)).toBeTruthy();
  expect(confirmed).not.toHaveBeenCalled();
  expect(mock.__getDoc(DOC)).toEqual(DATA);
});

it('refuses a document that cannot be edited', async () => {
  await open({ readOnly: true });
  fireEvent.drop(document.body, transfer(file('chores.json', NEXT)));
  expect(await screen.findByText(/cannot be edited/)).toBeTruthy();
  expect(confirmed).not.toHaveBeenCalled();
});

it('reports a replacement the engine refused', async () => {
  jest.spyOn(mock, 'replaceDoc').mockRejectedValue(new Error('no such luck'));
  await open();
  fireEvent.drop(document.body, transfer(file('chores.json', NEXT)));
  expect(await screen.findByText(/was not replaced: no such luck/)).toBeTruthy();
});
