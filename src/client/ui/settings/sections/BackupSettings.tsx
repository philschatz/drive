/**
 * Data Backup — tiered export/import of documents, settings, and (full tier)
 * identity keys.
 *
 * Layout: two exports (+ one more on a device that went through a keyhive reset)
 * + one import + the danger zone.
 *   - "Export documents & settings" → `exportBackup(['docs','settings'])` — a
 *     snapshot of every document's current state + the DriveSettings surface.
 *   - "Export full device backup" → `exportBackup(['full'])` — every kv pair and
 *     automerge/keyhive chunk, i.e. a device-migration backup that includes the
 *     identity keys. Confirmed first because it contains keys.
 *   - "Export pre-upgrade documents" → `exportLegacyBackup()`, shown only on a
 *     device a keyhive-format reset left old documents on (see
 *     src/shared/keyhive-format.ts). They are no longer in the document list but
 *     their data is still on disk; this is the way to get them out.
 *   - "Import backup" → a file input that auto-detects the tier (snapshot / full),
 *     confirms the matching restore, and reloads.
 *   - "Delete all data" — the full local-data erase (formerly its own Danger Zone
 *     section), kept last on the page it undoes.
 *
 * All handlers build their file element imperatively and `.click()` it rather
 * than rendering one: the click has to happen in the same task as the user's
 * gesture, and a permanently-mounted hidden `<input type="file">` would be a
 * stray focusable node sitting in a list.
 */
import { useEffect, useState } from 'preact/hooks';
import { showToast, showError } from '@/components/ui/toast';
import { useConfirm } from '../../common/ConfirmSheet';
import { exportBackup, importBackup, deleteAllData, exportLegacyBackup, getPreResetInfo } from '../../worker-api';
import { parseBackup, type BackupTier } from '../../../../shared/backup';
import { KEYHIVE_STORAGE_GENERATION } from '../../../../shared/keyhive-format';
import { SettingsGroup, SettingsProse } from '../SettingsGroup';
import { downloadBackupFile } from '../backup-download';

