import { test, expect } from '@playwright/test';
import { newPeer, waitFor, type Peer } from './support/peer';
import { setupSharedDoc, confirmDeviceLink } from './support/scenarios';
import { mdField } from './ui/support';

/**
 * Device names are exchanged both ways during the link rendezvous: each device
 * passes its own name in, and afterwards each device's device-name store holds
 * the OTHER device's name keyed by that device's agentId.
 */
test('linking a new device exchanges device names both ways', async ({ browser }) => {
  let deviceA: Peer | undefined;
  let deviceB: Peer | undefined;
  try {
    [deviceA, deviceB] = await Promise.all([newPeer(browser, 'deviceA'), newPeer(browser, 'deviceB')]);

    const idA = await deviceA.call('getIdentity');
    const idB = await deviceB.call('getIdentity');

    const NAME_A = '💻 Laptop A';
    const NAME_B = '📱 Phone B';

    // A (original) creates the rendezvous, passing its own device name.
    const { rendezvousId, key } = await deviceA.call('rendezvousCreateDeviceLink', NAME_A);
    const linkedPromise = confirmDeviceLink(deviceA, rendezvousId);

    // B (new) joins, passing its own device name.
    await deviceB.call('rendezvousJoinDeviceLink', rendezvousId, key, NAME_B);
    expect(await linkedPromise).toBe('linked');

    // A learned B's name (keyed by B's agentId) …
    await waitFor(
      () => deviceA!.call('getAllDeviceNames'),
      (names) => names[idB.agentId] === NAME_B,
      { label: 'deviceA learns deviceB name' },
    );
    // … and B learned A's name (keyed by A's agentId).
    await waitFor(
      () => deviceB!.call('getAllDeviceNames'),
      (names) => names[idA.agentId] === NAME_A,
      { label: 'deviceB learns deviceA name' },
    );

    // And the Settings device list renders the learned name as the row's headline
    // (deviceA sees a row for "Phone B"). The list is its own sub-screen;
    // `#/settings` is only a navigation index.
    await deviceA.page.evaluate(() => { location.hash = '#/settings/devices'; });
    // hasText is a substring match on innerText: an md-list-item's shadow innerText
    // carries a trailing newline, so an anchored regex would never match.
    const bRow = deviceA.page.getByTestId('device-row').filter({ hasText: NAME_B });
    await expect(bRow).toHaveCount(1, { timeout: 15_000 });

    // A remote device is relabellable: tap the row → Rename → Save. That persists
    // locally (the reported gap — other devices used to be read-only). The sheet
    // wiring itself is covered in jsdom by device-list.test.tsx; it is driven here
    // because the name has to actually be in this device's store for the reload
    // assertion below, and setDeviceName lives outside the worker API the test
    // bridge exposes.
    const RENAMED_B = "Bob's phone";
    await bRow.click();
    await expect(deviceA.page.getByTestId('device-options-sheet')).toBeVisible();
    await deviceA.page.getByTestId('device-rename').click();
    await mdField(deviceA.page, 'rename-input').fill(RENAMED_B);
    await deviceA.page.getByTestId('rename-save').click();
    await waitFor(
      () => deviceA!.call('getAllDeviceNames'),
      (names) => names[idB.agentId] === RENAMED_B,
      { label: 'deviceA relabels deviceB locally' },
    );

    // Device names must survive a reload: the worker seeds the main-thread cache
    // from IndexedDB on startup (else the field would fall back to a placeholder).
    await deviceA.page.goto('/');
    await deviceA.page.waitForFunction(() => !!(window as any).__drive, undefined, { timeout: 60_000 });
    await deviceA.page.evaluate(() =>
      Promise.all([(window as any).__drive.workerReady, (window as any).__drive.keyhiveReady]),
    );
    await waitFor(
      () => deviceA!.call('getAllDeviceNames'),
      (names) => names[idB.agentId] === RENAMED_B,
      { label: 'deviceA device name persists across reload' },
    );
  } finally {
    await deviceA?.close();
    await deviceB?.close();
  }
});

/**
 * Both devices converge onto one user-group over the encrypted relay rendezvous —
 * a single tiny QR carrying nothing but {id, key}, which is the only link form the
 * "Invite Another Device" UI builds.
 */
