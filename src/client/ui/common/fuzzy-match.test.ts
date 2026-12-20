import { fuzzyFilter } from './fuzzy-match';

const texts = (q: string, list: string[]) => fuzzyFilter(q, list).map(h => h.text);
const marked = (q: string, text: string) =>
  fuzzyFilter(q, [text])[0]?.segments.filter(s => s.hit).map(s => s.text).join('|');

describe('fuzzyFilter', () => {
  it('matches the characters in order with anything between, ignoring case', () => {
    expect(texts('gcr', ['Groceries', 'Rent'])).toEqual(['Groceries']);
    expect(texts('GROC', ['groceries'])).toEqual(['groceries']);
    expect(texts('rcg', ['Groceries'])).toEqual([]); // order matters within a word
    expect(texts('groceriesx', ['Groceries'])).toEqual([]);
  });

  it('keeps everything, in order, for an empty query', () => {
    expect(fuzzyFilter(' ', ['b', 'a'])).toEqual([
      { text: 'b', segments: [{ text: 'b', hit: false }] },
      { text: 'a', segments: [{ text: 'a', hit: false }] },
    ]);
  });

  it('marks a run of letters rather than scattered ones', () => {
    expect(marked('tax', 'Utilities: Taxes')).toBe('Tax');
    expect(marked('gcr', 'Groceries')).toBe('G|c|r');
  });

  it('ranks the texts where the typed characters turn up earliest first', () => {
    const list = ['Utilities', 'Transport: Box', 'Utilities: Taxes', 'Auto: tax', 'Taxes', 'Rent'];
    expect(texts('tax', list)).toEqual(['Taxes', 'Auto: tax', 'Utilities: Taxes', 'Transport: Box']);
    expect(texts('din', ['Fast food', 'food:dining', 'Dining out'])).toEqual(['Dining out', 'food:dining']);
  });

  it('breaks a tie on position with the closer match, then the list order', () => {
    expect(texts('food', ['Foodstuffs', 'food:dining', 'Food'])).toEqual(['Food', 'food:dining', 'Foodstuffs']);
    expect(texts('a', ['Bar', 'Car'])).toEqual(['Bar', 'Car']);
  });
});