export function BackupSettings() {
  const { confirm, confirmSheet } = useConfirm();

  // Documents a keyhive-format reset left on disk (null = this device never had one).
  const [preReset, setPreReset] = useState<{ docCount: number } | null>(null);
  useEffect(() => {
    let live = true;
    getPreResetInfo().then((info) => { if (live) setPreReset(info); }).catch(() => { /* row stays hidden */ });
    return () => { live = false; };
  }, []);

  const doExport = async (tiers: BackupTier[], label: string): Promise<void> => {
    downloadBackupFile(await exportBackup(tiers), label);
    showToast('Backup exported.');
  };

  const handleExportPreUpgrade = async () => {
    try {
      const { payload, unreadable } = await exportLegacyBackup();
      downloadBackupFile(payload, 'pre-upgrade-backup');
      const n = payload.docs?.length ?? 0;
      const saved = `Saved ${n} document${n === 1 ? '' : 's'}.`;
      if (unreadable.length) showError(`${saved} ${unreadable.length} could not be read: ${unreadable.join(', ')}`);
      else showToast(saved);
    } catch (err: any) {
      showError('Export failed: ' + err.message);
    }
  };

  const handleExportSnapshot = async () => {
    try {
      await doExport(['docs', 'settings'], 'backup');
    } catch (err: any) {
      showError('Export failed: ' + err.message);
    }
  };

  const handleExportFull = async () => {
    if (!await confirm({
      title: 'Export full device backup?',
      body: (
        <p>
          The file contains your identity keys and every document. Anyone who gets it can
          read your data, so store it somewhere safe.
        </p>
      ),
      confirmLabel: 'Export backup',
      confirmIcon: 'download',
      'data-testid': 'confirm-backup-full-export',
    })) return;
    try {
      await doExport(['full'], 'full-backup');
    } catch (err: any) {
      showError('Export failed: ' + err.message);
    }
  };

  const handleImport = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const parsed = parseBackup(await file.text());
        if (parsed.kind === 'invalid') throw new Error(parsed.error);

        // A backup from an earlier storage generation (keyhive-format.ts) names
        // documents and user groups that no longer exist. Its documents are
        // recreated; a full one can no longer be put back as the device it was.
        const older = (parsed.payload.keyhive ?? 1) !== KEYHIVE_STORAGE_GENERATION;
        const ok = parsed.kind === 'full' && !older
          ? await confirm({
              title: 'Restore full device backup?',
              body: <p>Replaces ALL local data — your keys, documents, and settings — with the backup's contents, then reloads.</p>,
              confirmLabel: 'Restore backup',
              confirmIcon: 'restore',
              destructive: true,
              'data-testid': 'confirm-backup-full-import',
            })
          : await confirm({
              title: 'Restore documents & settings?',
              body: (
                <>
                  <p>Recreates your documents and merges your settings. This device's identity is kept; on a fresh device a new user group is created.</p>
                  {/* Said BEFORE the restore: it reloads the page, so nothing
                      shown after it would be seen. */}
                  {older && (
                    <p className="mt-2" data-testid="backup-import-older">
                      {parsed.kind === 'full'
                        ? 'This full device backup is from before this device was reset, so it can\'t be put back as it was. '
                        : 'This backup is from before this device was reset. '}
                      Its documents come back as new documents, without their version history.
                    </p>
                  )}
                  {/* Its friends are named by ids that no longer exist; the
                      engine drops them. */}
                  {older && Object.keys(parsed.payload.settings?.friends ?? {}).length > 0 && (
                    <p className="mt-2" data-testid="backup-import-stale-friends">
                      This backup is from before this device was reset, so its friends list
                      can't be restored. Add your friends again afterwards.
                    </p>
                  )}
                </>
              ),
              confirmLabel: 'Restore',
              confirmIcon: 'restore',
              'data-testid': 'confirm-backup-snapshot-import',
            });
        if (!ok) return;

        const result = await importBackup(parsed.payload);
        showToast('Backup restored.');
        if (result.reload) window.location.reload();
      } catch (err: any) {
        showError('Import failed: ' + err.message);
      }
    };
    input.click();
  };

  const handleDeleteAllData = async () => {
    if (!await confirm({
      title: 'Erase all local data?',
      body: (
        <>
          Every document, your identity and keys, friends and settings will be deleted, and the app
          reloads as a fresh install. <strong>Documents not shared with another device are lost
          forever.</strong>
        </>
      ),
      confirmLabel: 'Erase everything',
      confirmIcon: 'delete_forever',
      destructive: true,
      'data-testid': 'confirm-delete-all',
    })) return;
    try {
      await deleteAllData(); // terminates the worker, deletes all IndexedDB + localStorage, reloads
    } catch (err: any) {
      showError('Failed to delete data: ' + err.message);
    }
  };

  return (
    <>
      <SettingsProse>
        Export a snapshot of your documents and settings, or a full device backup that also
        includes your identity keys (for moving to a new device). Imports restore the matching
        tier — the file kind is detected automatically.
      </SettingsProse>

      <SettingsGroup label="Export">
        <md-list-item type="button" data-testid="backup-export-snapshot" onClick={handleExportSnapshot}>
          <md-icon slot="start">download</md-icon>
          <div slot="headline">Export documents &amp; settings</div>
          <div slot="supporting-text">Current versions of your documents plus friends and devices</div>
        </md-list-item>
        <md-list-item type="button" data-testid="backup-export-full" onClick={handleExportFull}>
          <md-icon slot="start">key</md-icon>
          <div slot="headline">Export full device backup</div>
          <div slot="supporting-text">Everything, including your identity keys — for moving devices</div>
        </md-list-item>
        {preReset && preReset.docCount > 0 && (
          <md-list-item type="button" data-testid="backup-export-pre-upgrade" onClick={handleExportPreUpgrade}>
            <md-icon slot="start">history</md-icon>
            <div slot="headline">Export pre-upgrade documents</div>
            <div slot="supporting-text">
              {preReset.docCount} document{preReset.docCount === 1 ? '' : 's'} from before this device was reset
            </div>
          </md-list-item>
        )}
      </SettingsGroup>

      <SettingsGroup label="Import">
        <md-list-item type="button" data-testid="backup-import" onClick={handleImport}>
          <md-icon slot="start">upload</md-icon>
          <div slot="headline">Import backup</div>
          <div slot="supporting-text">Restores a documents/settings or full device backup, then reloads</div>
        </md-list-item>
      </SettingsGroup>

      <SettingsProse>
        Erasing reloads the app as a fresh install — use it to recover from a corrupted local
        state. Documents not shared with another device are lost forever.
      </SettingsProse>

      <SettingsGroup label="Danger Zone">
        <md-list-item type="button" data-testid="danger-delete-all" onClick={handleDeleteAllData}>
          <md-icon slot="start" style={{ color: 'var(--md-sys-color-error)' }}>delete_forever</md-icon>
          <div slot="headline" style={{ color: 'var(--md-sys-color-error)' }}>Delete all data</div>
          <div slot="supporting-text">Every document, your keys, friends and settings</div>
        </md-list-item>
      </SettingsGroup>

      {confirmSheet}
    </>
  );
}