test('linking a new device via rendezvous converges both onto one user-group', async ({ browser }) => {
  let deviceA: Peer | undefined;
  let deviceB: Peer | undefined;
  try {
    [deviceA, deviceB] = await Promise.all([newPeer(browser, 'deviceA'), newPeer(browser, 'deviceB')]);

    // Device A (original) creates the rendezvous and gets a tiny id+key for the QR.
    const { userGroupId: groupA } = await deviceA.call('ensureUserGroup', { create: true });
    expect(groupA).toBeTruthy();
    const { rendezvousId, key } = await deviceA.call('rendezvousCreateDeviceLink');
    expect(rendezvousId.length).toBeLessThan(64);
    expect(key.length).toBeLessThan(64);

    // A is notified once the handshake completes. The worker now emits a richer
    // progress stream (waiting → peer-joined → sending → … → linked), so wait for
    // the terminal status rather than the first event.
    const linkedPromise = confirmDeviceLink(deviceA, rendezvousId);

    // Device B (new) joins via the same id+key (what opening the link does).
    await deviceB.call('rendezvousJoinDeviceLink', rendezvousId, key);
    expect(await linkedPromise).toBe('linked');

    // Both devices converge onto A's user-group and see each other.
    await waitFor(
      () => deviceB!.call('getIdentity'),
      (id) => id.userGroupId === groupA,
      { label: 'deviceB adopts shared group' },
    );
    await waitFor(
      () => deviceA!.call('listDevices'),
      (devices) => devices.length >= 2,
      { label: 'deviceA sees both devices' },
    );
    await waitFor(
      () => deviceB!.call('listDevices'),
      (devices) => devices.length >= 2,
      { label: 'deviceB sees both devices' },
    );

    // The device list marks a device online when the peer list contains a
    // peerId of that device — `<agentId>-drive`, plus a per-boot random
    // component under the newer bridge, so match on the agentId prefix.
    const hasDevice = (peers: string[], agentId: string) => peers.some((p) => p.startsWith(`${agentId}-`));
    const idB = await deviceB.call('getIdentity');
    const idA = await deviceA.call('getIdentity');
    await waitFor(
      () => deviceA!.call('getConnectedPeers'),
      (peers) => hasDevice(peers, idB.agentId),
      { label: 'deviceA sees deviceB online' },
    );
    await waitFor(
      () => deviceB!.call('getConnectedPeers'),
      (peers) => hasDevice(peers, idA.agentId),
      { label: 'deviceB sees deviceA online' },
    );

    // …and the Settings device list renders it. The row names the *transport*
    // rather than saying "Online" (see DeviceList.tsx: 'P2P' | 'Via relay' |
    // 'Offline'), since a dot's fill alone can't say which online device is
    // direct — so assert on that label, via the testid it carries for this.
    await deviceA.page.evaluate(() => { location.hash = '#/settings/devices'; });
    await expect(deviceA.page.getByTestId('device-transport').first())
      .toHaveText(/^(P2P|Via relay)$/, { timeout: 15_000 });

    // Disconnect deviceB entirely: the relay broadcasts a leave, deviceA's
    // worker translates it into peer-disconnected, and the row says when the
    // device was last heard from — moments ago — where it would say "Offline"
    // of a device it had never seen (PeerRow.tsx).
    await deviceB.close();
    deviceB = undefined;
    await waitFor(
      () => deviceA!.call('getConnectedPeers'),
      (peers) => !hasDevice(peers, idB.agentId),
      { label: 'deviceA drops the departed deviceB' },
    );
    // An anchored match is safe here: this targets the light-DOM <span>, not the
    // md-list-item host whose shadow innerText carries a trailing newline.
    const status = deviceA.page.getByTestId('device-transport').first();
    await expect(status).toHaveText(/ ago$/, { timeout: 15_000 });
    await expect(status).toHaveAttribute('title', /^Last seen .+ ago · /);

    // The time is this device's own record, kept across a reload: the engine
    // stores it when the device disappears and pushes it again at boot, so the
    // row does not fall back to "Offline" for a device it has seen.
    await deviceA.page.goto('/');
    await deviceA.page.waitForFunction(() => !!(window as any).__drive, undefined, { timeout: 60_000 });
    await deviceA.page.evaluate(() =>
      Promise.all([(window as any).__drive.workerReady, (window as any).__drive.keyhiveReady]),
    );
    await deviceA.page.evaluate(() => { location.hash = '#/settings/devices'; });
    await expect(deviceA.page.getByTestId('device-transport').first())
      .toHaveText(/ ago$/, { timeout: 15_000 });
  } finally {
    await deviceA?.close();
    await deviceB?.close();
  }
});

