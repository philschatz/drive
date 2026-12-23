import { useState, useEffect, useCallback, useRef, useMemo } from 'preact/hooks';
import { usePeerList } from '../common/automerge';
import { ConnectionStatus } from '../common/ConnectionStatus';
import { createDoc, updateDoc, subscribeQuery, fetchDocList, archiveDoc, onDocListUpdated, onUnseenChangesUpdated, getUnseenChanges, HOME_SUMMARY_QUERY } from '../worker-api';
import { getMyAccess, onKeyhiveStateChanged } from '../common/keyhive-api';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/alert';
import { Progress } from '@/components/ui/progress';
import { Fab } from '@/components/ui/fab';
import { AccessIcon } from '@/components/AccessIcon';
import { OverflowMenu, type OverflowMenuItem } from '../common/OverflowMenu';
import { ListRow } from '../common/ListRow';
import { CreateDocSheet } from './CreateDocSheet';
import { RenameSheet } from '../common/RenameSheet';
import { iconForType, docTypeLabel, type DocTypePlugin, type DocImporter, type ImportProgress } from '@/doc-plugins';
import { docUrl, shareUrl, sourceUrl } from '@/common/doc-urls';
import { relativeTime } from '../../../shared/relative-time';
import { settingSet, settingSetSync } from '../../shared/idb-storage';
import { allImporters, acceptFor, extensionList, importFiles, filesFromDrop } from './importers';
import { useFileDrop } from '../common/use-file-drop';
import { useInstallNudge } from './install-nudge';
import { createLogger } from '../../../shared/logger';

const log = createLogger('home');

declare const __APP_VERSION__: string;
declare const __BUILD_TIME__: string;

interface DocEntry {
  type: string;
  documentId: string;
  name: string;
  count: number | null;
  lastUpdated: string | null;
  loading: boolean;
  /** null = no access / revoked, undefined = not yet checked */
  access?: string | null;
}

function applyQueryResult(prev: DocEntry[], docId: string, result: any, lastModified?: number): DocEntry[] {
  return prev.map(e => {
    if (e.documentId !== docId) return e;
    const type = typeof result.type === 'string' ? result.type : 'unknown';
    const count = result.eventCount || result.taskCount || result.cellCount || result.recipeCount || null;
    const lastUpdated = lastModified ? new Date(lastModified * 1000).toISOString() : e.lastUpdated;
    return { ...e, type, name: result.name || e.name, count, lastUpdated, loading: false };
  });
}

/**
 * One document row: a Material two-line list item. It is a real link, so opening
 * a doc in a new tab (Cmd/Ctrl+click, middle-click) works and right-click still
 * offers Copy link address. The four things you can do *to* a document rather
 * than *in* it live behind the kebab.
 *
 * Rename leads, because a hold runs the first action and holding a row means
 * "edit this" everywhere else in the app — renaming is the nearest a document
 * row has to that. Actions stay listed but disabled when access doesn't allow
 * them (sharing is admin-only, renaming needs edit), and a disabled first action
 * means no hold at all: which action a gesture runs shouldn't depend on
 * permissions, and the kebab still reaches the rest.
 */
