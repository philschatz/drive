import {
  readBank, readProgress, bankStamp, skillGroups, askable,
  skillStats, trapStats, totals, SCORING,
  diagnosticPlan, diagnosticState, nextQuestion, reviewQueue, seeded, attemptId,
  type Progress,
} from './logic';
import type { PracticeAttempt, PracticeDocument, PracticeMode } from '../schemas/practice';
import { practiceDoc, attempts, minute, type QuestionSpec } from '../../../tests/support/practice-bank';

type Entry = [q: string, choice: number, mode?: PracticeMode];
const RIGHT = 1; // the fixture's right choice
const WRONG = 0; // a wrong one, carrying the 'reversal' trap

/** Progress over the invented bank after the given answers. */
function progress(entries: Entry[] = [], opts: { sets?: Record<string, QuestionSpec[]>; flagged?: string[]; doc?: PracticeDocument } = {}): Progress {
  const doc = opts.doc ?? practiceDoc(opts.sets);
  const flagged = Object.fromEntries((opts.flagged ?? []).map(key => [key, { at: minute(0), note: '' }]));
  return readProgress(readBank(doc), attempts(entries), flagged);
}

describe('readBank', () => {
  it('lists skills by section, tasks before patterns, and questions by set', () => {
    const bank = readBank(practiceDoc());
    expect(bank.skills.map(k => k.id)).toEqual(['flaw', 'assumption', 'weaken', 'cause', 'main']);
    expect(skillGroups(bank).map(g => [g.section, g.tasks.length, g.patterns.length])).toEqual([['Logic', 3, 1], ['Reading', 1, 0]]);
    expect(bank.keys).toEqual(['a1/1', 'a2/1', 'ex/1', 'f1/1', 'f2/1', 'f3/1', 'p1/1', 'p1/2', 'p1/3', 'w1/1', 'w2/1']);
    expect(bank.sets.p1.questions).toEqual(['p1/1', 'p1/2', 'p1/3']);
    expect(bank.question['w1/1']).toMatchObject({ set: 'w1', index: 0, answer: 1, skills: ['cause', 'weaken'], level: 2, role: 'diagnostic' });
    expect(bank.skill.flaw.example).toBe('ex/1');
    expect(bank.skill.cause.share).toBeNull();
    expect(bank).toMatchObject({ version: 'v1', title: 'Invented bank', secondsPerQuestion: 80 });
  });

  it('reads text in either form into plain strings', () => {
    const doc = practiceDoc();
    doc.sets.f1.stimulus = { val: 'Wrapped.' };
    doc.sets.f1.questions['1'].choices[0].text = { val: 'Wrapped choice' };
    doc.skills.flaw.method = { val: 'Wrapped method' };
    const bank = readBank(doc);
    expect(bank.sets.f1.stimulus).toBe('Wrapped.');
    expect(bank.question['f1/1'].choices.slice(0, 2).map(c => c.text)).toEqual(['Wrapped choice', 'Choice B']);
    expect(bank.skill.flaw.method).toBe('Wrapped method');
    expect(bank.skill.weaken.method).toBe('');
  });

  it('leaves out what it cannot ask, and pads what a question lacks', () => {
    const doc: any = practiceDoc();
    doc.sets.f1.questions['1'].choices[3].answer = true;
    doc.sets.f2.questions['1'].choices = [{ text: 'Only one', answer: true }];
    for (const c of doc.sets.f3.questions['1'].choices) { delete c.rationale; delete c.trap; }
    delete doc.sets.f3.questions['1'].level;
    doc.sets.a1 = 'nonsense';
    doc.skills.flaw.example = 'gone/1';
    const bank = readBank(doc);
    expect(bank.keys).toEqual(['a2/1', 'ex/1', 'f3/1', 'p1/1', 'p1/2', 'p1/3', 'w1/1', 'w2/1']);
    expect(bank.sets.f1).toBeUndefined();
    expect(bank.question['f3/1'].choices.map(c => [c.rationale, c.trap])).toEqual([['', ''], ['', ''], ['', ''], ['', ''], ['', '']]);
    expect(bank.question['f3/1'].answer).toBe(1);
    expect(bank.question['f3/1'].level).toBe(2);
    expect(bank.skill.flaw.example).toBeNull();
  });

  it('reads nothing at all as an empty bank', () => {
    expect(readBank(null).keys).toEqual([]);
    expect(readBank({}).skills).toEqual([]);
  });

  it('stamps a loaded bank by version and import time', () => {
    expect(bankStamp({ version: 'v1', title: '' })).toBe('v1@');
    expect(bankStamp({ version: 'v1', title: '', imported: minute(3) })).toBe(`v1@${minute(3)}`);
    expect(bankStamp(undefined)).toBe('@');
  });
});

