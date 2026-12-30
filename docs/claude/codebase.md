# Codebase

### Directory Layout

Each top-level directory under `src/` is one program or one runtime, and the boundaries between them are enforced by `tests/layering.test.ts` — not just convention.

**Node programs** (three separate entry points, no shared process):

- `src/relay/` — the stateless WebSocket relay (`relay.ts`), the production SPA host (`serve.ts`), and the Vite dev plugin that embeds the relay in the dev server (`relay-plugin.ts`)
- `src/bitrot-caldav/` — the CalDAV bridge: RFC 4791 handler, `/dav` + `/admin` routes, and the ICS↔JMAP `parser.ts` / `serializer.ts`. Depends on `src/relay` (it embeds one) and on `src/cli` (how a Node program loads the stack and opens its storage: `keyhive-node-shim.ts`, `legacy-fs-storage.ts`)
- `src/cli/` — the headless drive peer: `cli.ts` (accept-invite, list/show/diff, and `sync`, the reference long-running loop) over `headless.ts`, the importable engine bootstrap (data dir, relay + WebRTC wiring; no import-time side effects). The scripts repo's drive-sync service (`../scripts/services/drive-sync/`) runs its own sync program on `headless.ts` — keep its exports stable. Also here: the JSON-file KVStore, how a Node program loads the stack and opens its storage (`keyhive-node-shim.ts`: a native import of keyhive, automerge and the Repo, and the SQLite file `drive.sqlite` in the data directory), the reader of what an older version left in `secure/` (`legacy-fs-storage.ts`), and the Node half of the WebRTC upgrade (`webrtc-node-bridge.ts` + the werift driver `werift-rtc.ts`)

**Browser** (`src/client/`) — split by *thread*, because the two halves cannot import each other:

