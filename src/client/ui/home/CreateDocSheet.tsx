/**
 * Create bottom sheet — opened by Home's FAB. Lists the registered doc-type
 * plugins, then one row per importer Home is given (`allImporters()`), each
 * opening a file picker for its formats.
 */
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { DOC_PLUGINS, type DocTypePlugin, type DocImporter } from '@/doc-plugins';

interface CreateDocSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (plugin: DocTypePlugin) => void;
  importers: DocImporter[];
  onImport: (importer: DocImporter) => void;
}

export function CreateDocSheet({ open, onOpenChange, onCreate, importers, onImport }: CreateDocSheetProps) {
  // Close the sheet first so the action's own UI (navigation, file picker)
  // isn't stacked under it.
  const pick = (fn: () => void) => () => {
    onOpenChange(false);
    fn();
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="max-h-[85vh] p-4">
        <SheetHeader>
          <SheetTitle>Create</SheetTitle>
        </SheetHeader>
        <md-list style={{ background: 'transparent' }} className="mt-2" data-testid="create-doc-sheet">
          {DOC_PLUGINS.map(p => (
            <md-list-item key={p.type} type="button" onClick={pick(() => onCreate(p))}>
              <md-icon slot="start">{p.icon}</md-icon>
              <div slot="headline">{p.createLabel}</div>
            </md-list-item>
          ))}
          <md-divider role="separator" />
          {importers.map(imp => (
            <md-list-item key={imp.label} type="button" onClick={pick(() => onImport(imp))}>
              <md-icon slot="start">{imp.icon}</md-icon>
              <div slot="headline">{imp.label}</div>
            </md-list-item>
          ))}
        </md-list>
      </SheetContent>
    </Sheet>
  );
}