describe('readProgress', () => {
  it('orders the log by time, reads its key and mode in either form, and marks a question answered before', () => {
    const bank = readBank(practiceDoc());
    const log: Record<string, PracticeAttempt> = {
      z: { q: 'f1/1', choice: WRONG, at: minute(1), mode: 'practice' },
      a: { q: { val: 'f1/1' }, choice: RIGHT, at: minute(5), mode: { val: 'review' }, ms: 30500 },
      m: { q: 'f2/1', choice: RIGHT, at: minute(3), mode: 'practice' },
    };
    const p = readProgress(bank, log, {});
    expect(p.log.map(a => [a.id, a.correct, a.repeat, a.ms])).toEqual([['z', false, false, null], ['m', true, false, null], ['a', true, true, 30500]]);
    expect(p.byQuestion['f1/1'].map(a => a.id)).toEqual(['z', 'a']);
    expect(p.log[2]).toMatchObject({ q: 'f1/1', mode: 'review' });
  });

  it('leaves out what the bank cannot score: unknown, flagged, a worked example, a choice that is not there', () => {
    const p = progress([['gone/1', 0], ['f1/1', RIGHT], ['f2/1', RIGHT], ['ex/1', 2], ['f3/1', 7]], { flagged: ['f2/1'] });
    expect(p.log.map(a => a.q)).toEqual(['f1/1']);
    expect(askable(p, 'f1/1')).toBe(true);
    expect(askable(p, 'f2/1')).toBe(false);
    expect(askable(p, 'ex/1')).toBe(false);
    expect(askable(p, 'gone/1')).toBe(false);
  });

  it('reads no log as no answers', () => {
    expect(readProgress(readBank(practiceDoc()), undefined, null).log).toEqual([]);
  });
});

