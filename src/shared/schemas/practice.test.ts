import { validateDocument } from '.';
import {
  createPracticeDoc, practiceText, questionAt, questionKey, PRACTICE_ID_RE, type PracticeDocument,
} from './practice';
import { practiceDoc } from '../../../tests/support/practice-bank';

/** The invented bank: sets f1…f3, a1, a2, w1, w2 (one question each), p1 (three), ex (a worked example). */
const doc = (): PracticeDocument => practiceDoc();
const AT = Date.UTC(2026, 11, 16, 9, 30);

const errors = (d: unknown) => validateDocument(d).filter(e => e.kind !== 'warning');
const warnings = (d: unknown) => validateDocument(d).filter(e => e.kind === 'warning');
const paths = (d: unknown) => errors(d).map(e => e.path.join('.'));

describe('Practice schema', () => {
  it('accepts an empty document and a filled one', () => {
    expect(validateDocument(createPracticeDoc('Mine'))).toEqual([]);
    expect(validateDocument(doc())).toEqual([]);
  });

  it('accepts bank and log text in either form: a string, or an ImmutableString as it crosses a thread', () => {
    const d = doc();
    const q = d.sets.f1.questions['1'];
    d.sets.f1.stimulus = { val: 'A town fitted lamps.' };
    q.stem = { val: 'What follows?' };
    q.choices = q.choices.map(c => ({ ...c, text: { val: practiceText(c.text) }, rationale: { val: practiceText(c.rationale) } }));
    d.skills.flaw.description = { val: 'Say where it goes wrong.' };
    d.traps.reversal.description = { val: 'Backwards.' };
    d.attempts.a1 = { q: { val: 'f1/1' }, choice: 1, at: AT, mode: { val: 'review' } };
    d.attempts.a2 = { q: 'f1/1', choice: 1, at: AT, mode: 'review' };
    expect(validateDocument(d)).toEqual([]);
    expect(practiceText(q.stem)).toBe('What follows?');
    expect(practiceText('plain')).toBe('plain');
    expect(practiceText(undefined)).toBe('');
    expect(practiceText({ val: 7 })).toBe('');
  });

  it('rejects a mistyped field and a missing one', () => {
    const d: any = doc();
    d.sets.f1.questions['1'].choices[1].answer = 'yes';
    delete d.sets.f2.stimulus;
    d.skills.flaw.axis = 'topic';
    d.attempts.a1 = { q: 'f1/1', choice: 1, at: new Date(AT).toISOString(), mode: { val: 'exam' } };
    expect(paths(d)).toEqual(expect.arrayContaining([
      'sets.f1.questions.1.choices.1.answer', 'sets.f2.stimulus', 'skills.flaw.axis', 'attempts.a1.at', 'attempts.a1.mode',
    ]));
  });

  it('keeps ids free of the slash that joins a set to a question', () => {
    expect(PRACTICE_ID_RE.test('lr-flaw.2_b')).toBe(true);
    expect(PRACTICE_ID_RE.test('a/b')).toBe(false);
    expect(PRACTICE_ID_RE.test('')).toBe(false);
    const d: any = doc();
    d.sets['a/b'] = d.sets.f1;
    expect(errors(d)).not.toEqual([]);
  });

  it('finds a question by its key', () => {
    const d = doc();
    expect(questionKey('f1', '1')).toBe('f1/1');
    expect(questionAt(d, 'f1/1')).toBe(d.sets.f1.questions['1']);
    expect(questionAt(d, 'f1/2')).toBeNull();
    expect(questionAt(d, 'nowhere/1')).toBeNull();
    expect(questionAt(d, 'f1')).toBeNull();
  });
});

describe('Practice dependencies', () => {
  it('wants exactly one choice to be the answer, and at least two choices', () => {
    const d = doc();
    delete d.sets.f1.questions['1'].choices[1].answer;
    d.sets.f2.questions['1'].choices[3].answer = true;
    d.sets.f3.questions['1'].choices = [{ text: 'Only one', answer: true }];
    expect(paths(d)).toEqual(['sets.f1.questions.1.choices', 'sets.f2.questions.1.choices', 'sets.f3.questions.1.choices']);
    expect(errors(d).map(e => e.message)).toEqual([
      'no choice is the answer', '2 choices are the answer', 'a question needs at least two choices',
    ]);
  });

  it('wants a position for each question of a set of several, and none for a lone one', () => {
    const d = doc();
    expect(d.sets.f1.questions['1']).not.toHaveProperty('index');
    expect(d.sets.p1.questions['2'].index).toBe(1);
    delete d.sets.p1.questions['2'].index;
    expect(paths(d)).toEqual(['sets.p1.questions.2.index']);
  });

  it('wants every skill and trap a question names to exist', () => {
    const d = doc();
    d.sets.f1.questions['1'].skills = { flaw: true, guessing: true };
    d.sets.f1.questions['1'].choices[0].trap = 'shiny';
    d.sets.f2.questions['1'].skills = {};
    expect(paths(d)).toEqual([
      'sets.f1.questions.1.choices.0.trap', 'sets.f1.questions.1.skills.guessing', 'sets.f2.questions.1.skills',
    ]);
  });

  it('wants a skill’s worked example to exist', () => {
    const d = doc();
    d.skills.flaw.example = 'ex/9';
    expect(paths(d)).toEqual(['skills.flaw.example']);
  });

  it('only warns about a log entry whose question the bank no longer has', () => {
    const d = doc();
    d.attempts.a1 = { q: 'f1/1', choice: 1, at: AT, ms: 41000, mode: 'practice' };
    d.attempts.a2 = { q: 'dropped/1', choice: 0, at: AT, mode: 'diagnostic' };
    d.flagged['dropped/1'] = { at: AT, note: '' };
    d.flagged['f2/1'] = { at: AT, note: 'Two answers look right.' };
    expect(errors(d)).toEqual([]);
    expect(warnings(d).map(e => e.path.join('.'))).toEqual(['attempts.a2.q', 'flagged.dropped/1']);
  });

  it('rejects an attempt that picked a choice the question does not have, or at no usable time', () => {
    const d: any = doc();
    d.attempts.a1 = { q: 'f1/1', choice: 5, at: AT, mode: 'practice' };
    d.attempts.a2 = { q: 'f1/1', choice: 0, at: -1, mode: 'practice' };
    d.attempts.a3 = { q: 'f1/1', choice: 0, at: AT + 0.5, mode: 'practice' };
    d.attempts.a4 = { q: 'f1/1', choice: 0, at: AT, mode: 'exam' };
    expect(paths(d)).toEqual(expect.arrayContaining([
      'attempts.a1.choice', 'attempts.a2.at', 'attempts.a3.at', 'attempts.a4.mode',
    ]));
    expect(paths(d)).toHaveLength(4);
  });
});
