# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

It holds the rules most tasks need. The detail is in `docs/claude/`. **Before changing an area in this table, read its file**: it records constraints the code does not show.

| Working on | Read |
|---|---|
| Where code goes, file importers, frontend stack, dependency versions, schemas, routes, CalDAV | `docs/claude/codebase.md` |
| An item editor, `PropertySheet`, `FieldEditor`, rename sheets | `docs/claude/editors.md` |
| Presence, peer names and colours, "last seen" | `docs/claude/presence.md` |
| Relay, WebRTC, secure channel, subduction, discovery, invite and device links | `docs/claude/sync.md` |
| The worker boundary, `tab-router`, multiple tabs, the engine lock | `docs/claude/tabs.md` |
| Keyhive, sharing and roles, groups, storage formats, bumping keyhive or automerge | `docs/claude/keyhive.md` |
| The Timeline document type | `docs/claude/timeline.md` |
| The Practice document type | `docs/claude/practice.md` |
| Writing or debugging tests, Jest mocks, Playwright | `docs/claude/testing.md` |
| Log levels, noisy output, environment variables | `docs/claude/logging.md` |

## Project Overview

Collaborative document editor built on Automerge CRDTs. Document types: Calendar, TaskList, DataGrid, Counters, Sentences, Kitchen, Timeline, Practice. The frontend is a Preact PWA; the backend is an Express server with CalDAV support. Documents sync in real time via automerge-repo through a WebSocket relay, upgrading to direct WebRTC channels when possible.

## Commands

```bash
npm run dev          # Dev server with the relay embedded (port 3000)
npm run build        # Vite production build (frontend → dist/)
npm run test:unit    # Jest unit tests
npm test             # Jest + Playwright (full suite)
npm run test:pw      # Playwright E2E; picks a free port and rebuilds dist/
npx jest src/bitrot-caldav/parser.test.ts   # One test file

# Type checking: two separate tsconfigs, run both
npx tsc --noEmit                          # Node side (src/relay, src/bitrot-caldav, src/cli)
npx tsc -p tsconfig.client.json --noEmit  # Frontend (src/client/ + src/shared/)
```

## Architecture

- `src/relay/`: WebSocket relay, production SPA host, Vite dev plugin
- `src/bitrot-caldav/`: CalDAV bridge
- `src/cli/`: headless drive peer. The scripts repo's drive-sync service runs on `headless.ts`: keep its exports stable
- `src/client/ui/`: main thread, everything Preact/DOM. Document types are in `doc-plugins/<type>/`, shared hooks and components in `common/`
- `src/client/worker/`: the Web Worker that runs the Automerge repo and keyhive. The UI reaches it only through `ui/worker-api.ts`
- `src/client/shared/`: modules used by both browser threads
- `src/shared/`: portable code (no DOM, no Preact), used by the browser and the Node programs
- `tests/`: repo-root Jest suites. `src/client/tests-pw/`: Playwright

**Import boundaries** (enforced by `tests/layering.test.ts`): `src/shared/**` never imports from `src/client/**`, and `src/client/ui` and `src/client/worker` never import each other, type-only imports included. Code two of them need goes in `src/client/shared` (browser APIs allowed) or `src/shared` (portable).

**Adding a document type:** a `plugin.tsx` in `ui/doc-plugins/<type>/` plus a schema in `src/shared/schemas/`, registered in `DOC_PLUGINS` (`doc-plugins/index.ts`) and `SCHEMA_PLUGINS` (`schemas/index.ts`).

### Documents

- **Maps over arrays**: events, tasks and rows are `Record<string, Item>`, so concurrent edits do not conflict
- **No stored IDs**: a document's identity is its Automerge repo handle
- **`@type`** selects the schema and the view. URLs are type-free (`#/d/<docId>`); build them with `ui/common/doc-urls.ts`. Transient state (focused field, selected cell) never goes in the URL
- Mutate only inside `handle.change()` callbacks, and patch nested properties with `deepAssign()` (`src/shared/deep-assign.ts`), which leaves sibling fields alone
- `updateDoc` sends `fn.toString()` to the worker, so a change function must be self-contained: no closures, no imports

### Tabs & the single engine

**There may only ever be one engine per device**, and one per data directory. The `drive-tab-leader` Web Lock is the only thing enforcing it in the browser. Never start a second engine on the same identity. Detail: `docs/claude/tabs.md`.

### Keyhive

Detail: `docs/claude/keyhive.md`.

- keyhive, its bridge and the automerge packages are pinned **exactly**. Do not bump them without reading the file: a newer keyhive can fail to read stored documents
- Never bypass `KeyhiveOps.assertManageable`: revoking a group's founder leaves the group with no members, for everyone
- `src/shared/keyhive-repo.ts` is the only import of the bridge; every keyhive call is in `src/shared/keyhive-ops.ts`
- Create a document through the engine or `KeyhiveRepo.createDocument` / `importDocument`, never `repo.create`: that is where the user group becomes its co-root
- A document is signed and stored only as ciphertext. A saved binary (`Automerge.save`) is read with `KeyhiveRepo.readSaved`, not `Automerge.load`
- Storage is on its third generation, in its own place (`drive-storage` in the browser, `drive.sqlite` on disk). What older versions stored is read only through `LegacyStorage` and never written

## Key Conventions

- When an error or bug occurs, create a test that reproduces it first. Then fix it.
- This is Preact, not React. Radix works through preact/compat aliases; components in `ui/components/ui/` follow shadcn/radix patterns. Styling is Tailwind v4, with theme tokens in `src/client/assets/globals.css`
- Client imports use `@/` (→ `src/client/ui/`); `@client/` (→ `src/client/`) is for the rare reach into `shared/` or `worker/`
- Item editors are built from `ui/common/PropertySheet.tsx`, and a single-field pane makes exactly one document change, on Save. Rename through `ui/common/RenameSheet.tsx`, never `window.prompt`
- Presence comes by default from `DocRoute`, `DocumentTitleBar` and `PropertySheet`: do not wire it per input
- Log through `createLogger` from `src/shared/logger.ts`. `console.*` in `src/**` is for temporary debugging only and fails `tests/no-raw-console.test.ts`. Per-message lines are `debug`, lifecycle lines `info`
- Dependencies held back on purpose: `hyperformula` 3.x, `preact` 10, `temporal-polyfill` 0.3.2, `typescript` 6. Reasons are in `docs/claude/codebase.md`
- The scripts repo (`../scripts`, beside this one) imports `practice/bank-file.ts` and `schemas`: moving either, or changing the Practice type, means changing both repos together
- No real test questions in this repo: Practice examples and fixtures are invented, because published LSAT tests may not be redistributed

## Testing

- **Playwright is only for tests that need two browsers/tabs or a genuinely browser-only runtime.** Single-browser tests belong in Jest (jsdom)
- `*.test.ts` runs in node, `*.test.tsx` in jsdom. Jest runs the real keyhive WASM and bridge; two real peers fit in Jest with `tests/support/two-peer-harness.ts`, and a whole real engine with `tests/support/real-engine.ts`. Prefer those to a stubbed engine for anything that stores, signs or encrypts: stubs passed while a backup could not be read back
- UI container tests mock `worker-api` with `src/client/ui/__mocks__/worker-api.ts`. Use the `md-text-field.tsx` / `md-select.tsx` wrappers, not raw `md-*` fields, and bind `input`, never `change`
- Setting `PW_PORT` reuses a running server and skips the build, so a stale `dist/` gives false failures. Leave it unset
- **Throwaway files are named `tmp-*`** (gitignored; the repo auto-commits everything else). A probe spec is `tmp-<name>.probe.spec.ts`
