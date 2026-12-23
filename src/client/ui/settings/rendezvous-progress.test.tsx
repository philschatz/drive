/**
 * RendezvousProgress: the steps both sides of a link see.
 *
 * Waiting on a link only means something while this device is on the relay —
 * the relay forgets it on the link when the socket drops — so a dropped socket
 * puts the steps back to the relay, until it is back and the link listened to
 * again.
 */
import { render, screen } from '@testing-library/preact';

let mockConnected = true;
jest.mock('../worker-api', () => ({ useWsStatus: () => mockConnected }));

import { RendezvousProgress } from './RendezvousProgress';

const ICON_STATE: Record<string, string> = {
  check_circle: 'done',
  progress_activity: 'active',
  radio_button_unchecked: 'pending',
};
/** A step's state, read off the icon drawn beside its label. */
const stateOf = (label: string) => ICON_STATE[screen.getByText(label).previousElementSibling?.textContent ?? ''];

function show(phase: 'waiting' | null) {
  render(
    <RendezvousProgress phase={phase} waitingLabel="Waiting…" transferLabel="Exchanging…" doneLabel="Done." />,
  );
}

beforeEach(() => { mockConnected = true; });

it('waits for the other device while on the relay', () => {
  show('waiting');
  expect(stateOf('Connected to relay')).toBe('done');
  expect(stateOf('Waiting…')).toBe('active');
});

it('goes back to the relay when the socket drops while waiting', () => {
  mockConnected = false;
  show('waiting');
  expect(stateOf('Reconnecting to relay…')).toBe('active');
  expect(stateOf('Waiting…')).toBe('pending');
});

it('connects first, before anything has happened', () => {
  mockConnected = false;
  show(null);
  expect(stateOf('Connecting to relay…')).toBe('active');
  expect(stateOf('Waiting…')).toBe('pending');
});
