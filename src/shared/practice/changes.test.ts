/**
 * Every Practice change function, rebuilt from its source text the way the
 * worker rebuilds an updateDoc callback, and run inside a real Automerge
 * change. This catches what the jsdom mock of updateDoc cannot: a closure or
 * import the rebuilt function no longer sees, an `undefined` value, or a
 * reference to an object already in the document.
 */
import * as Automerge from '@automerge/automerge';
import * as changes from './changes';
import { readBank, readProgress, skillStats } from './logic';
import { createPracticeDoc, practiceText } from '../schemas/practice';
import { validateDocument } from '../schemas';
import { practiceDoc, minute, type QuestionSpec } from '../../../tests/support/practice-bank';

/** As the worker does: `new Function('return ' + fnSource)()`. */
const rebuilt = <F extends (...a: any[]) => any>(fn: F): F => new Function('return ' + fn.toString())();

function run<A extends unknown[]>(doc: Automerge.Doc<any>, fn: (d: any, ...a: A) => unknown, ...args: A) {
  const f = rebuilt(fn);
  return Automerge.change(doc, d => { f(d, ...args); });
}

/** What the engine substitutes for worker-api's `immutableString`. */
const wrap = (s: string) => new Automerge.ImmutableString(s);
const fresh = () => Automerge.from<any>(createPracticeDoc('Mine'));
const plain = (doc: Automerge.Doc<any>) => Automerge.toJS(doc);
const errors = (doc: Automerge.Doc<any>) => validateDocument(plain(doc)).filter(e => e.kind !== 'warning');
/** The document as a reader on another thread gets it: ImmutableStrings arrive as `{ val }`. */
const posted = (doc: Automerge.Doc<any>) => structuredClone(plain(doc));

