/**
 * An invented question bank for the Practice tests (schema, logic, change
 * functions, views): small and regular, so a test can say what it expects by
 * arithmetic. Every question has five choices, B is right unless a spec says
 * otherwise, and the wrong choices alternate between the bank's two traps. A
 * set of one question gives it no `index`, as a bank file would not.
 */
import {
  createPracticeDoc,
  type PracticeAttempt, type PracticeChoice, type PracticeDocument, type PracticeMode, type PracticeQuestion, type PracticeSet,
} from '../../src/shared/schemas/practice';

export interface QuestionSpec {
  skills: string[];
  level?: 1 | 2 | 3;
  role?: 'example' | 'diagnostic';
  /** Index of the right choice; 1 when omitted. */
  answer?: number;
}

const LETTERS = ['A', 'B', 'C', 'D', 'E'];

/** Question `n` (from 1) of a set; `index` is given only when the set has several. */
export function question(n: number, spec: QuestionSpec, index?: number): PracticeQuestion {
  const answer = spec.answer ?? 1;
  const choices = LETTERS.map((l, i): PracticeChoice => (i === answer
    ? { text: `Choice ${l}`, rationale: `${l} is right.`, answer: true }
    : { text: `Choice ${l}`, rationale: `${l} is wrong.`, trap: i % 2 === 0 ? 'reversal' : 'beside-the-point' }));
  const q: PracticeQuestion = {
    stem: `Which choice is right (${n})?`,
    choices,
    skills: Object.fromEntries(spec.skills.map(s => [s, true as const])),
  };
  if (index !== undefined) q.index = index;
  if (spec.level) q.level = spec.level;
  if (spec.role) q.role = spec.role;
  return q;
}

export function questionSet(id: string, specs: QuestionSpec[], section = 'Logic'): PracticeSet {
  return {
    section,
    kind: specs.length > 1 ? 'passage' : 'argument',
    source: 'invented',
    stimulus: `Text of ${id}.\n\nIts *second* paragraph.`,
    questions: Object.fromEntries(specs.map((spec, i) => [String(i + 1), question(i + 1, spec, specs.length > 1 ? i : undefined)])),
  };
}

/** The standard sets: three skills of Logic with two or three questions each, one Reading text with three, one worked example. */
export const STANDARD_SETS: Record<string, QuestionSpec[]> = {
  f1: [{ skills: ['flaw'], level: 1, role: 'diagnostic' }],
  f2: [{ skills: ['flaw'], level: 2 }],
  f3: [{ skills: ['flaw'], level: 3 }],
  a1: [{ skills: ['assumption'], level: 2, role: 'diagnostic' }],
  a2: [{ skills: ['assumption'], level: 1 }],
  w1: [{ skills: ['weaken', 'cause'], level: 2, role: 'diagnostic' }],
  w2: [{ skills: ['weaken', 'cause'], level: 1 }],
  p1: [
    { skills: ['main'], level: 2, role: 'diagnostic' },
    { skills: ['main'], level: 1 },
    { skills: ['main'], level: 3 },
  ],
  ex: [{ skills: ['flaw'], level: 1, role: 'example', answer: 2 }],
};

/**
 * A Practice document holding the invented bank. `sets` replaces the standard
 * sets (the five skills and two traps stay), for a test that needs its own.
 */
export function practiceDoc(sets: Record<string, QuestionSpec[]> = STANDARD_SETS): PracticeDocument {
  const doc = createPracticeDoc('Logic practice');
  doc.bank = { version: 'v1', title: 'Invented bank', secondsPerQuestion: 80 };
  doc.skills = {
    flaw: { axis: 'task', section: 'Logic', name: 'Find the flaw', index: 0, share: 0.5, description: 'Say where the argument goes *wrong*.', looksLike: 'It asks for the error.', method: 'Find the gap first.' },
    assumption: { axis: 'task', section: 'Logic', name: 'Find the assumption', index: 1, share: 0.3, description: 'Name the missing step.' },
    weaken: { axis: 'task', section: 'Logic', name: 'Weaken', index: 2, share: 0.2, description: 'Pick the fact that hurts.' },
    cause: { axis: 'pattern', section: 'Logic', name: 'Cause or coincidence', index: 0, description: 'Two things together are not one causing the other.' },
    main: { axis: 'task', section: 'Reading', name: 'Main point', index: 0, share: 0.4, description: 'Say what the text is for.' },
  };
  doc.traps = {
    reversal: { name: 'Runs the rule backwards', description: 'Swaps the two halves of an if–then.' },
    'beside-the-point': { name: 'Beside the point', description: 'True, and no help.' },
  };
  for (const [id, specs] of Object.entries(sets)) {
    doc.sets[id] = questionSet(id, specs, specs.some(s => s.skills.includes('main')) ? 'Reading' : 'Logic');
  }
  if (doc.sets.ex) doc.skills.flaw.example = 'ex/1';
  return doc;
}

/** The time of the i-th minute of the test's morning, in milliseconds since 1970: later answers get later times. */
export const minute = (i: number): number => Date.UTC(2026, 11, 16, 9, i);

/**
 * A log: each entry is `[question, choice]` or `[question, choice, mode]`,
 * a minute apart in the order given, under ids a00, a01, …
 */
export function attempts(entries: [q: string, choice: number, mode?: PracticeMode][]): Record<string, PracticeAttempt> {
  const log: Record<string, PracticeAttempt> = {};
  entries.forEach(([q, choice, mode], i) => {
    log[`a${String(i).padStart(2, '0')}`] = { q, choice, at: minute(i), ms: 60000, mode: mode ?? 'practice' };
  });
  return log;
}
