import { fireEvent, render, screen } from '@testing-library/preact';
import { LineActionsBar } from './LineActionsBar';

it.each([
  ['row', ['insert-row-above', 'insert-row-below', 'delete-rows']],
  ['col', ['insert-col-left', 'insert-col-right', 'delete-cols']],
] as const)('runs the insert and delete commands of a %s', (kind, ids) => {
  const ran: string[] = [];
  render(
    <LineActionsBar
      kind={kind}
      onClose={() => { ran.push('close'); }}
      resolveCommand={id => ({ kind: 'command', id, label: id, isEnabled: true, execute: () => { ran.push(id); } } as any)}
    />,
  );
  for (const id of ids) fireEvent.click(screen.getByRole('button', { name: id }));
  fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
  expect(ran).toEqual([...ids, 'close']);
});