/**
 * Regression: a doc SHARED WITH the original device by a friend (access via
 * user-group membership, not authored locally) should also reach a newly linked
 * device once it adopts the shared group.
 */
test('a newly linked device loads a friend-shared document', async ({ browser }) => {
  let bob2: Peer | undefined;
  const { alice, bob, bobGroup, docId } = await setupSharedDoc(browser, 'edit');
  try {
    // bob (already has edit access to alice's doc) links a second device.
    bob2 = await newPeer(browser, 'bob2');
    const { rendezvousId, key } = await bob.call('rendezvousCreateDeviceLink');
    const linkedPromise = confirmDeviceLink(bob, rendezvousId);
    await bob2.call('rendezvousJoinDeviceLink', rendezvousId, key);
    expect(await linkedPromise).toBe('linked');

    await waitFor(
      () => bob2!.call('getIdentity'),
      (id) => id.userGroupId === bobGroup,
      { label: 'bob2 adopts bob\'s group' },
    );

    // The friend-shared doc must reach bob's second device.
    await waitFor(
      () => bob2!.call('getDocList'),
      (list) => list.some((e) => e.id === docId),
      { label: 'bob2 loads the friend-shared doc', timeout: 45_000 },
    );
  } finally {
    await alice.close();
    await bob.close();
    await bob2?.close();
  }
});

/**
 * Regression: same as above, but the ORIGINAL device has opted into SHARED
 * settings (it owns a keyhive-private DriveSettings doc). Linking a new device
 * must still load AND decrypt the original's existing documents — the new device
 * adopts the settings-doc pointer, and that adoption must not stall keyhive
 * convergence for the rest of the library. Default settings mode is Local, so
 * this Shared-host path is otherwise untested.
 */
test('a newly linked device loads documents when the host uses Shared settings', async ({ browser }) => {
  let deviceA: Peer | undefined;
  let deviceB: Peer | undefined;
  try {
    [deviceA, deviceB] = await Promise.all([newPeer(browser, 'deviceA'), newPeer(browser, 'deviceB')]);

    // Device A: established group + a document, THEN opt into Shared settings so it
    // owns a synced DriveSettings doc (the precondition that reproduces the bug).
    await deviceA.call('ensureUserGroup', { create: true });
    const { docId } = await deviceA.call('createDoc', {
      '@type': 'TaskList',
      name: 'My list',
      tasks: {},
    });
    await deviceA.call('enableSettingsSync');
    await waitFor(
      () => deviceA!.call('getSettingsMode'),
      (m) => m.mode === 'shared',
      { label: 'deviceA is in Shared settings mode' },
    );
    const { userGroupId: groupA } = await deviceA.call('ensureUserGroup', { create: true });
    expect(groupA).toBeTruthy();

    // Link device B via the encrypted rendezvous (what the UI does).
    const { rendezvousId, key } = await deviceA.call('rendezvousCreateDeviceLink');
    const linkedPromise = confirmDeviceLink(deviceA, rendezvousId);
    await deviceB.call('rendezvousJoinDeviceLink', rendezvousId, key);
    expect(await linkedPromise).toBe('linked');

    await waitFor(
      () => deviceB!.call('getIdentity'),
      (id) => id.userGroupId === groupA,
      { label: 'deviceB adopts shared group' },
    );

    // The original device's document must appear AND its content must decrypt on
    // the new device — despite the adopted (initially unavailable) settings doc.
    await waitFor(
      () => deviceB!.call('getDocList'),
      (list) => list.some((e) => e.id === docId),
      { label: 'deviceB loads the original device\'s doc (Shared host)', timeout: 45_000 },
    );
    await waitFor(
      () => deviceB!.call('queryDoc', docId, '.name').then((r) => r.result).catch(() => null),
      (result) => result === 'My list',
      { label: 'deviceB reads the synced doc content (Shared host)', timeout: 45_000 },
    );

    // The shared DriveSettings doc itself must also sync to deviceB (its adoption is
    // now event-driven, not re-polled every ingest). deviceA seeded its own device
    // name at startup, which enableSettingsSync copied into the shared doc; deviceB
    // learns it ONLY by loading that doc.
    const idA = await deviceA.call('getIdentity');
    await waitFor(
      () => deviceB!.call('getAllDeviceNames'),
      (names) => !!names[idA.agentId],
      { label: 'deviceB syncs the shared settings doc', timeout: 45_000 },
    );

    // Reopen device B (close & reopen the app): docs must still load on a fresh
    // worker init — the startup path, gated by findDanglingUserGroup, must not skip
    // reconcile for a legitimately-adopted group. Asserted here rather than in its
    // own test because this Shared-settings host is the harder configuration: the
    // adopted settings-doc pointer is the thing most likely to stall the startup
    // reconcile it guards.
    await deviceB.page.goto('/');
    await deviceB.page.waitForFunction(() => !!(window as any).__drive, undefined, { timeout: 60_000 });
    await deviceB.page.evaluate(() =>
      Promise.all([(window as any).__drive.workerReady, (window as any).__drive.keyhiveReady])
    );
    await waitFor(
      () => deviceB!.call('getDocList'),
      (list) => list.some((e) => e.id === docId),
      { label: 'deviceB still has the doc after reopen', timeout: 45_000 },
    );
  } finally {
    await deviceA?.close();
    await deviceB?.close();
  }
});

