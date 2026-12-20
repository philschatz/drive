import { useEffect, useMemo, useState } from 'preact/hooks';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { MdTextField } from '@/components/ui/md-text-field';
import { fuzzyFilter } from '../../common/fuzzy-match';
import { matchChoice } from './data-validation';

/** Past this many choices the sheet offers a filter field above the list. */
const FILTER_FROM = 12;

/**
 * The choices of a dropdown cell, as a bottom sheet: the cell's current value
 * checked, "Clear" to empty the cell and, for an editor, "Edit dropdown" to
 * change the rule itself. Picking closes the sheet first, then hands the value
 * to `onPick` — one cell write, so one change and one undo step.
 *
 * A long list gets a filter field. It is fuzzy — the typed letters in order,
 * anything between them ("gcr" finds "Groceries") — with the choices where
 * they turn up earliest first, the matched letters marked, and Enter picking
 * the top one (see common/fuzzy-match.ts).
 *
 * `choices` is null until the HyperFormula worker has read the source range
 * (it may be on a sheet the grid has not loaded): the sheet says so instead of
 * showing an empty list that looks like a dropdown with no choices.
 */
export function ChoicePickerSheet({
  open,
  onOpenChange,
  choices,
  current,
  canEdit,
  onPick,
  onEditRule,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  choices: string[] | null;
  /** The cell's value as shown. */
  current: string;
  canEdit: boolean;
  /** The picked choice, or '' for Clear. */
  onPick: (value: string) => void;
  /** Open the rule editor (absent when the rule cannot be edited). */
  onEditRule?: () => void;
}) {
  const [filter, setFilter] = useState('');
  useEffect(() => { if (open) setFilter(''); }, [open]);

  const checked = choices ? matchChoice(current, choices) : null;
  const shown = useMemo(() => (choices ? fuzzyFilter(filter, choices) : null), [choices, filter]);

  const canClear = canEdit && current !== '';
  const pick = (value: string) => {
    onOpenChange(false);
    onPick(value);
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="max-h-[85vh] p-4 overflow-y-auto">
        {/* SheetContent doesn't forward extra props — testid goes on a wrapper */}
        <div data-testid="choice-picker">
          <SheetHeader>
            <SheetTitle className="pr-8">Choose a value</SheetTitle>
          </SheetHeader>

          {choices && choices.length > FILTER_FROM && (
            <div className="mt-2">
              <MdTextField
                label="Filter"
                data-testid="choice-filter"
                value={filter}
                onInput={setFilter}
                onEnter={() => { if (canEdit && filter.trim() && shown?.length) pick(shown[0].text); }}
              />
            </div>
          )}

          {choices === null ? (
            <p className="mt-3 text-sm text-on-surface-variant" data-testid="choice-loading">
              The choices aren't available yet.
            </p>
          ) : choices.length === 0 ? (
            <p className="mt-3 text-sm text-on-surface-variant" data-testid="choice-empty">
              The cells this dropdown takes its choices from are empty.
            </p>
          ) : null}

          <md-list style={{ background: 'transparent' }} className="mt-2">
            {shown?.map(({ text: choice, segments }) => (
              <md-list-item
                key={choice}
                type={canEdit ? 'button' : undefined}
                data-testid="choice"
                onClick={canEdit ? () => pick(choice) : undefined}
              >
                <div slot="headline">
                  {segments.map((seg, i) => (
                    seg.hit ? <span key={i} className="choice-hit" data-testid="choice-hit">{seg.text}</span> : seg.text
                  ))}
                </div>
                {checked === choice && <md-icon slot="end">check</md-icon>}
              </md-list-item>
            ))}
            {shown?.length === 0 && filter.trim() !== '' && (
              <p className="px-4 py-2 text-sm text-on-surface-variant" data-testid="choice-no-match">
                No choice matches "{filter.trim()}".
              </p>
            )}
            {shown?.length && (canClear || onEditRule) ? <md-divider role="separator" /> : null}
            {canClear && (
              <md-list-item type="button" data-testid="choice-clear" onClick={() => pick('')}>
                <md-icon slot="start">backspace</md-icon>
                <div slot="headline">Clear</div>
              </md-list-item>
            )}
            {onEditRule && (
              <md-list-item
                type="button"
                data-testid="choice-edit-rule"
                onClick={() => { onOpenChange(false); onEditRule(); }}
              >
                <md-icon slot="start">edit</md-icon>
                <div slot="headline">Edit dropdown</div>
              </md-list-item>
            )}
          </md-list>
        </div>
      </SheetContent>
    </Sheet>
  );
}