describe('skillStats', () => {
  it('starts every skill at the prior, new, with its questions counted', () => {
    const stats = skillStats(progress());
    expect(stats.flaw).toEqual({ answers: 0, correct: 0, score: 0.5, mastery: 'new', available: 3, unseen: 3 });
    expect(stats.main).toMatchObject({ available: 3, unseen: 3 });
    expect(stats.cause).toMatchObject({ available: 2, unseen: 2 });
  });

  it('pulls a short record toward the prior', () => {
    const one = skillStats(progress([['f1/1', RIGHT]])).flaw;
    expect(one.score).toBeCloseTo((1 + 1) / (2 + 1), 10);
    expect(one).toMatchObject({ answers: 1, correct: 1, mastery: 'practising', unseen: 2 });
    const two = skillStats(progress([['f1/1', WRONG], ['f2/1', WRONG]])).flaw;
    expect(two.score).toBeCloseTo(1 / (2 + 1 + SCORING.decay), 10);
    expect(two.mastery).toBe('learning');
  });

  it('counts the newest answer most', () => {
    const improving = skillStats(progress([['f1/1', WRONG], ['f2/1', RIGHT]])).flaw.score;
    const slipping = skillStats(progress([['f1/1', RIGHT], ['f2/1', WRONG]])).flaw.score;
    expect(improving).toBeCloseTo((1 + 1) / (2 + 1.85), 10);
    expect(slipping).toBeCloseTo((1 + 0.85) / (2 + 1.85), 10);
    expect(improving).toBeGreaterThan(slipping);
  });

  it('counts a question answered before for half', () => {
    const s = skillStats(progress([['f1/1', WRONG], ['f1/1', RIGHT, 'review']])).flaw;
    expect(s.score).toBeCloseTo((1 + 0.5) / (2 + 0.5 + 0.85), 10);
    expect(s).toMatchObject({ answers: 2, correct: 1, unseen: 2 });
  });

  it('calls a skill strong only after enough answers', () => {
    const sets = Object.fromEntries(['q1', 'q2', 'q3', 'q4', 'q5', 'q6'].map(id => [id, [{ skills: ['flaw'] }]]));
    const right = (n: number): Entry[] => ['q1', 'q2', 'q3', 'q4', 'q5', 'q6'].slice(0, n).map(id => [`${id}/1`, RIGHT]);
    const four = skillStats(progress(right(4), { sets })).flaw;
    expect(four.score).toBeGreaterThanOrEqual(SCORING.strong);
    expect(four.mastery).toBe('practising');
    const five = skillStats(progress(right(5), { sets })).flaw;
    const weight = [0, 1, 2, 3, 4].reduce((sum, i) => sum + SCORING.decay ** i, 0);
    expect(five.score).toBeCloseTo((1 + weight) / (2 + weight), 10);
    expect(five.mastery).toBe('strong');
  });

  it('scores a question under every skill it tests, and not under the others', () => {
    const stats = skillStats(progress([['w1/1', RIGHT]]));
    expect(stats.weaken.answers).toBe(1);
    expect(stats.cause.answers).toBe(1);
    expect(stats.flaw.answers).toBe(0);
  });

  it('forgets a flagged question', () => {
    const stats = skillStats(progress([['f1/1', WRONG], ['f2/1', RIGHT]], { flagged: ['f1/1'] }));
    expect(stats.flaw).toMatchObject({ answers: 1, correct: 1, available: 2, unseen: 1 });
  });

  it('re-scores the past when the bank changes its answer key', () => {
    const doc = practiceDoc();
    delete doc.sets.f1.questions['1'].choices[RIGHT].answer;
    doc.sets.f1.questions['1'].choices[WRONG].answer = true;
    expect(skillStats(progress([['f1/1', WRONG]], { doc })).flaw.correct).toBe(1);
  });
});

describe('trapStats and totals', () => {
  it('counts a trap met and a trap taken, the worst first', () => {
    // Choice A carries 'reversal', choice D 'beside-the-point'.
    const stats = trapStats(progress([['f1/1', 0], ['f2/1', 0], ['f3/1', 3], ['a1/1', RIGHT]]));
    expect(stats.map(s => [s.trap.id, s.met, s.fell])).toEqual([['reversal', 4, 2], ['beside-the-point', 4, 1]]);
    expect(stats[0].trap.name).toBe('Runs the rule backwards');
    expect(trapStats(progress())).toEqual([]);
  });

  it('adds up the log', () => {
    expect(totals(progress([['f1/1', WRONG], ['f1/1', RIGHT], ['a1/1', RIGHT]]))).toEqual({ answers: 3, correct: 2, questions: 2, available: 10 });
  });
});