function DocListItem({ entry, unseenFlag, onShare, onRename, onArchive }: {
  entry: DocEntry;
  unseenFlag: boolean;
  onShare: (entry: DocEntry) => void;
  onRename: (entry: DocEntry) => void;
  onArchive: (entry: DocEntry) => void;
}) {
  const noAccess = entry.access === null;
  const canShare = entry.access === 'admin';
  const canRename = entry.access === 'edit' || entry.access === 'admin';
  const supporting = entry.loading
    ? 'Loading…'
    : noAccess
      ? 'No access'
      : `${relativeTime(entry.lastUpdated)} · (${(entry.count ?? 0).toLocaleString()})`;

  return (
    <ListRow
      data-testid="doc-row"
      href={docUrl(entry.documentId)}
      actionsLabel={`More actions for ${entry.name || 'Untitled'}`}
      actions={[
        { icon: 'edit', label: 'Rename', onSelect: () => onRename(entry), disabled: !canRename },
        { icon: 'share', label: 'Share', onSelect: () => onShare(entry), disabled: !canShare },
        { icon: 'archive', label: 'Archive', onSelect: () => onArchive(entry) },
        { icon: 'code', label: 'View source', href: sourceUrl(entry.documentId), dividerBefore: true },
      ]}
      end={
        // Admin gets no glyph — it's the norm (you made the doc); only the levels
        // that differ from it (read / edit / no access) are worth calling out.
        entry.access !== 'admin' ? (
          <span className="inline-flex items-center justify-center h-8 w-8 text-muted-foreground">
            <AccessIcon access={entry.access ?? null} style={{ fontSize: 18 }} />
          </span>
        ) : null
      }
    >
      <md-icon slot="start">{iconForType(entry.type)}</md-icon>
      <div
        slot="headline"
        className="flex items-center gap-1.5"
        style={noAccess ? { textDecoration: 'line-through', opacity: 0.6 } : undefined}
      >
        <span className="truncate">{entry.name || 'Untitled'}</span>
        {!noAccess && unseenFlag && (
          <span
            data-testid="unseen-dot"
            className="w-2 h-2 rounded-full shrink-0 bg-primary"
            title="New changes since you last viewed this document"
          />
        )}
      </div>
      <div slot="supporting-text" title={entry.lastUpdated || undefined}>{supporting}</div>
    </ListRow>
  );
}

