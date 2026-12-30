import * as A from '@automerge/automerge';
import { applyJson } from './apply-json';
import { applyRichTextOps } from './rich-text-ops';

const MARK = '\ufffc';
const apply = (doc: any, target: any): any => A.change(A.clone(doc), (d: any) => applyJson(A, d, target));
const patches = (before: any, after: any) => A.diff(after, A.getHeads(before), A.getHeads(after));
/** What the source editor downloads: the document across the worker boundary, as JSON. */
const download = (doc: any): any => JSON.parse(JSON.stringify(structuredClone(A.toJS(doc))));

const grid = () => A.from<any>({
  '@type': 'X', name: 'Budget', n: 1, none: null,
  cells: { a: { value: 'hello world' }, b: { value: 'two' } },
  tags: ['x', 'y', 'z'],
  thumb: new A.ImmutableString('AAAA'),
});

describe('applyJson', () => {
  it('makes no change for the document\u2019s own download', () => {
    const doc = grid();
    expect(download(doc).thumb).toEqual({ val: 'AAAA' });
    expect(A.getHeads(apply(doc, download(doc)))).toEqual(A.getHeads(doc));
  });

  it('writes only the characters that differ', () => {
    const doc = grid();
    const json = download(doc);
    json.cells.a.value = 'hello brave world';
    expect(patches(doc, apply(doc, json))).toEqual([
      { action: 'splice', path: ['cells', 'a', 'value', 6], value: 'brave ' },
    ]);
  });

  it('keeps a concurrent edit to the same string', () => {
    const doc = grid();
    const json = download(doc);
    json.cells.a.value = 'hello brave world';
    const theirs = A.change(A.clone(doc), (d: any) => A.splice(d, ['cells', 'a', 'value'], 11, 0, '!'));
    expect(A.merge(apply(doc, json), theirs).cells.a.value).toBe('hello brave world!');
  });

  it('deletes what is missing, adds what is new, and changes types', () => {
    const target = { '@type': 'Y', n: 'text', none: { a: [1] }, cells: { b: { value: 'two' }, c: { value: 3 } }, tags: {} };
    expect(A.toJS(apply(grid(), target))).toEqual(target);
  });

  it.each([
    ['insert in the middle', ['x', 'new', 'y', 'z']],
    ['delete from the middle', ['x', 'z']],
    ['edit one', ['x', 'why', 'z']],
    ['replace and grow', ['q', 'r', 's', 't', 'u']],
    ['empty', []],
  ])('arrays: %s', (_name, tags) => {
    const doc = grid();
    const after = apply(doc, { ...download(doc), tags });
    expect(A.toJS(after).tags).toEqual(tags);
    // The array itself is never recreated.
    expect(patches(doc, after).some(p => p.action === 'put' && p.path.length === 1)).toBe(false);
  });

  it('edits a map inside an array in place', () => {
    const doc = A.from<any>({ list: [{ t: 'one', k: 1 }, { t: 'two', k: 2 }] });
    const after = apply(doc, { list: [{ t: 'one', k: 1 }, { t: 'two', k: 9 }] });
    expect(patches(doc, after)).toEqual([{ action: 'put', path: ['list', 1, 'k'], value: 9 }]);
  });

  it('keeps immutable strings immutable, edited, new, or given as plain text', () => {
    const doc = grid();
    const edited = apply(doc, { ...download(doc), thumb: { val: 'BBBB' }, more: { p: [{ val: 'CCCC' }] } });
    expect(A.isImmutableString(edited.thumb)).toBe(true);
    expect(edited.thumb.val).toBe('BBBB');
    expect(A.isImmutableString(edited.more.p[0])).toBe(true);
    const plain = apply(doc, { ...download(doc), thumb: 'DDDD' });
    expect(A.isImmutableString(plain.thumb)).toBe(true);
    expect(plain.thumb.val).toBe('DDDD');
  });

  it('ignores prototype keys', () => {
    const target = JSON.parse('{"a":{"__proto__":{"polluted":1},"b":2},"__proto__":{"polluted":1}}');
    expect(A.toJS(apply(grid(), target))).toEqual({ a: { b: 2 } });
    expect(({} as any).polluted).toBeUndefined();
  });

  describe('rich text', () => {
    const rich = () => A.change(A.from<any>({ content: '' }), (d: any) => applyRichTextOps(A, d, ['content'], [
      { op: 'splitBlock', index: 0, block: { type: 'heading', parents: [], attrs: { level: 1 } } },
      { op: 'splice', index: 1, del: 0, text: 'Title' },
      { op: 'splitBlock', index: 6, block: { type: 'paragraph', parents: [], attrs: {} } },
      { op: 'splice', index: 7, del: 0, text: 'some bold text' },
      { op: 'mark', start: 12, end: 16, name: 'strong', value: true, expand: 'after' },
    ]));
    const shape = (doc: any, path = ['content']) => A.spans(doc, path)
      .map((s: any) => (s.type === 'block' ? s.value.type : s.marks ? `*${s.value}*` : s.value));

    it('keeps blocks and marks when the wording changes', () => {
      const doc = rich();
      const after = apply(doc, { content: doc.content.replace('some', 'a few').replace('Title', 'New Title') });
      expect(shape(after)).toEqual(['heading', 'New Title', 'paragraph', 'a few ', '*bold*', ' text']);
    });

    it('turns a new marker into a paragraph, also after an emoji', () => {
      const doc = rich();
      const after = apply(doc, { content: `${doc.content} \u{1F600}${MARK}more${MARK}last` });
      expect(shape(after)).toEqual(
        ['heading', 'Title', 'paragraph', 'some ', '*bold*', ' text \u{1F600}', 'paragraph', 'more', 'paragraph', 'last']);
    });

    it('does so in a field the document did not have', () => {
      const after = apply(grid(), { notes: { body: `${MARK}one${MARK}two` } });
      expect(shape(after, ['notes', 'body'])).toEqual(['paragraph', 'one', 'paragraph', 'two']);
    });
  });
});
