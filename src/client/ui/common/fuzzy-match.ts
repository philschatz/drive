/**
 * Fuzzy filtering for pick-lists, on fuzzysort: a query matches a text when its
 * characters appear in it in order, with anything in between ("gcr" finds
 * "Groceries"). Case is ignored; words of the query may match in any order.
 *
 * fuzzysort finds the match and which characters it is (it prefers runs and
 * the starts of words, so "tax" in "Utilities: Taxes" is the "Tax", not the
 * "t" of "Utilities"). The order is ours: the earlier in a text the typed
 * characters all turn up, the higher it ranks — "Taxes" above "Auto: tax" —
 * then fuzzysort's own score, then the list's order.
 */
import { go } from 'fuzzysort';

export interface FuzzySegment { text: string; hit: boolean }
export interface FuzzyHit {
  text: string;
  /** The text cut into runs that are, or are not, matched characters. */
  segments: FuzzySegment[];
}

/** The texts the query matches, best first. An empty query keeps them all, in order. */
export function fuzzyFilter(query: string, texts: readonly string[]): FuzzyHit[] {
  if (query.trim() === '') return texts.map(text => ({ text, segments: [{ text, hit: false }] }));
  const items = texts.map((text, order) => ({ text, order }));
  const results = go(query, items, { key: 'text', limit: 0, threshold: 0 });
  return results
    .map(r => ({
      text: r.obj.text,
      order: r.obj.order,
      score: r.score,
      end: r.indexes.length ? Math.max(...r.indexes) : 0,
      segments: r.highlight((match: string) => ({ hit: match })),
    }))
    .sort((a, b) => a.end - b.end || b.score - a.score || a.order - b.order)
    .map(({ text, segments }) => ({
      text,
      segments: segments
        .map(s => (typeof s === 'string' ? { text: s, hit: false } : { text: s.hit, hit: true }))
        .filter(s => s.text !== ''),
    }));
}