describe('Practice changes, rebuilt as the worker rebuilds them', () => {
  it('every export is self-contained', () => {
    const names = Object.entries(changes).filter(([, fn]) => typeof fn === 'function').map(([name]) => name);
    expect(names.sort()).toEqual(['clearFlag', 'flagQuestion', 'importBank', 'recordAttempt', 'resetProgress']);
    for (const name of names) expect(typeof rebuilt((changes as any)[name])).toBe('function');
  });

  it('importBank stores every text as an ImmutableString and the rest as it was', () => {
    const file = practiceDoc();
    const doc = run(fresh(), changes.importBank, wrap, file, minute(0));
    expect(errors(doc)).toEqual([]);

    const q = doc.sets.f1.questions['1'];
    for (const v of [doc.sets.f1.stimulus, q.stem, q.choices[0].text, q.choices[4].rationale, doc.skills.flaw.description, doc.skills.flaw.method, doc.traps.reversal.description]) {
      expect(Automerge.isImmutableString(v)).toBe(true);
    }
    expect(doc.name).toBe('Mine');
    expect(plain(doc).bank).toEqual({ version: 'v1', title: 'Invented bank', secondsPerQuestion: 80, imported: minute(0) });
    const marks = (choices: any[]) => choices.map(c => [c.trap ?? null, c.answer ?? null]);
    expect(marks(plain(doc).sets.f1.questions['1'].choices)).toEqual(marks(file.sets.f1.questions['1'].choices));
    expect(marks(plain(doc).sets.f1.questions['1'].choices)[1]).toEqual([null, true]);
    expect(plain(doc).sets.w1.questions['1']).toMatchObject({ skills: { weaken: true, cause: true }, level: 2, role: 'diagnostic' });
    expect(plain(doc).sets.w1.questions['1']).not.toHaveProperty('index');
    expect(Object.values(plain(doc).sets.p1.questions).map((x: any) => x.index)).toEqual([0, 1, 2]);
    expect(plain(doc).skills.cause.index).toBe(0);
    expect(plain(doc).skills.cause).not.toHaveProperty('share');
    expect(plain(doc).skills.flaw.example).toBe('ex/1');

    // Read back through the reader every view uses, the bank is the file.
    const bank = readBank(posted(doc));
    expect(bank).toEqual(readBank(file));
    expect(bank.sets.f1.stimulus).toBe(practiceText(file.sets.f1.stimulus));
  });

  it('importBank accepts a file whose text is already wrapped, and one with the optional parts missing', () => {
    const file: any = posted(run(fresh(), changes.importBank, wrap, practiceDoc(), minute(0)));
    for (const c of file.sets.f1.questions['1'].choices) { delete c.rationale; delete c.trap; }
    delete file.sets.f1.kind;
    delete file.bank.secondsPerQuestion;
    const doc = run(fresh(), changes.importBank, wrap, file, minute(1));
    expect(errors(doc)).toEqual([]);
    expect(Automerge.isImmutableString(doc.sets.f2.questions['1'].stem)).toBe(true);
    expect(plain(doc).sets.f1.questions['1'].choices.map((c: any) => Object.keys(c).sort())).toEqual([['text'], ['answer', 'text'], ['text'], ['text'], ['text']]);
    expect(plain(doc).bank).toEqual({ version: 'v1', title: 'Invented bank', imported: minute(1) });
  });

  it('importBank replaces the bank and keeps the log, which the new answer key re-scores', () => {
    let doc = run(fresh(), changes.importBank, wrap, practiceDoc(), minute(0));
    doc = run(doc, changes.recordAttempt, wrap, 'a1', 'f1/1', 0, minute(1), 'practice', 41234.6);
    doc = run(doc, changes.recordAttempt, wrap, 'a2', 'w1/1', 1, minute(2), 'practice', null);
    doc = run(doc, changes.flagQuestion, 'a1/1', minute(3), 'Two right answers.');
    const scored = (d: Automerge.Doc<any>) => {
      const view = posted(d);
      return skillStats(readProgress(readBank(view), view.attempts, view.flagged));
    };
    expect(scored(doc).flaw).toMatchObject({ answers: 1, correct: 0 });

    const sets: Record<string, QuestionSpec[]> = { f1: [{ skills: ['flaw'], answer: 0 }], n1: [{ skills: ['assumption'] }] };
    const next = practiceDoc(sets);
    next.bank.version = 'v2';
    doc = run(doc, changes.importBank, wrap, next, minute(4));
    expect(Object.keys(plain(doc).sets)).toEqual(['f1', 'n1']);
    expect(plain(doc).bank).toMatchObject({ version: 'v2', imported: minute(4) });
    expect(Object.keys(plain(doc).attempts)).toEqual(['a1', 'a2']);
    expect(plain(doc).flagged).toEqual({ 'a1/1': { at: minute(3), note: 'Two right answers.' } });
    expect(scored(doc).flaw).toMatchObject({ answers: 1, correct: 1 }); // choice A is now the key
    expect(errors(doc)).toEqual([]); // the answer to the dropped w1/1 is a warning, not an error
  });

  it('importBank refuses a document of another type', () => {
    const other = Automerge.from<any>({ '@type': 'TaskList', name: 'Chores', tasks: {} });
    expect(plain(run(other, changes.importBank, wrap, practiceDoc(), minute(0)))).toEqual({ '@type': 'TaskList', name: 'Chores', tasks: {} });
  });

  it('recordAttempt stores the choice, its key and mode as ImmutableStrings, rounds the time, and never overwrites', () => {
    let doc = run(fresh(), changes.importBank, wrap, practiceDoc(), minute(0));
    doc = run(doc, changes.recordAttempt, wrap, 'a1', 'f1/1', 3, minute(1), 'diagnostic', 41234.6);
    doc = run(doc, changes.recordAttempt, wrap, 'a2', 'f2/1', 1, minute(2), 'review', null);
    doc = run(doc, changes.recordAttempt, wrap, 'a1', 'f3/1', 0, minute(3), 'practice', 5);
    expect(posted(doc).attempts).toEqual({
      a1: { q: { val: 'f1/1' }, choice: 3, at: minute(1), mode: { val: 'diagnostic' }, ms: 41235 },
      a2: { q: { val: 'f2/1' }, choice: 1, at: minute(2), mode: { val: 'review' } },
    });
    expect(Automerge.isImmutableString(doc.attempts.a1.q)).toBe(true);
    expect(Automerge.isImmutableString(doc.attempts.a1.mode)).toBe(true);
    expect(errors(doc)).toEqual([]);
  });

  it('recordAttempt and flagQuestion mend a document that lost its log', () => {
    let doc = Automerge.from<any>({ '@type': 'Practice', name: 'Bare' });
    doc = run(doc, changes.recordAttempt, wrap, 'a1', 'f1/1', 0, minute(1), 'practice', null);
    doc = run(doc, changes.flagQuestion, 'f1/1', minute(2), '');
    expect(posted(doc)).toMatchObject({ attempts: { a1: { q: { val: 'f1/1' } } }, flagged: { 'f1/1': { note: '' } } });
  });

  it('flagQuestion, clearFlag, resetProgress', () => {
    let doc = run(fresh(), changes.importBank, wrap, practiceDoc(), minute(0));
    doc = run(doc, changes.recordAttempt, wrap, 'a1', 'f1/1', 0, minute(1), 'practice', null);
    doc = run(doc, changes.flagQuestion, 'f1/1', minute(2), 'Unclear.');
    doc = run(doc, changes.flagQuestion, 'f1/1', minute(3), 'B and D both work.');
    doc = run(doc, changes.flagQuestion, 'f2/1', minute(4), '');
    expect(plain(doc).flagged).toEqual({ 'f1/1': { at: minute(3), note: 'B and D both work.' }, 'f2/1': { at: minute(4), note: '' } });
    doc = run(doc, changes.clearFlag, 'f1/1');
    doc = run(doc, changes.clearFlag, 'never-flagged/1');
    expect(Object.keys(plain(doc).flagged)).toEqual(['f2/1']);
    expect(errors(doc)).toEqual([]);

    doc = run(doc, changes.resetProgress);
    expect(plain(doc)).toMatchObject({ attempts: {}, flagged: {} });
    expect(Object.keys(plain(doc).sets)).toHaveLength(9);
    expect(errors(doc)).toEqual([]);
  });
});

