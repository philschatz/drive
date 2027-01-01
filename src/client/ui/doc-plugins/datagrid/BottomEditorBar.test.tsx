import { render, screen, within } from '@testing-library/preact';
import { BottomEditorBar } from './BottomEditorBar';

/** The quick-action labels, for commands labelled with their id. */
function buttons(lineSelection: 'row' | 'col' | null): string[] {
  const noop = () => {};
  render(
    <BottomEditorBar
      value="" onInput={noop} onEditorFocus={noop} onCommit={noop} onCancel={noop} onTab={noop} onBlur={noop}
      onHighlightsChange={noop} functionNames={[]} readOnly={false} apiRef={{ current: null }}
      onInsertFormula={noop} aggregates={null} multiSelect lineSelection={lineSelection}
      resolveCommand={id => ({ kind: 'command', id, label: id, isEnabled: true, execute: noop } as any)}
    />,
  );
  return within(screen.getByTestId('quick-actions-row')).getAllByRole('button').map(b => b.getAttribute('aria-label')!);
}

describe('BottomEditorBar quick actions', () => {
  it('has the actions of whole rows, and the formatting after them', () => {
    expect(buttons('row')).toEqual([
      'insert-row-above', 'insert-row-below', 'delete-rows', 'move-rows-up', 'move-rows-down',
      'set-row-height', 'hide-rows',
      'toggle-bold', 'toggle-strikethrough', 'Alignment',
    ]);
  });

  it('has those of columns, and none for rows', () => {
    const labels = buttons('col');
    expect(labels).toContain('delete-cols');
    expect(labels).not.toContain('delete-rows');
  });

  it('keeps the two inserts for a cell', () => {
    expect(buttons(null)).toEqual(['toggle-bold', 'toggle-strikethrough', 'Alignment', 'insert-row-below', 'insert-col-right']);
  });
});