export function Home({ path }: { path?: string }) {
  const [entries, setEntries] = useState<DocEntry[]>([]);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [importStatus, setImportStatus] = useState<ImportProgress | null>(null);
  const [listLoading, setListLoading] = useState(true);
  // Bottom sheets: the FAB's "Create" chooser, and Rename — which a row's kebab
  // or a hold opens, so it needs a slot of its own.
  const [createOpen, setCreateOpen] = useState(false);
  const [renameEntry, setRenameEntry] = useState<{ documentId: string; name: string } | null>(null);
  const repoPeers = usePeerList();

  useEffect(() => { document.title = 'Automerge Documents'; }, []);

  // Reaching Home means the user deliberately left any open document, so forget
  // the "last opened doc" — a later cold PWA launch should land here, not
  // reopen where they were (see src/client/main.tsx).
  useEffect(() => {
    settingSetSync('last-opened-doc', null);
    settingSet('last-opened-doc', null).catch(() => {});
  }, []);

  // Pull the doc list from the worker (the source of truth). Results flow into `entries`
  // via the onDocListUpdated subscription below.
  useEffect(() => {
    fetchDocList().catch((err) => log.warn('fetchDocList failed:', err)).finally(() => setListLoading(false));
  }, []);

  // Per-doc "new changes since last viewed" flags, computed and pushed by the
  // worker (kept separate from `entries` — one writer instead of three).
  const [unseen, setUnseen] = useState<Record<string, boolean>>(() => getUnseenChanges());
  useEffect(() => onUnseenChangesUpdated(setUnseen), []);

  // Subscribe to worker-pushed doc list updates
  useEffect(() => {
    return onDocListUpdated((list) => {
      setEntries((prev) => {
        const existing = new Map(prev.map((e) => [e.documentId, e]));
        return list.map(
          (e) =>
            existing.get(e.id) ?? {
              documentId: e.id,
              type: e.type || 'unknown',
              name: e.name || e.id.slice(0, 8),
              count: null,
              lastUpdated: null,
              loading: true,
            },
        );
      });
    });
  }, []);

  // Subscribe to doc summaries from the worker
  // Sort IDs so reordering entries doesn't trigger re-subscription
  const docIdKey = entries.map(e => e.documentId).sort().join(',');
  useEffect(() => {
    const docIds = docIdKey ? docIdKey.split(',') : [];
    if (docIds.length === 0) return;
    const unsubs = docIds.map(docId =>
      subscribeQuery(docId, HOME_SUMMARY_QUERY, (result, _heads, lastModified) => {
        if (!result) return;
        setEntries(prev => applyQueryResult(prev, docId, result, lastModified));
      }, undefined, { peek: true, meta: true }) // listing docs ≠ viewing them; meta = keep lastUpdated live
    );

    // Fetch keyhive access for every doc (all docs are encrypted/keyhive-backed).
    const fetchAccessForDocs = () => {
      for (const docId of docIds) {
        getMyAccess(docId).then(access => {
          setEntries(prev => prev.map(e =>
            e.documentId === docId ? { ...e, access: access?.toLowerCase() ?? null } : e
          ));
        }).catch(() => {
          setEntries(prev => prev.map(e =>
            e.documentId === docId ? { ...e, access: null } : e
          ));
        });
      }
    };
    fetchAccessForDocs();

    // Re-fetch access when keyhive state changes (member added/revoked)
    const unsubStateChanged = onKeyhiveStateChanged(fetchAccessForDocs);

    return () => { unsubs.forEach(u => u()); unsubStateChanged(); };
  }, [docIdKey]); // eslint-disable-line react-hooks/exhaustive-deps


  const handleCreate = async (plugin: DocTypePlugin) => {
    // Create immediately as "Untitled" — the doc opens with its title inline-
    // editable (and Rename in the title-bar menu), so no blocking name prompt.
    const { docId } = await createDoc(plugin.createInitialDoc('Untitled'), { type: plugin.type, name: 'Untitled' });
    window.location.hash = docUrl(docId);
  };

  const docLabel = (entry: DocEntry) => docTypeLabel(entry.type);

  const handleArchive = async (entry: DocEntry) => {
    const label = docLabel(entry);
    const capLabel = label.charAt(0).toUpperCase() + label.slice(1);
    setError('');
    // Optimistic removal — the worker's tombstone guarantees it sticks even
    // when the access revoke fails (e.g. a grant a contact issued).
    setEntries(prev => prev.filter(e => e.documentId !== entry.documentId));
    try {
      const { status } = await archiveDoc(entry.documentId);
      setMessage(status === 'revoked'
        ? `${capLabel} archived`
        : `${capLabel} archived on this device — your access couldn't be fully revoked, so it may still appear on your other devices`);
    } catch (err: any) {
      setError(`Failed to archive ${label}: ${err?.message ?? err}`);
    }
  };

  /**
   * Every imported file takes this path, picked or dropped: each goes to the
   * importer for its format (see importers.ts). One new document opens, as a
   * single pick always did; several are announced instead. Types with no
   * registered plugin open in the source inspector via DocRoute.
   */
  const importers = useMemo(() => allImporters(), []);
  const importing = useRef(false);
  const runImport = useCallback(async (files: File[]) => {
    if (files.length === 0 || importing.current) return;
    importing.current = true;
    setError('');
    setMessage('');
    try {
      const { created, failures } = await importFiles(files, importers, setImportStatus);
      if (failures.length) setError(`Import failed — ${failures.join('; ')}`);
      if (created.length === 1 && !failures.length) {
        window.location.hash = docUrl(created[0]);
      } else if (created.length) {
        setMessage(`Imported ${created.length} document${created.length === 1 ? '' : 's'}`);
      }
    } finally {
      importing.current = false;
    }
  }, [importers]);

  /** One picker behind every Create-sheet import row: the row narrows `accept`
   *  to its own formats. It takes several files, so a folder's worth can be
   *  picked in one go. */
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pickFiles = (importer: DocImporter) => {
    const input = fileInputRef.current;
    if (!input) return;
    input.accept = acceptFor([importer]);
    input.click();
  };
  const handlePicked = useCallback((e: Event) => {
    const input = e.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    runImport(files);
  }, [runImport]);

  /** Files dropped anywhere on the page — folders included (filesFromDrop). */
  const dragging = useFileDrop(dt => {
    if (importing.current) return;
    filesFromDrop(dt)
      .then(runImport)
      .catch((err: any) => setError(`Couldn't read the dropped files: ${err?.message ?? err}`));
  });

  /** Offered when the document list is empty — creates the bundled examples/. */
  const [creatingExamples, setCreatingExamples] = useState(false);
  const handleCreateExamples = useCallback(async () => {
    setError('');
    setMessage('');
    setCreatingExamples(true);
    try {
      const [{ exampleDocs }, { createDocsFromItems }] = await Promise.all([
        import('./examples'),
        import('./import-docs'),
      ]);
      const { created, failures } = await createDocsFromItems(exampleDocs(), 'Creating', setImportStatus);
      if (failures.length) setError(`Some examples couldn't be created — ${failures.join('; ')}`);
      if (created.length) setMessage(`Created ${created.length} example document${created.length === 1 ? '' : 's'}`);
    } catch (err: any) {
      setError(`Couldn't load the examples: ${err?.message ?? err}`);
    } finally {
      setCreatingExamples(false);
    }
  }, []);

  useInstallNudge();

  const sortedEntries = useMemo(() => {
    const indexById = new Map(entries.map((e, i) => [e.documentId, i]));
    const noAccess = (e: DocEntry) => e.access === null;
    return [...entries].sort((a, b) => {
      // No-access (revoked) docs always sink to the bottom
      const aNo = noAccess(a), bNo = noAccess(b);
      if (aNo !== bNo) return aNo ? 1 : -1;

      // Both have lastUpdated: sort newest first, tiebreak by id for stability
      if (a.lastUpdated && b.lastUpdated) {
        const cmp = b.lastUpdated.localeCompare(a.lastUpdated);
        return cmp !== 0 ? cmp : a.documentId.localeCompare(b.documentId);
      }
      // Only one has lastUpdated: it goes first
      if (a.lastUpdated && !b.lastUpdated) return -1;
      if (!a.lastUpdated && b.lastUpdated) return 1;
      // Neither has lastUpdated: preserve localStorage order
      return indexById.get(a.documentId)! - indexById.get(b.documentId)!;
    });
  }, [entries]);

  // The aggregate view is only useful with 2+ calendars to overlay. Count the
  // doc types it renders (see CALENDARISH_TYPES in AllCalendars), excluding
  // revoked docs.
  const calendarCount = useMemo(
    () => entries.filter(e => e.access !== null && (e.type === 'Calendar' || e.type === 'Calendar+Counters' || e.type === 'Calendar+Timeline')).length,
    [entries],
  );

  // Top-app-bar overflow: app-level destinations that used to be toolbar buttons.
  const homeMenuItems: OverflowMenuItem[] = [
    ...(calendarCount > 1
      ? [{ icon: 'date_range', label: 'All calendars', href: '#/calendars/' }]
      : []),
    { icon: 'group', label: 'Friends', href: '#/friends' },
    { icon: 'settings', label: 'Settings', href: '#/settings' },
  ];

  return (
    <div className="max-w-screen-md mx-auto px-2 sm:px-4 pb-28">
      {/* Top app bar */}
      <div className="flex items-center gap-2 min-h-14 pl-2">
        <h1 className="md-title-large font-bold flex-1 min-w-0 truncate">Documents</h1>
        <ConnectionStatus peers={repoPeers.map(peerId => ({ peerId }))} />
        <OverflowMenu aria-label="Menu" items={homeMenuItems} />
      </div>

      {importStatus && (
        <Alert className="mb-2 flex items-center gap-3">
          <span className="text-sm whitespace-nowrap">{importStatus.label}</span>
          <Progress className="flex-1" value={importStatus.progress} />
        </Alert>
      )}
      {message && (
        <Alert variant="success" className="mb-2 flex items-center justify-between">
          <span>{message}</span>
          <button className="ml-2 text-lg leading-none opacity-50 hover:opacity-100" onClick={() => setMessage('')}>&times;</button>
        </Alert>
      )}
      {error && (
        <Alert variant="destructive" className="mb-2 flex items-center justify-between">
          <span>{error}</span>
          <button className="ml-2 text-lg leading-none opacity-50 hover:opacity-100" onClick={() => setError('')}>&times;</button>
        </Alert>
      )}

      {/* Document list */}
      <md-list style={{ background: 'transparent' }}>
        {sortedEntries.map(entry => (
          <DocListItem
            key={entry.documentId}
            entry={entry}
            unseenFlag={!!unseen[entry.documentId]}
            onShare={e => { window.location.hash = shareUrl(e.documentId); }}
            onRename={e => setRenameEntry(e)}
            onArchive={e => {
              if (confirm(`Archive "${e.name || 'Untitled'}" ${docLabel(e)}?`)) handleArchive(e);
            }}
          />
        ))}
      </md-list>
      {entries.length === 0 && (
        listLoading ? (
          <p className="text-sm text-muted-foreground py-4">Loading documents…</p>
        ) : (
          <div className="py-6 text-center" data-testid="empty-home">
            <p className="md-body-medium text-muted-foreground mb-1">No documents yet.</p>
            <p className="md-body-medium text-muted-foreground mb-4">
              Would you like a few example documents to look through?
            </p>
            <Button variant="outline" onClick={handleCreateExamples} disabled={creatingExamples} data-testid="create-examples">
              <span className="material-symbols-outlined">auto_awesome</span>
              {creatingExamples ? 'Creating examples…' : 'Yes, create examples'}
            </Button>
          </div>
        )
      )}

      {/* Hidden file input behind the Create sheet's import rows (see pickFiles) */}
      <input type="file" multiple ref={fileInputRef} accept={acceptFor(importers)} style={{ display: 'none' }} onChange={handlePicked as any} data-testid="import-input" />

      <div className="text-xs text-muted-foreground mt-4 text-center">
        <a href={`https://github.com/philschatz/drive/commit/${__APP_VERSION__}`} target="_blank" rel="noopener noreferrer" className="hover:underline">{__APP_VERSION__}</a> · built {relativeTime(__BUILD_TIME__)}
      </div>

      {/* FAB → Create sheet (doc types + imports) */}
      <Fab icon="add" aria-label="New document" onClick={() => setCreateOpen(true)} />
      <CreateDocSheet
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreate={handleCreate}
        importers={importers}
        onImport={pickFiles}
      />

      {/* Shown while files are dragged over the page. It takes no pointer
          events: the window listeners in useFileDrop do the work. */}
      {dragging && (
        <div
          data-testid="drop-overlay"
          className="fixed inset-0 z-50 pointer-events-none bg-background/80 backdrop-blur-sm p-4"
        >
          <div className="h-full w-full rounded-3xl border-2 border-dashed border-primary flex flex-col items-center justify-center gap-2 text-center px-6">
            <span className="material-symbols-outlined text-primary" style={{ fontSize: 48 }}>upload_file</span>
            <p className="md-title-medium">{importStatus ? 'Wait for the current import to finish' : 'Drop to import'}</p>
            <p className="md-body-medium text-muted-foreground">{extensionList(importers)}</p>
          </div>
        </div>
      )}

      <RenameSheet
        open={!!renameEntry}
        title="Rename document"
        value={renameEntry?.name || 'Untitled'}
        onRename={name => {
          if (renameEntry) updateDoc(renameEntry.documentId, (d, n) => { d.name = n; }, name);
        }}
        onClose={() => setRenameEntry(null)}
      />
    </div>
  );
}
