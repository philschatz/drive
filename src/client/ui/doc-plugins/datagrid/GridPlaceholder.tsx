import { Button } from '@/components/ui/button';
import type { DataGridState } from './useDataGridDoc';

/** What stands where the grid would be when there is no grid to draw. */
export function GridPlaceholder({ state, onViewHistory, onAddSheet }: {
  state: DataGridState;
  /** Absent while the history sheet is already open. */
  onViewHistory?: () => void;
  /** Absent when the document cannot be edited (read-only, or an old version). */
  onAddSheet?: () => void;
}) {
  return (
    <div className="p-6 max-w-sm mx-auto mt-12 flex flex-col items-center gap-3 text-center" data-testid="grid-placeholder">
      {state.kind === 'loading' && (
        <p className="text-sm text-muted-foreground" role="status">Loading sheet…</p>
      )}
      {state.kind === 'error' && (
        <p className="text-sm text-destructive" role="alert">This sheet could not be read: {state.message}</p>
      )}
      {state.kind === 'ready' && (
        <p className="text-sm text-muted-foreground">Every column of this sheet is hidden.</p>
      )}
      {state.kind === 'empty' && (
        <>
          <p className="text-sm text-muted-foreground">
            This spreadsheet has no sheets. If it used to have some, an earlier version still does.
          </p>
          <div className="flex gap-2">
            {onViewHistory && <Button size="sm" variant="outline" onClick={onViewHistory}>View history</Button>}
            {onAddSheet && <Button size="sm" variant="outline" onClick={onAddSheet}>Add sheet</Button>}
          </div>
        </>
      )}
    </div>
  );
}
