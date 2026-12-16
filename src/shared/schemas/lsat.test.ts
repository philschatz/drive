import { validateDocument } from '.';
import {
  createLsatDoc, lsatText, questionAt, questionKey, LSAT_ID_RE, type LsatDocument,
} from './lsat';
import { lsatDoc } from '../../../tests/support/lsat-bank';

/** The invented bank: sets f1…f3, a1, a2, w1, w2 (one question each), p1 (three), ex (a worked example). */
const doc = (): LsatDocument => lsatDoc();
const AT = '2026-12-16T09:30:00.000Z';

const errors = (d: unknown) => validateDocument(d).filter(e => e.kind !== 'warning');
const warnings = (d: unknown) => validateDocument(d).filter(e => e.kind === 'warning');
const paths = (d: unknown) => errors(d).map(e => e.path.join('.'));

describe('Lsat schema', () => {
  it('accepts an empty document and a filled one', () => {
    expect(validateDocument(createLsatDoc('Mine'))).toEqual([]);
    expect(validateDocument(doc())).toEqual([]);
  });

  it('accepts bank text in either form: a string, or an ImmutableString as it crosses a thread', () => {
    const d = doc();
    const q = d.sets.f1.questions['1'];
    d.sets.f1.stimulus = { val: 'A town fitted lamps.' };
    q.stem = { val: 'What follows?' };
    q.choices = q.choices.map(c => ({ val: lsatText(c) }));
    q.rationales = q.rationales!.map(r => ({ val: lsatText(r) }));
    d.skills.flaw.description = { val: 'Say where it goes wrong.' };
    d.traps.reversal.description = { val: 'Backwards.' };
    expect(validateDocument(d)).toEqual([]);
    expect(lsatText(q.stem)).toBe('What follows?');
    expect(lsatText('plain')).toBe('plain');
    expect(lsatText(undefined)).toBe('');
    expect(lsatText({ val: 7 })).toBe('');
  });

  it('rejects a mistyped field and a missing one', () => {
    const d: any = doc();
    d.sets.f1.questions['1'].answer = 'B';
    delete d.sets.f2.stimulus;
    d.skills.flaw.axis = 'topic';
    expect(paths(d)).toEqual(expect.arrayContaining([
      'sets.f1.questions.1.answer', 'sets.f2.stimulus', 'skills.flaw.axis',
    ]));
  });

  it('keeps ids free of the slash that joins a set to a question', () => {
    expect(LSAT_ID_RE.test('lr-flaw.2_b')).toBe(true);
    expect(LSAT_ID_RE.test('a/b')).toBe(false);
    expect(LSAT_ID_RE.test('')).toBe(false);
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

describe('Lsat dependencies', () => {
  it('wants the answer to be one of the choices, and at least two of those', () => {
    const d = doc();
    d.sets.f1.questions['1'].answer = 5;
    d.sets.f2.questions['1'].choices = ['Only one'];
    d.sets.f2.questions['1'].answer = 0;
    delete d.sets.f2.questions['1'].rationales;
    delete d.sets.f2.questions['1'].traps;
    expect(paths(d)).toEqual(['sets.f1.questions.1.answer', 'sets.f2.questions.1.choices']);
  });

  it('wants reasons and traps to line up with the choices', () => {
    const d = doc();
    d.sets.f1.questions['1'].rationales!.pop();
    d.sets.f1.questions['1'].traps!.push('');
    expect(paths(d)).toEqual(['sets.f1.questions.1.rationales', 'sets.f1.questions.1.traps']);
    expect(errors(d)[0].message).toBe('4 rationales for 5 choices');
  });

  it('wants every skill and trap a question names to exist', () => {
    const d = doc();
    d.sets.f1.questions['1'].skills = { flaw: true, guessing: true };
    d.sets.f1.questions['1'].traps![0] = 'shiny';
    d.sets.f2.questions['1'].skills = {};
    expect(paths(d)).toEqual([
      'sets.f1.questions.1.traps.0', 'sets.f1.questions.1.skills.guessing', 'sets.f2.questions.1.skills',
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

  it('rejects an attempt that picked a choice the question does not have, or at no real time', () => {
    const d: any = doc();
    d.attempts.a1 = { q: 'f1/1', choice: 5, at: AT, mode: 'practice' };
    d.attempts.a2 = { q: 'f1/1', choice: 0, at: '2026-13-45T00:00:00Z', mode: 'practice' };
    d.attempts.a3 = { q: 'f1/1', choice: 0, at: 'yesterday', mode: 'practice' };
    d.attempts.a4 = { q: 'f1/1', choice: 0, at: AT, mode: 'exam' };
    expect(paths(d)).toEqual(expect.arrayContaining([
      'attempts.a1.choice', 'attempts.a2.at', 'attempts.a3.at', 'attempts.a4.mode',
    ]));
    expect(paths(d)).toHaveLength(4);
  });
});
