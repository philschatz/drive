import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import type { DataValidationRule } from '../../../../shared/schemas/datagrid';

/**
 * The active sheet's dropdowns, newest first: where each applies, and where its
 * choices come from. Tapping one opens its editor; "Add dropdown" makes a new
 * one over the current selection.
 */
export function DataValidationSheet({
  open,
  onOpenChange,
  rules,
  describe,
  canEdit,
  canAdd,
  onOpenRule,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rules: Record<string, DataValidationRule> | undefined;
  /** A1 text for a rule's cells and its source. */
  describe: (rule: DataValidationRule) => { cells: string; source: string };
  canEdit: boolean;
  /** A cell is selected, so there is something for a new dropdown to apply to. */
  canAdd: boolean;
  onOpenRule: (ruleId: string) => void;
  onAdd: () => void;
}) {
  const entries = Object.entries(rules ?? {}).sort((a, b) => b[1].index - a[1].index);
  const go = (fn: () => void) => { onOpenChange(false); fn(); };
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="max-h-[85vh] p-4 overflow-y-auto">
        <div data-testid="dv-sheet">
          <SheetHeader>
            <SheetTitle className="pr-8">Dropdowns</SheetTitle>
          </SheetHeader>
          {entries.length === 0 && (
            <p className="mt-2 text-sm text-on-surface-variant">
              No dropdowns on this sheet. A dropdown offers the values of a range of
              cells as a cell's choices, and refuses anything else typed into it.
            </p>
          )}
          <md-list style={{ background: 'transparent' }} className="mt-2">
            {entries.map(([id, rule]) => {
              const { cells, source } = describe(rule);
              return (
                <md-list-item key={id} type="button" data-testid={`dv-rule-${id}`} onClick={() => go(() => onOpenRule(id))}>
                  <md-icon slot="start">arrow_drop_down_circle</md-icon>
                  <div slot="headline" className="truncate">{cells}</div>
                  <div slot="supporting-text" className="truncate">Choices from {source}</div>
                </md-list-item>
              );
            })}
            {canEdit && (
              <>
                {entries.length > 0 && <md-divider role="separator" />}
                <md-list-item
                  type="button"
                  data-testid="dv-add"
                  disabled={!canAdd || undefined}
                  onClick={canAdd ? () => go(onAdd) : undefined}
                >
                  <md-icon slot="start">add</md-icon>
                  <div slot="headline">Add dropdown</div>
                  {!canAdd && <div slot="supporting-text">Select the cells first</div>}
                </md-list-item>
              </>
            )}
          </md-list>
        </div>
      </SheetContent>
    </Sheet>
  );
}