// ── The link asks before it links (through the real sheets) ──────────────────

/** Open "Link a device" on `host` and return the link it shows. */
async function showDeviceLink(host: Peer): Promise<string> {
  await host.page.evaluate(() => { location.hash = '#/settings/devices'; });
  await host.page.getByTestId('devices-link').click();
  // A device still on local settings is first asked whether to share them.
  const link = host.page.getByTestId('rendezvous-url');
  const syncChoice = host.page.getByTestId('link-sync-no');
  await expect(link.or(syncChoice)).toBeVisible({ timeout: 30_000 });
  if (await syncChoice.isVisible()) await syncChoice.click();
  await expect(link).toHaveValue(/#\/link-device\/r\./, { timeout: 30_000 });
  return link.inputValue();
}

/** Open a device link in a fresh browser — the new device — and tap through its gate. */
async function openDeviceLink(browser: import('@playwright/test').Browser, url: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(url);
  await page.getByTestId('link-device-confirm').click();
  return { context, page };
}

const deviceCount = async (peer: Peer) => (await peer.call('listDevices')).filter((d: any) => d.role !== null).length;

/**
 * The link is a secret anything might get hold of — a QR photographed over a
 * shoulder, a link in a chat. So opening it adds nothing: the device that
 * showed it asks, and the new device joins the account only on "Link this
 * device".
 */
test('a device link asks first, and nothing is linked until the tap', async ({ browser }) => {
  let host: Peer | undefined;
  let joiner: Awaited<ReturnType<typeof openDeviceLink>> | undefined;
  try {
    host = await newPeer(browser, 'host');
    await host.call('ensureUserGroup', { create: true });
    const url = await showDeviceLink(host);
    joiner = await openDeviceLink(browser, url);

    await expect(host.page.getByTestId('link-confirm')).toBeVisible({ timeout: 45_000 });
    await expect(joiner.page.getByTestId('link-device-asked')).toBeVisible({ timeout: 45_000 });
    // The QR and link are gone from the screen: they have done their job.
    await expect(host.page.getByTestId('rendezvous-url')).toHaveCount(0);
    // Asked, not done: this account still has one device.
    expect(await deviceCount(host)).toBe(1);

    await host.page.getByTestId('link-confirm-accept').click();
    await expect(joiner.page.getByTestId('link-device-done')).toBeVisible({ timeout: 60_000 });
    await waitFor(() => deviceCount(host!), (n) => n === 2, { label: 'the account to have two devices' });
  } finally {
    await joiner?.context.close();
    await host?.close();
  }
});

test('"Not my device" adds nothing, tells the device that asked, and shows a fresh link', async ({ browser }) => {
  let host: Peer | undefined;
  let joiner: Awaited<ReturnType<typeof openDeviceLink>> | undefined;
  try {
    host = await newPeer(browser, 'host');
    await host.call('ensureUserGroup', { create: true });
    const url = await showDeviceLink(host);
    joiner = await openDeviceLink(browser, url);
    await expect(host.page.getByTestId('link-confirm')).toBeVisible({ timeout: 45_000 });

    await host.page.getByTestId('link-confirm-decline').click();
    await expect(joiner.page.getByTestId('link-device-error')).toContainText(/did not accept/i, { timeout: 30_000 });
    expect(await deviceCount(host)).toBe(1);

    // The link that was used is dead; the sheet is showing another.
    const fresh = host.page.getByTestId('rendezvous-url');
    await expect(fresh).toHaveValue(/#\/link-device\/r\./, { timeout: 30_000 });
    expect(await fresh.inputValue()).not.toBe(url);
  } finally {
    await joiner?.context.close();
    await host?.close();
  }
});
