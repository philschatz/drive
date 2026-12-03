/**
 * PeerRow: what a member/device row says about reachability — the transport
 * when online, and when offline the time the device was last heard from in
 * place of the word "Offline".
 */
import { render, screen, act, fireEvent } from '@testing-library/preact';

// PeerDot pulls in presence → worker-api (import.meta / new Worker), which the
// jsdom jest env can't load.
jest.mock('./PeerDot', () => ({
  PeerDot: ({ identityKey, online, direct, label }: any) => (
    <span
      data-testid="peer-dot"
      data-identity={identityKey}
      data-online={String(!!online)}
      data-direct={String(!!direct)}
      data-label={label}
    />
  ),
}));

import { PeerRow, peerStatusText } from './PeerRow';
import type { DeviceStatus } from './use-devices';

const NOW = new Date('2026-11-30T12:00:00Z').getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
});
afterEach(() => jest.useRealTimers());

function row(status?: DeviceStatus, extra: Record<string, any> = {}) {
  return render(
    <PeerRow identityKey="agent-1" placeholder="agent-1…" status={status} statusTestId="status" {...extra} />,
  );
}
const status = () => screen.getByTestId('status');

describe('PeerRow status text', () => {
  it('names the transport of an online peer', () => {
    row({ online: true, transport: 'direct' });
    expect(status().textContent).toBe('P2P');
    expect(status().title).toBe('');
  });

  it('says "Via relay" for an online peer that is not direct', () => {
    row({ online: true, transport: 'relay' });
    expect(status().textContent).toBe('Via relay');
  });

  it('shows when an offline peer was last seen, in place of "Offline"', () => {
    row({ online: false, lastSeen: NOW - 3 * HOUR });
    expect(status().textContent).toBe('3 hours ago');
  });

  it('keeps the words "last seen", and the date, in the tooltip', () => {
    const lastSeen = NOW - 3 * HOUR;
    row({ online: false, lastSeen });
    expect(status().title).toBe(`Last seen 3 hours ago · ${new Date(lastSeen).toLocaleString()}`);
  });

  it('says "Offline" for a peer that was never seen', () => {
    row({ online: false });
    expect(status().textContent).toBe('Offline');
    expect(status().title).toBe('');
  });

  it('ignores a last-seen time on an online status', () => {
    expect(peerStatusText({ online: true, transport: 'relay', lastSeen: NOW - HOUR })).toBe('Via relay');
  });

  it('never reads a time a moment ahead of this clock as the future', () => {
    expect(peerStatusText({ online: false, lastSeen: NOW + 5_000 })).toBe('a few seconds ago');
  });

  it('moves the time on as the clock does, without being re-rendered from outside', () => {
    row({ online: false, lastSeen: NOW - 10_000 });
    expect(status().textContent).toBe('a few seconds ago');
    act(() => { jest.advanceTimersByTime(5 * MIN); });
    expect(status().textContent).toBe('5 minutes ago');
  });

  it('runs no timer for a row with no time to keep fresh', () => {
    row({ online: true, transport: 'relay' });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('shows no status at all when none is given', () => {
    row(undefined);
    expect(screen.queryByTestId('status')).toBeNull();
  });
});

describe('PeerRow', () => {
  it('draws the dot from the status, offline when there is none online', () => {
    row({ online: true, transport: 'direct' }, { name: 'Ana' });
    const dot = screen.getByTestId('peer-dot');
    expect(dot.getAttribute('data-online')).toBe('true');
    expect(dot.getAttribute('data-direct')).toBe('true');
    expect(dot.getAttribute('data-identity')).toBe('agent-1');
    expect(dot.getAttribute('data-label')).toBe('Ana');
  });

  it('shows the name, or the placeholder muted when there is none', () => {
    const { unmount } = row({ online: false }, { name: 'Ana' });
    expect(screen.getByText('Ana').className).not.toContain('text-muted-foreground');
    unmount();

    row({ online: false });
    expect(screen.getByText('agent-1…').className).toContain('text-muted-foreground');
  });

  it('puts `start` in place of the dot, for a row that is not a peer', () => {
    row(undefined, { start: <span data-testid="glyph" />, detail: 'This device' });
    expect(screen.queryByTestId('peer-dot')).toBeNull();
    expect(screen.getByTestId('glyph')).toBeTruthy();
    expect(screen.getByText('This device')).toBeTruthy();
  });

  it('trails the status with `end`, and passes the rest to the row', () => {
    const onClick = jest.fn();
    row({ online: false }, { end: <span data-testid="role">Admin</span>, 'data-testid': 'the-row', onClick });
    const end = status().parentElement!;
    expect([...end.children].map(n => n.textContent)).toEqual(['Offline', 'Admin']);
    fireEvent.click(screen.getByTestId('the-row'));
    expect(onClick).toHaveBeenCalled();
  });
});