describe('a bank the size of the real one', () => {
  /** Filler of a given length, different for each `seed`, standing in for a question's text. */
  function filler(length: number, seed: number): string {
    const words = ['council', 'survey', 'therefore', 'because', 'the', 'most', 'rainfall', 'argument', 'of', 'unless', 'harvest', 'records'];
    let out = '';
    for (let i = seed; out.length < length; i++) out += words[(i * 7 + seed) % words.length] + ' ';
    return out.slice(0, length);
  }

  /**
   * 400 questions in 300 sets, with text as long as the real test's: 280
   * arguments of 400 characters with one question each, and 20 passages of
   * 2,800 with six. A stem is 90 characters, a choice 120, a reason 150.
   */
  function bigBank() {
    const sets: Record<string, QuestionSpec[]> = {};
    const skills = ['flaw', 'assumption', 'weaken'];
    for (let i = 0; i < 280; i++) sets[`s${i}`] = [{ skills: [skills[i % 3], 'cause'], level: ((i % 3) + 1) as 1 | 2 | 3 }];
    for (let i = 0; i < 20; i++) sets[`p${i}`] = Array.from({ length: 6 }, () => ({ skills: ['main'] }));
    const file = practiceDoc(sets);
    let seed = 0;
    for (const [id, set] of Object.entries(file.sets)) {
      set.stimulus = filler(id.startsWith('p') ? 2800 : 400, seed++);
      for (const q of Object.values(set.questions)) {
        q.stem = filler(90, seed++);
        q.choices = q.choices.map(c => ({ ...c, text: filler(120, seed++), rationale: filler(150, seed++) }));
      }
    }
    return file;
  }

  it('imports in one change, loads and validates quickly, and logging an answer stays small', () => {
    const file = bigBank();
    let doc = run(fresh(), changes.importBank, wrap, file, minute(0));
    expect(Automerge.getAllChanges(doc)).toHaveLength(2); // the empty document, then the import
    expect(readBank(posted(doc)).keys).toHaveLength(400);

    const saved = Automerge.save(doc);
    let started = performance.now();
    const loaded = Automerge.load<any>(saved);
    const loadMs = performance.now() - started;
    started = performance.now();
    expect(validateDocument(plain(loaded))).toEqual([]);
    const validateMs = performance.now() - started;
    // Measured: 58 ms to load, 10 ms to validate. The bounds are loose enough
    // for a busy machine and tight enough to fail if the bank's text became
    // collaborative strings again (330 ms to load).
    expect(loadMs).toBeLessThan(200);
    expect(validateMs).toBeLessThan(200);

    const before = Automerge.save(doc).length;
    doc = run(doc, changes.recordAttempt, wrap, 'a1', 's0/1', 1, minute(1), 'practice', 60000);
    // Measured: 88 bytes for this first answer, about 20 for each after it.
    // With the time as an ISO string and the key and mode as plain strings it
    // was 147, and about 40 after.
    expect(Automerge.save(doc).length - before).toBeLessThan(120);
  });
});
