/**
 * ChoicePickerSheet: a dropdown cell's choices. md-list-item is an inert host
 * under jsdom, so rows are reached by testid; MdTextField is a plain <input>.
 */
import { render, screen, fireEvent } from '@testing-library/preact';
import { ChoicePickerSheet } from './ChoicePickerSheet';

function setup(props: Partial<Parameters<typeof ChoicePickerSheet>[0]> = {}) {
  const picked: string[] = [];
  const onOpenChange = jest.fn();
  const onEditRule = jest.fn();
  render(
    <ChoicePickerSheet
      open
      onOpenChange={onOpenChange}
      choices={['Groceries', 'Rent', '12']}
      current=""
      canEdit
      onPick={v => picked.push(v)}
      onEditRule={onEditRule}
      {...props}
    />,
  );
  return { picked, onOpenChange, onEditRule };
}

const rows = () => screen.getAllByTestId('choice');
const rowText = () => rows().map(r => r.textContent);

describe('ChoicePickerSheet', () => {
  it('lists the choices, checking the current one in any spelling', () => {
    setup({ current: 'rent ' });
    expect(rowText()).toEqual(['Groceries', 'Rentcheck', '12']);
  });

  it('picking closes the sheet, then hands over the choice', () => {
    const { picked, onOpenChange } = setup();
    fireEvent.click(rows()[1]);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(picked).toEqual(['Rent']);
  });

  it('Clear empties the cell, and is offered only when it holds something', () => {
    const { picked } = setup({ current: 'Rent' });
    fireEvent.click(screen.getByTestId('choice-clear'));
    expect(picked).toEqual(['']);
  });

  it('offers no Clear for an empty cell', () => {
    setup({ current: '' });
    expect(screen.queryByTestId('choice-clear')).toBeNull();
  });

  it('Edit dropdown opens the rule', () => {
    const { onEditRule, picked } = setup();
    fireEvent.click(screen.getByTestId('choice-edit-rule'));
    expect(onEditRule).toHaveBeenCalled();
    expect(picked).toEqual([]);
  });

  it('says so while the choices are not known, rather than showing none', () => {
    setup({ choices: null });
    expect(screen.getByTestId('choice-loading')).toBeTruthy();
    expect(screen.queryAllByTestId('choice')).toEqual([]);
  });

  describe('the filter of a long list', () => {
    const many = Array.from({ length: 20 }, (_, i) => `Category ${i}`)
      .concat(['Groceries', 'Utilities: Taxes', 'Gas: car', 'Gifts']);
    const filterBy = (value: string) =>
      fireEvent.input(screen.getByTestId('choice-filter'), { target: { value } });
    const marked = () => rows().map(r =>
      Array.from(r.querySelectorAll('[data-testid="choice-hit"]')).map(h => h.textContent).join('|'));

    it('matches the typed letters in order with anything between, and marks them', () => {
      setup({ choices: many });
      expect(rows()).toHaveLength(24);
      filterBy('gcr');
      // All three letters turn up earlier in "Groceries".
      expect(rowText()).toEqual(['Groceries', 'Gas: car']);
      expect(marked()).toEqual(['G|c|r', 'G|c|r']);
    });

    it('puts the closest matches first and marks the run that matched', () => {
      setup({ choices: many });
      filterBy('tax');
      expect(rowText()[0]).toBe('Utilities: Taxes');
      expect(marked()[0]).toBe('Tax');
    });

    it('Enter picks the top match', () => {
      const { picked } = setup({ choices: many });
      filterBy('gi');
      expect(rowText()[0]).toBe('Gifts');
      fireEvent.keyDown(screen.getByTestId('choice-filter'), { key: 'Enter' });
      expect(picked).toEqual(['Gifts']);
    });

    it('says when nothing matches', () => {
      setup({ choices: many });
      filterBy('zzq');
      expect(screen.queryAllByTestId('choice')).toEqual([]);
      expect(screen.getByTestId('choice-no-match').textContent).toContain('zzq');
    });
  });

  it('shows no filter for a short list', () => {
    setup();
    expect(screen.queryByTestId('choice-filter')).toBeNull();
  });

  it('read-only: lists the choices but picks nothing', () => {
    const { picked } = setup({ canEdit: false, current: 'Rent', onEditRule: undefined });
    fireEvent.click(rows()[0]);
    expect(picked).toEqual([]);
    expect(screen.queryByTestId('choice-clear')).toBeNull();
    expect(screen.queryByTestId('choice-edit-rule')).toBeNull();
  });
});
