import type { ResolvedEntry } from './commands';

const COMMANDS = {
  row: [['insert-row-above', 'add_row_above'], ['insert-row-below', 'add_row_below'], ['delete-rows', 'delete']],
  col: [['insert-col-left', 'add_column_left'], ['insert-col-right', 'add_column_right'], ['delete-cols', 'delete']],
} as const;

/**
 * Bottom bar while whole rows or columns are selected by their headers: insert
 * on either side, or delete, as many as are selected (the labels say how many).
 */
export function LineActionsBar({ kind, resolveCommand, onClose }: {
  kind: 'row' | 'col';
  resolveCommand: (id: string) => ResolvedEntry & { kind: 'command' };
  /** Drop the selection, which brings the sheet tabs back. */
  onClose: () => void;
}) {
  return (
    <div className="line-actions-bar" data-testid="line-actions-bar">
      <button
        className="inline-flex items-center justify-center h-10 w-10 rounded-full state-layer shrink-0"
        aria-label="Clear selection"
        title="Clear selection"
        onClick={onClose}
      >
        <span className="material-symbols-outlined" style={{ fontSize: 22 }}>close</span>
      </button>
      {COMMANDS[kind].map(([id, icon]) => {
        const entry = resolveCommand(id);
        return (
          <button
            key={id}
            disabled={!entry.isEnabled}
            onClick={entry.execute}
            className={'inline-flex items-center gap-1 h-10 px-3 rounded-full state-layer shrink-0 whitespace-nowrap md-label-large disabled:opacity-30'
              + (entry.danger ? ' text-error' : '')}
          >
            <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 20 }}>{icon}</span>
            {entry.label}
          </button>
        );
      })}
    </div>
  );
}
