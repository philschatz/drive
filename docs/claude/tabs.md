# Tabs

### Tabs & the single engine

**There may only ever be one engine per device.** An engine is one keyhive instance of the device's identity writing that identity's whole state to one storage, and presence, version pinning and the WebRTC bridge are one-per-device by design. The `drive-tab-leader` Web Lock is the *only* thing enforcing it: the relay used to refuse a second socket with the same peerId, but peerIds are now per boot, so two engines would both connect and pair with each other. (Current keyhive recovers from a lost key by rotating, so a second instance is no longer certain to corrupt the first — but it is not a supported or tested mode, and without Web Locks, e.g. plain http on a LAN address, nothing prevents it.)

So the engine is per *device*, not per tab. The tab that wins the `drive-tab-leader` Web Lock (`ui/multi-tab.ts`) boots the Worker and runs `ui/tab-router.ts`; every other tab forwards the same worker protocol to it over a `BroadcastChannel` (`ui/tab-transport.ts`, envelopes in `client/shared/tab-channel.ts`). `SharedWorker` is deliberately **not** used — Chrome for Android has none, and module-type SharedWorker is explicitly excluded there.

The seam is `WorkerClient`, which depends on nothing but `postMessage`: `worker-api.ts` is handed a `WorkerTransport` and is unaware which case it got. Nothing in `src/shared/drive-engine.ts` or the worker shell knows tabs exist — the router earns that by fixing up what is per-client:

- **ids.** Every `WorkerClient` mints request ids and subIds from 1, so two tabs both send `id: 1`. The router rewrites them to globally-unique ids inbound and restores each client's own outbound.
- **doc-scoped subscriptions.** `subscribe-presence` / `-validation` carry no id, so they are refcounted across clients (first subscribe and last unsubscribe only) and deliveries fan out; a client that subscribes second is caught up from the router's cached delivery, since the engine only re-announces on a subscribe it actually receives. `subscribe-cursors` forwards the *union* of every tab's caret tokens, because the engine stores them wholesale per docId+path.
- **outbound routing.** `result`/`query-result`/`open-doc-progress` unicast by id; presence/validation by doc-sub set; `kh-rdv-event` by the rendezvous its tab created; everything else broadcasts. Sticky broadcasts are replayed to a tab joining a warm leader (`peer-connected`/`-disconnected` share one slot so a stale disconnect can't look newest).

Consequences worth knowing:

- **A `MessagePort` cannot cross a `BroadcastChannel`.** Only the leader bridges WebRTC (`transport.onLeader`), and the HyperFormula worker no longer gets a port into the engine — `doc-plugins/datagrid/hf-bridge.ts` proxies its `subscribe-query`/`unsubscribe-query` through `subscribeQuery` instead.
- **A change of leader reloads the other tabs.** A follower's ids and subscriptions live in the leader's router; when it disappears there is nothing to re-bind them to. Closing a *follower* costs nothing.
- **Version pinning is engine state**, so a history-pinned view in one tab pins that doc in all of them.
- **Presence is one state per device** (one engine, one `Presence`), so `focusedField` is a single slot every tab writes to. The presence store (`ui/common/presence.tsx`) therefore lets only a *visible* tab write it — a hidden tab opening a document, or answering a newcomer, announces `viewing` and nothing else — and a tab re-asserts its path on becoming visible, changed or not, since it cannot know what another tab wrote meanwhile.
- A backgrounded leader that the browser freezes pauses sync for followers until it is revisited. Not corrupting — a frozen tab's worker is suspended too.