describe('diagnostic', () => {
  it('asks the questions the bank marks', () => {
    expect(diagnosticPlan(progress())).toEqual(['a1/1', 'f1/1', 'p1/1', 'w1/1']);
    expect(diagnosticPlan(progress([], { flagged: ['p1/1'] }))).toEqual(['a1/1', 'f1/1', 'w1/1']);
  });

  it('asks one mid-level question per task when the bank marks none', () => {
    const sets = {
      f1: [{ skills: ['flaw'], level: 1 as const }], f2: [{ skills: ['flaw'], level: 2 as const }],
      a1: [{ skills: ['assumption'], level: 3 as const }],
      w1: [{ skills: ['weaken', 'cause'], level: 2 as const }],
    };
    expect(diagnosticPlan(progress([], { sets }))).toEqual(['f2/1', 'a1/1', 'w1/1']);
  });

  it('knows where the learner is from the log alone', () => {
    let s = diagnosticState(progress());
    expect(s).toMatchObject({ next: 'a1/1', done: false, answered: {} });
    // A practice answer to a diagnostic question is not a diagnostic answer.
    s = diagnosticState(progress([['a1/1', RIGHT, 'diagnostic'], ['f1/1', RIGHT, 'practice']]));
    expect(Object.keys(s.answered)).toEqual(['a1/1']);
    expect(s.next).toBe('f1/1');
    s = diagnosticState(progress([['a1/1', RIGHT, 'diagnostic'], ['f1/1', WRONG, 'diagnostic'], ['p1/1', RIGHT, 'diagnostic'], ['w1/1', RIGHT, 'diagnostic']]));
    expect(s).toMatchObject({ next: null, done: true });
    expect(s.answered['f1/1'].correct).toBe(false);
  });

  it('is never done for a bank with nothing to ask', () => {
    expect(diagnosticState(readProgress(readBank(null), {}, {}))).toEqual({ plan: [], answered: {}, next: null, done: false });
  });
});