- `src/client/ui/` — everything Preact/DOM. `main.tsx`, `App.tsx`, `worker-api.ts` (the main thread's handle on the worker), `tab-transport.ts`/`tab-router.ts`/`multi-tab.ts` (the cross-tab layer — see Tabs & the single engine), `webrtc-bridge.ts`, and the feature dirs: `doc-plugins/` (`calendar/`, `tasks/`, `datagrid/`, `counters/`, `sentences/`, `kitchen/`, `timeline/`, `practice/` + the registry `index.ts`/`types.ts`), `home/`, `source/`, `friends/`, `sharing/`, `settings/`, `debug/`, `components/`, `lib/`, and `common/` (shared UI hooks + components)
- `src/client/worker/` — the Web Worker: `automerge-worker.ts` and the things only it loads (`idb-kvstore.ts`)
- `src/client/shared/` — the small set of modules genuinely used by *both* threads: `idb-storage.ts`, `worker-client.ts`, `tab-channel.ts`, `databases.ts` (the IndexedDB database names), `legacy-idb-storage.ts` (the reader of the database an older version left)
- `src/client/assets/` — `globals.css` and `public/` (favicon, PWA icons). `index.html` stays at `src/client/` because it is Vite's root entry
- `src/client/tests-pw/` — Playwright E2E (editor UI specs + two-peer sync harness)

**Portable** (`src/shared/`) — code with no DOM and no Preact, imported by the browser *and* the Node programs: `drive-engine.ts`, `keyhive-repo.ts`/`keyhive-ops.ts`, `jq.ts`, `worker-protocol.ts`, `schemas/`, the WebRTC upgrade stack (`webrtc-relay-adapter.ts`, `webrtc-bridge-core.ts`, `webrtc-chunk.ts`, `ice-config.ts` — see Sync & Networking), the secure channel between devices (`secure-channel.ts`), the links documents sync over (`subduction-links.ts`, `ephemeral-frames.ts`, `record-batching.ts`, the adapter base `net-adapter.ts` — see Sync & Networking), storage (`drive-storage.ts` is what the backend stores in; `legacy-storage.ts`, `keyhive-format.ts` and `full-restore.ts` are the earlier generations, the reset and the staged restore — see Keyhive), the overlay-frame plumbing (`relay-overlay.ts`), the Timeline's date reasoning (`timeline/` — see Timeline), the Practice type's scoring and question choice (`practice/` — see Practice), and the small utilities. `tests/` holds the repo-root Jest suites.

**The one rule that matters:** `src/shared/**` must never import from `src/client/**`, and `src/client/ui` and `src/client/worker` must never import each other — including type-only imports, which are invisible at runtime and so would never fail loudly. Anything two of them need goes in `src/client/shared` (browser APIs allowed) or `src/shared` (portable). Adding a doc type means a `plugin.tsx` in `ui/doc-plugins/<type>/` plus a schema core in `src/shared/schemas/`, each registered in its list (`DOC_PLUGINS` in `doc-plugins/index.ts`, `SCHEMA_PLUGINS` in `schemas/index.ts` — `doc-plugins.test.tsx` fails if they drift).

**Importing files.** A plugin may declare `importers` (`DocImporter` in `doc-plugins/types.ts`): file formats that become a new document of its type — Calendar `.ics`, DataGrid `.xlsx`/`.csv`, Sentences `.md`. Home lists them with the one importer no type owns, whole-document `.json`, in `home/importers.ts` (`allImporters()`), and that list is its Create-sheet rows, its file picker and the formats it takes when files are dropped anywhere on the page (`common/use-file-drop.ts`; dropped folders are walked). So a new importer needs no change to Home. A file goes to the importer claiming its extension, else its MIME type; `doc-plugins.test.tsx` fails if two claim the same extension. plugin.tsx is in the main chunk, so an importer loads its parser with a dynamic `import()`.

**Replacing a document from JSON.** The source editor (and only it) takes a dropped JSON file and makes the document match it, as one change (`replace-doc`, `src/shared/apply-json.ts`). Items are matched by key, so a file with other ids deletes and re-adds them. Decided with Phil: the file's `@type` may differ, and a browser `confirm()` is enough. Only a change to or from `DriveSettings` is refused, because the settings check validates against the resulting type.

- It is not `syncToTarget`, which restores from an Automerge document: that assigns a changed string, which recreates the text and loses a concurrent edit to it. `applyJson` uses `updateText`, and rich text keeps its marks and blocks that way.
- An `ImmutableString` is `{ val }` in a downloaded file, so an object whose only key is a string `val` is always stored as one. Do not give a schema a map of that shape.

**DataGrid ids.** Lines and sheets made in the app get random ids (`shortId()`). The xlsx/csv importer mints ids that can be read: rows `r1`…, columns `c1`… by position, so `r12:c3` is C12, and a sheet's id from its name (`sheetIdsFromNames` in `import-xlsx.ts`: `joint_transactions`, at most 31 characters, which is why sheet ids have their own pattern, `DATAGRID_SHEET_ID_RE`).

- A line id is unique within its sheet, not within the document: every imported sheet has an `r1`. Never look up a reference's row or column id without the sheet it names. `resolveRef` (`formula-serialize.ts`) answers `#REF!` for a named sheet it has no lines for and does not try the current sheet's, and `rewriteFormulaForDeletion` leaves references to other sheets alone. While all ids were random, a lookup on the wrong sheet failed by itself; now it finds a cell.
- Only an import may number its lines: it is one peer writing a document nobody else has yet. Anything added later takes a random id, or two peers adding "row 13" at once would mint the same key.
- The number is the position at import. Rows are inserted, deleted and sorted afterwards, so never read a position out of an id: order is the `index` field.

**DataGrid whole columns, whole rows and open-ended ranges.** A range may leave out a line: `B:B` is stored `{C}:{C}`, `1:1` is `{R}:{R}`, and `B2:B` is `{RC}:{C}`. They follow Google Sheets, which has no header rule: `A:A` is the whole column, row 1 included, and `SUM` leaves a header out only because it is text. Skipping a header is `A2:A`. Decided with Phil: do not make `A:A` skip frozen rows, or formulas imported from Sheets that count or look up positions would give other answers.

- None of the three stores the sheet's last row. `serializeA1` fills it in each time the formula goes to HyperFormula, by which end of the range it is rendering (`B:B` → `B$1:B$5`), so a row added later is included. A typed `B2:B` used to be stored as `B2:B5`; formulas stored that way stay pinned.
- R1C1 text cannot be told from A1: a whole column is `C1`, a whole row `R1`. Fill, paste and the clipboard carry formulas as R1C1, so a caller holding R1C1 passes `notation: 'r1c1'` to `a1ToInternal`. Read as A1, `=SUM($A:$A)` filled down became `=SUM(C1:C1)`. Typed text and plain-text paste stay `'auto'`; pasted HTML is decided cell by cell (`parseHtmlClipboardCells`: only `data-sheets-formula` is R1C1).
- A formula that is only a range (`=Data!A:A`) goes to HyperFormula as an array, `={Data!A$1:A$5}` (`internalToA1`). HyperFormula answers `#VALUE!` to a bare range and to `ARRAYFORMULA` of one, and spills the array. A spill longer than the sheet is cut at its last row, where Sheets would add rows. The worker reports the size it would need (`cutOff` in `computed-values`), and after an edit in this tab the grid offers to add the lines. It never adds them by itself: one formula in a real workbook spills 28,034 cells.

**DataGrid LET, LAMBDA and data-sized spills** (`hf-lambda.ts`). HyperFormula 3 parses `LET(a, 1, a)` and `col(9)` but has no scope for the names. `LET`, `LAMBDA`, `REDUCE`, `CHOOSECOLS`, `CHOOSEROWS` and the three `REGEX…` functions are ours. `MAP`, `BYROW`, `BYCOL`, `SCAN` and `MAKEARRAY` were left out on purpose (decided with Phil).

- The module wraps the interpreter's `evaluateAstWithoutPostprocessing` and reads or replaces other HyperFormula internals. The test "the internals this relies on" in `hf-lambda.test.ts` fails when an upgrade moves one.
- A bound array is copied each time it is read. HyperFormula writes the result of `a + b` into `a` when `a` is a temporary, so without the copy `k = x` in a loop turns `k` into TRUEs and FALSEs. Do not drop the copy for speed without checking every operator.
- HyperFormula fixes a spill's size before it evaluates, pads a smaller result and throws on a larger one. `LET` and `REDUCE` answer with the size they last came to, recorded by cell address and a hash of the syntax tree (HyperFormula parses a new tree each time a cell is set). When that is wrong, `settleDynamicArrays` sets the cell again. Every evaluation in the worker must go through it. A result is cropped only at the root of a formula: cropped inside one, `SUM(LET(…))` loses rows.
- `settleDynamicArrays` also sets cells that showed `#SPILL!` again, because HyperFormula never recovers one by itself.
- `TODAY` is not volatile here. As a volatile function it re-ran the whole formula on every edit anywhere. The worker rebuilds on the first edit of a new day instead. `NOW` is still volatile.
- Build a workbook only with `buildEngine` (`hf-functions.ts`). It passes `TRUE` and `FALSE` as named expressions at build; added afterwards, each re-evaluates every formula that uses it.
- `COUNTIF` and its relatives count from a tally once a second plain-text criterion is asked of the same range, and text equality has a shortcut for plain ASCII. A formula that filters once per merchant is still slow on a long sheet: about 1.5 s per edit at 1,500 rows and 8 s at 5,800, measured on a busy machine. It runs in the worker, so typing does not stall, but results wait.
- Patterns run on JavaScript's regex engine and not on RE2 as in Sheets, so a bad enough pattern can hang the worker.
- A formula is stored with the spacing, line breaks and letter case it was typed with (function names are upper-cased). `formula-serialize.ts` replaces only the references in the text. HyperFormula gets it without whitespace.
- An .xlsx writes newer functions as `_xlfn.LET` and names as `_xlpm.a`. The importer drops the prefixes, and keeps the file's cached value when the formula cannot work here.

**DataGrid calculation progress.** The worker posts `progress` (`hf-progress.ts`) and `CalcProgress.tsx` shows it above the sheet tabs once a calculation has taken 300 ms.

- HyperFormula has no progress callback. `onFormulaEvaluated` (`hf-lambda.ts`) is called from the interpreter hook, once per formula. The count covers every loaded sheet, not only the one on screen.
- `null` means that nothing more is on its way, so the values on screen are final. The worker handles every message inside `reporting()`, which decides that, also when the handler throws.
- The count goes through a store and not through DataGrid state: the grid would draw every row again ten times a second.

**Opening a large document.** Automerge reads a document in one synchronous call: 19 s for a workbook of 110,000 formula cells, during which the engine answers nothing. So a load waits until the cached answers are out (`cachedAnswersSent` in `drive-engine.ts`), and the grid shows its saved copy in 2 s. Load documents only through `getOrLoadHandle`: a load that skips the wait holds the saved copy back.

**DataGrid touch menus.** iOS Safari sends no `contextmenu` event for a held touch. `useTouchContextMenu` sends one after 550 ms, so a cell's or header's `onContextMenu` is the one place that opens a menu. Do not rely on Radix's own hold timer: it opens the menu without telling the cell, and the menu is empty.

- The bottom bar opens while the mouse is still down and may cover the pressed cell, so its `click` can go missing. What a press on a cell does belongs in the document's `mouseup` handler (`cellDragRef`), not in `onClick`.

**DataGrid charts.** A sheet may hold `charts` (`DataGridChart` in `schemas/datagrid.ts`). The only type is `stackedBar`, drawn as horizontal bars by `StackedBarChart.tsx`.

- A chart is never drawn over the grid. Its anchor cell shows an icon, and a plain click or tap on that cell opens `ChartPanel`. This was decided with Phil: do not add floating charts, or dragging to move or resize one.
- A chart stores row and column ids, not A1 text. `series` is keyed by line id, and each entry's `index` gives the stacking order, so a custom order and skipped lines survive. `deleteLinesChange` and `deleteSheetChange` (`sheet-actions.ts`) repair the charts of *every* sheet that reads the changed one. A line inserted inside a chart's range does not join the chart.
- The HyperFormula worker computes the values (`eval-charts` → `chart-data`), because a chart's cells are often on a sheet the grid has not loaded. The grid sends only the charts that were opened on the current sheet, so a sheet with charts costs nothing until one is opened. The worker loads dependency sheets in rounds and rebuilds after each one, and it posts a chart only after the last round (`depsAwaited`). Posted earlier, a chart of a large workbook showed one series of fourteen for a minute, as if that were the data.
- ExcelJS drops charts, so the xlsx importer reads them itself (`import-charts.ts`, with `jszip` and `DOMParser`). That is why `jszip` is a direct dependency. It takes `barChart` and `bar3DChart` with `barDir=bar` and `grouping=stacked`, and skips the rest. Its log lines carry counts only, never cell contents.
- Series without a stored colour take the `--chart-series-*` variables in `datagrid.css`. Each set was checked against its surface with the dataviz palette validator. `MATERIAL_CATEGORICAL` failed that check, so do not swap it in.
- Chrome follows a touch tap with the mouse events a mouse would have sent, then a `mouseleave`. Two bugs came from that: the leave cleared the bar readout, and the click after a captured tap landed on the panel's backdrop and closed it. The fixes are the `held` flag in `StackedBarChart.tsx` and `swallowTapClickRef` in `DataGrid.tsx`. The touch tests in `datagrid-chart.spec.ts` cover both, and jsdom cannot.

### Two TypeScript Projects

- **`tsconfig.json`** — Node side (`src/relay/`, `src/bitrot-caldav/`, `src/cli/`), CommonJS, compiles to `dist/`
- **`tsconfig.client.json`** — Frontend (`src/client/` + `src/shared/`), ESNext modules, noEmit (Vite handles bundling)

### Frontend Stack

- **Preact** (not React) with `@preact/preset-vite` for JSX. Radix UI components work via preact/compat aliases.
- **Tailwind CSS v4** via `@tailwindcss/vite` plugin. Theme tokens in `src/client/assets/globals.css`.
- **schedule-x** for calendar rendering. It uses `@preact/signals` internally — `vite.config.ts` has `resolve.dedupe` to prevent duplicate Preact/signals instances.
- **Automerge WASM** is base64-inlined into the bundle via a custom Vite plugin: a 6.3 MB chunk, which is why `vite.config.ts` raises the PWA precache limit to 8 MB (a chunk over the limit fails the build, so that it is never silently missing offline).

**Versions held back on purpose** (tried 2026-12-24; re-check the reason before bumping):

- `hyperformula` stays on 3.x. 4.0 is under a proprietary licence: the `gpl-v3` key the DataGrid passes is invalid there and every function returns `#LIC!`. 3.x remains GPLv3.
- `preact` stays on 10 and `temporal-polyfill` on exactly 0.3.2: schedule-x names both as peers (`preact ^10`, `temporal-polyfill 0.3.2`), so they move when it does. preact 11 also fails the client type-check (a component may no longer return `ComponentChildren`) and most of the jsdom suites.
- `typescript` stays on 6. 7 has no JS API for `ts-node` to load (every Node entry point runs on it, the scripts repo's included), `ts-jest` does not accept it, and it drops `moduleResolution: node10` and `baseUrl` from `tsconfig.json`.
- keyhive and the automerge packages: see Keyhive.

`commander` and `@noble/curves` are ESM-only and reach the Node programs through `require`, which needs Node >= 22.12 wherever those run; the SQLite storage adapter uses `node:sqlite`, which makes it 22.13 (`engines` in `package.json`).

### Document Design Principles

Documents follow JSCalendar (RFC 8984) with modifications for CRDT collaboration:

- **Maps over Arrays**: Events, tasks, rows are `Record<string, Item>` for conflict-free concurrent edits
- **No stored IDs**: Document identity comes from the Automerge repo handle, not a field in the document
- **Single recurrence rule** per event (not an array) since editors don't support multiple
- **`@type` discriminator**: Each document has an `"@type"` (`"Calendar"`, `"TaskList"`, `"DataGrid"`, `"Calendar+Counters"`, `"Sentences"`, `"Kitchen"`, `"Calendar+Timeline"`, `"Practice"`) for schema dispatch. A `Calendar+…` type keeps its items as JSCalendar Events under `events`, so All Calendars renders it too

### Schema Validation

`src/shared/schemas/core.ts` defines a functional DSL for schema validation: `str()`, `num()`, `bool()`, `obj()`, `record()`, `union()`, `arr()`. Each document type has a schema definition and dependency checker in its own file under `schemas/`. Validators return `ValidationError[]` with paths and messages.

### Routing

`src/client/ui/App.tsx` defines hash routes via preact-router (custom `hashHistory`). Document URLs are **type-free**: `#/d/<docId>` for every doc type — the document's `@type` selects the view (see `DocRoute`), never the URL.

- `#/` → Home (document list)
- `#/d/:docId` → the editor for that document's `@type`
- `#/d/:docId/share` → Sharing screen (members, roles, invites)
- `#/source/:docId` → Raw JSON document inspector
- `#/settings`, `#/friends`, `#/add-friend/:token`, `#/link-device/:token` (a rendezvous `r.<id>.<key>` token — the contact bundle never rides the URL)

Routes are ranked by segment specificity, not JSX order, so the static `/d/:docId/share` wins over `DocRoute`'s `/d/:docId/:rest*`. Build doc URLs with the helpers in `src/client/ui/common/doc-urls.ts` (`docUrl`, `shareUrl`, `sourceUrl`) rather than string concatenation.

**Transient state never goes in the URL.** `<rest>` carries only real navigation (e.g. the DataGrid's `sheets/<sheetId>`, pushed via `pushDocHash` so Back moves between sheets). The focused field / selected cell is broadcast as presence (`useFocusPath`, and `PropertySheet` for an item editor) and is deliberately *not* mirrored into the hash.

### CalDAV

The backend implements CalDAV (RFC 4791) at `/dav/`. `src/bitrot-caldav/parser.ts` converts ICS→JMAP and `src/bitrot-caldav/serializer.ts` converts JMAP→ICS, enabling standard calendar clients to sync.