describe('nextQuestion', () => {
  const pick = (p: Progress, seed = 1, skill?: string, skip?: string[]) => nextQuestion(p, { seed, skill, skip });

  it('has nothing to ask of an empty bank, or a skill with no questions', () => {
    expect(pick(readProgress(readBank(null), {}, {}))).toBeNull();
    expect(pick(progress(), 1, 'no-such-skill')).toBeNull();
  });

  it('asks a new question at the level the score calls for', () => {
    expect(pick(progress(), 1, 'flaw')).toEqual({ key: 'f2/1', skill: 'flaw', why: 'new' }); // 0.5: mid
    expect(pick(progress([['f2/1', WRONG]]), 1, 'flaw')).toEqual({ key: 'f1/1', skill: 'flaw', why: 'new' }); // 0.33: plain
    const sets = { f1: [{ skills: ['flaw'], level: 1 as const }], f3: [{ skills: ['flaw'], level: 3 as const }], g1: [{ skills: ['flaw'] }], g2: [{ skills: ['flaw'] }], g3: [{ skills: ['flaw'] }] };
    const strong = progress([['g1/1', RIGHT], ['g2/1', RIGHT], ['g3/1', RIGHT]], { sets });
    expect(skillStats(strong).flaw.score).toBeGreaterThanOrEqual(SCORING.hardFrom);
    expect(pick(strong, 1, 'flaw')).toEqual({ key: 'f3/1', skill: 'flaw', why: 'new' });
  });

  it('draws among equally good questions by seed, and the same seed draws the same one', () => {
    const p = progress([['f2/1', RIGHT]]); // 0.67 calls for level 2; f1 and f3 are one level off each
    const picks = new Set<string>();
    for (let seed = 0; seed < 40; seed++) {
      const key = pick(p, seed, 'flaw')!.key;
      expect(pick(p, seed, 'flaw')!.key).toBe(key);
      picks.add(key);
    }
    expect([...picks].sort()).toEqual(['f1/1', 'f3/1']);
  });

  it('goes back to the oldest miss once nothing is new, then to the oldest answer', () => {
    const missed = progress([['f1/1', RIGHT], ['f3/1', WRONG], ['f2/1', WRONG]]);
    expect(pick(missed, 1, 'flaw')).toEqual({ key: 'f3/1', skill: 'flaw', why: 'retry' });
    const clean = progress([['f2/1', RIGHT], ['f1/1', RIGHT], ['f3/1', RIGHT], ['f2/1', RIGHT]]);
    expect(pick(clean, 1, 'flaw')).toEqual({ key: 'f1/1', skill: 'flaw', why: 'again' });
  });

  it('never asks a skipped, flagged or example question', () => {
    expect(pick(progress(), 1, 'flaw', ['f2/1'])!.key).not.toBe('f2/1');
    expect(pick(progress([], { flagged: ['f2/1'] }), 1, 'flaw')!.key).not.toBe('f2/1');
    const p = progress([], { flagged: ['f1/1', 'f2/1', 'f3/1'] });
    expect(pick(p, 1, 'flaw')).toBeNull(); // only the worked example is left
    for (let seed = 0; seed < 60; seed++) expect(pick(p, seed)!.skill).not.toBe('flaw');
  });

  it('finishes a text with several questions before moving on', () => {
    const p = progress([['p1/2', RIGHT]]);
    for (let seed = 0; seed < 10; seed++) expect(pick(p, seed)).toEqual({ key: 'p1/1', skill: 'main', why: 'continue' });
    const done = progress([['p1/1', RIGHT], ['p1/2', RIGHT], ['p1/3', RIGHT]]);
    expect(pick(done)!.why).not.toBe('continue');
    // Not while one skill is being practised, and not on the back of a diagnostic answer.
    expect(pick(p, 1, 'flaw')!.key).toBe('f2/1');
    expect(pick(progress([['p1/1', RIGHT, 'diagnostic']]), 3)!.why).toBe('new');
  });

  it('draws weak and common skills most often', () => {
    const tally = (p: Progress) => {
      const counts: Record<string, number> = { flaw: 0, assumption: 0, weaken: 0, cause: 0, main: 0 };
      for (let seed = 0; seed < 600; seed++) counts[pick(p, seed)!.skill]++;
      return counts;
    };
    const fresh = tally(progress());
    expect(Object.values(fresh).every(n => n > 0)).toBe(true);
    expect(fresh.flaw).toBeGreaterThan(fresh.assumption); // shares 0.5 and 0.3
    expect(fresh.assumption).toBeGreaterThan(fresh.weaken); // 0.3 and 0.2
    // Doing well at flaw questions makes them rarer. (Diagnostic answers, so no text is "being read".)
    const good = tally(progress([['f1/1', RIGHT, 'diagnostic'], ['f2/1', RIGHT, 'diagnostic'], ['f3/1', RIGHT, 'diagnostic']]));
    expect(good.flaw).toBeLessThan(fresh.flaw * 0.6);
  });
});

describe('reviewQueue', () => {
  it('lists the questions last answered wrong, the oldest miss first', () => {
    const p = progress([['f2/1', WRONG], ['a1/1', WRONG], ['f1/1', RIGHT], ['f2/1', WRONG], ['w1/1', WRONG], ['w1/1', RIGHT, 'review']]);
    expect(reviewQueue(p).map(r => [r.key, r.last.id])).toEqual([['a1/1', 'a01'], ['f2/1', 'a03']]);
    expect(reviewQueue(progress([['a1/1', WRONG]], { flagged: ['a1/1'] }))).toEqual([]);
  });
});

describe('small things', () => {
  it('seeded numbers are in [0, 1) and repeat for a seed', () => {
    const a = seeded(7);
    const b = seeded(7);
    for (let i = 0; i < 50; i++) {
      const x = a();
      expect(x).toBe(b());
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
    expect(seeded(8)()).not.toBe(seeded(7)());
  });

  it('attempt ids sort by time', () => {
    expect(attemptId(Date.UTC(2026, 11, 16, 9, 30, 0, 123), 'k3f!x')).toBe('20261216T093000123Z-k3fx');
    expect(attemptId(minute(9), '')).toBe('20261216T090900000Z-0');
    expect(attemptId(minute(9), 'zz') < attemptId(minute(10), 'aa')).toBe(true);
  });
});
