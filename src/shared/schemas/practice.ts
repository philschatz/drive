import {
  type ValidationError, type DocSchemaPlugin,
  str, num, bool, obj, record, union, arr,
} from './core';

/**
 * Practice — a bank of multiple-choice questions tagged by skill, the log of
 * one learner's answers, and nothing else: scores and what to ask next are
 * derived from the log (src/shared/practice/logic.ts), never stored.
 *
 * Two halves with different lives:
 *
 * - The BANK (`bank`, `skills`, `traps`, `sets`) is written by an import, in
 *   one change, and replaced whole by the next import. Its text is stored as
 *   Automerge ImmutableStrings: a bank is a few thousand strings nobody edits
 *   character by character, and as plain (collaborative) strings a
 *   400-question bank took 330 ms to load against 58 ms
 *   (src/shared/practice/changes.test.ts builds that bank).
 * - The LOG (`attempts`, `flagged`) grows by one small change per answer, and
 *   stores no collaborative string either: an attempt's question key and mode
 *   are ImmutableStrings and every time is a number, milliseconds since 1970,
 *   UTC. Measured over 2,000 answers, that is 17.5 bytes an answer saved
 *   against 38.8 with plain strings, and under half the load time. A number
 *   rather than an Automerge timestamp (a Date), which costs the same: a
 *   number comes through JSON unchanged.
 *
 * An ImmutableString reaches a reader as a string or, cloned across a thread,
 * as `{ val }`: read every one through `practiceText`.
 *
 * A question's `choices` is an array although the rest is maps: it is written
 * once, never edited in place, and an attempt names the choice made by its
 * position. Each choice carries its own reason, its trap and whether it is the
 * answer, so none of them can fall out of step with it. An attempt stores the
 * choice made, not whether it was right, so an import that corrects an answer
 * key re-scores the past.
 *
 * A document has no per-user state, so it is one learner's: share a bank by
 * importing it into each learner's own document.
 */

export const PRACTICE_TYPE = 'Practice';

/** A bank text: plain, or an ImmutableString as it arrives across a thread. */
export type PracticeText = string | { val: string };

export interface PracticeSkill {
  /** 'task': what a question asks for. 'pattern': the kind of reasoning under it. */
  axis: 'task' | 'pattern';
  /** The part of the test it belongs to, as shown: "Logical Reasoning". */
  section: string;
  name: string;
  /** Position within its section and axis, from 0. */
  index: number;
  /** How much of the real test asks for it, 0..1: weights what is practised first. */
  share?: number;
  description: PracticeText;
  /** How to recognise a question of this skill. */
  looksLike?: PracticeText;
  /** How to approach one. */
  method?: PracticeText;
  /** Key (`<set>/<question>`) of a worked example, shown on the skill's page and never asked. */
  example?: string;
}

export interface PracticeTrap {
  name: string;
  description: PracticeText;
}

export interface PracticeChoice {
  text: PracticeText;
  /** Why it is right or wrong. */
  rationale?: PracticeText;
  /** The trap it sets: a key of the document's `traps`. */
  trap?: string;
  /** Present on the one right choice. */
  answer?: true;
}

export interface PracticeQuestion {
  /** Position within its set, from 0. Only a set of several questions gives one. */
  index?: number;
  stem: PracticeText;
  /** Exactly one of them is the `answer`. */
  choices: PracticeChoice[];
  /** The skills it tests: keys of the document's `skills`. */
  skills: Record<string, true>;
  /** 1 (plain) to 3 (hard). */
  level?: number;
  /** 'example': shown on a skill's page, never asked. 'diagnostic': part of the first run-through. */
  role?: 'example' | 'diagnostic';
}

export interface PracticeSet {
  section: string;
  /** What the shared text is: "argument", "passage", "comparative". */
  kind?: string;
  /** Where it comes from: "generated", or the name of a real test. Shown as a label. */
  source: string;
  /** The text the questions are about. Paragraphs are separated by a blank line; `*…*` is italic, `**…**` bold. */
  stimulus: PracticeText;
  questions: Record<string, PracticeQuestion>;
}

export type PracticeMode = 'diagnostic' | 'practice' | 'review';
const MODES: PracticeMode[] = ['diagnostic', 'practice', 'review'];

export interface PracticeAttempt {
  /** Which question: `<set>/<question>`. */
  q: PracticeText;
  /** Position in `choices` of the choice picked. */
  choice: number;
  /** When: milliseconds since 1970, UTC. */
  at: number;
  /** How long the question was on screen, in milliseconds. */
  ms?: number;
  mode: PracticeMode | { val: PracticeMode };
}

export interface PracticeFlag {
  /** Milliseconds since 1970, UTC. */
  at: number;
  note: string;
}

/** Which bank is loaded. `version` and `title` are '' before the first import. */
export interface PracticeBankInfo {
  /** The bank's own version, as its file states it. */
  version: string;
  title: string;
  /** When it was imported, in milliseconds since 1970, UTC: with `version`, tells a reader its copy of the bank is stale. */
  imported?: number;
  /** The pace of the real test, to show a learner's time against. */
  secondsPerQuestion?: number;
}

export interface PracticeDocument {
  '@type': typeof PRACTICE_TYPE;
  name: string;
  bank: PracticeBankInfo;
  skills: Record<string, PracticeSkill>;
  traps: Record<string, PracticeTrap>;
  sets: Record<string, PracticeSet>;
  /** The learner's answers; key = a time-ordered id. */
  attempts: Record<string, PracticeAttempt>;
  /** Questions the learner reported as wrong or unclear (key `<set>/<question>`): left out of every score. */
  flagged: Record<string, PracticeFlag>;
}

/** A bank text, whichever form it arrived in ('' when absent). */
export function practiceText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && typeof (v as any).val === 'string') return (v as any).val;
  return '';
}

/** Ids are path segments (`skill/<id>` in the URL, `<set>/<question>` in the log), so no slash. */
export const PRACTICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function questionKey(setId: string, questionId: string): string {
  return `${setId}/${questionId}`;
}

/** The question a key names, or null when the document has none. */
export function questionAt(doc: Pick<PracticeDocument, 'sets'>, key: string): PracticeQuestion | null {
  const slash = key.indexOf('/');
  if (slash < 0) return null;
  return doc.sets?.[key.slice(0, slash)]?.questions?.[key.slice(slash + 1)] ?? null;
}

const text = (opts?: { optional?: boolean }) => union([str(), obj({ val: str() })], opts);
const time = (opts?: { optional?: boolean }) => num({ min: 0, integer: true, ...opts });

const skillSchema = obj({
  axis: str({ enum: ['task', 'pattern'] }),
  section: str(),
  name: str(),
  index: num({ min: 0, integer: true }),
  share: num({ min: 0, max: 1, optional: true }),
  description: text(),
  looksLike: text({ optional: true }),
  method: text({ optional: true }),
  example: str({ optional: true }),
});

const choiceSchema = obj({
  text: text(),
  rationale: text({ optional: true }),
  trap: str({ optional: true }),
  answer: bool({ literal: true, optional: true }),
});

const questionSchema = obj({
  index: num({ min: 0, integer: true, optional: true }),
  stem: text(),
  choices: arr(choiceSchema),
  skills: record(bool({ literal: true }), { keyPattern: PRACTICE_ID_RE }),
  level: num({ min: 1, max: 3, integer: true, optional: true }),
  role: str({ enum: ['example', 'diagnostic'], optional: true }),
});

const setSchema = obj({
  section: str(),
  kind: str({ optional: true }),
  source: str(),
  stimulus: text(),
  questions: record(questionSchema, { keyPattern: PRACTICE_ID_RE }),
});

export const practiceDocumentSchema = obj({
  '@type': str({ enum: [PRACTICE_TYPE] }),
  name: str(),
  bank: obj({
    version: str(),
    title: str(),
    imported: time({ optional: true }),
    secondsPerQuestion: num({ min: 1, optional: true }),
  }),
  skills: record(skillSchema, { keyPattern: PRACTICE_ID_RE }),
  traps: record(obj({ name: str(), description: text() }), { keyPattern: PRACTICE_ID_RE }),
  sets: record(setSchema, { keyPattern: PRACTICE_ID_RE }),
  attempts: record(obj({
    q: text(),
    choice: num({ min: 0, integer: true }),
    at: time(),
    ms: num({ min: 0, optional: true }),
    mode: union([str({ enum: MODES }), obj({ val: str({ enum: MODES }) })]),
  })),
  flagged: record(obj({ at: time(), note: str() })),
});

const isMap = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * What the shape cannot say: one choice that is the answer, a position for
 * each question of a set that has several, skills and traps that exist. A log
 * entry about a question the bank no longer has is only a warning — an import
 * may drop a question, and the entry is then ignored rather than wrong.
 */
export function checkPracticeDependencies(doc: any, errors: ValidationError[]): void {
  const skills = isMap(doc?.skills) ? doc.skills : {};
  const traps = isMap(doc?.traps) ? doc.traps : {};
  const sets = isMap(doc?.sets) ? doc.sets : {};
  const dep = (path: (string | number)[], message: string) => errors.push({ path, message, kind: 'dependency' });

  for (const [setId, set] of Object.entries(sets)) {
    if (!isMap(set) || !isMap(set.questions)) continue;
    const several = Object.keys(set.questions).length > 1;
    for (const [qId, q] of Object.entries(set.questions as Record<string, any>)) {
      if (!isMap(q)) continue;
      const p = ['sets', setId, 'questions', qId];
      if (several && q.index === undefined) dep([...p, 'index'], 'a set of several questions gives each an index');
      const choices: unknown[] = Array.isArray(q.choices) ? q.choices : [];
      if (choices.length < 2) dep([...p, 'choices'], 'a question needs at least two choices');
      const answers = choices.filter(c => isMap(c) && c.answer === true).length;
      if (answers !== 1) dep([...p, 'choices'], answers === 0 ? 'no choice is the answer' : `${answers} choices are the answer`);
      choices.forEach((c, i) => {
        if (isMap(c) && typeof c.trap === 'string' && !(c.trap in traps)) dep([...p, 'choices', i, 'trap'], `no trap "${c.trap}"`);
      });
      const tested = isMap(q.skills) ? Object.keys(q.skills) : [];
      if (tested.length === 0) dep([...p, 'skills'], 'a question tests at least one skill');
      for (const skill of tested) {
        if (!(skill in skills)) dep([...p, 'skills', skill], `no skill "${skill}"`);
      }
    }
  }

  for (const [skillId, skill] of Object.entries(skills)) {
    if (isMap(skill) && typeof skill.example === 'string' && !questionAt(doc, skill.example)) {
      dep(['skills', skillId, 'example'], `no question "${skill.example}"`);
    }
  }

  const attempts = isMap(doc?.attempts) ? doc.attempts : {};
  for (const [id, attempt] of Object.entries(attempts)) {
    const key = isMap(attempt) ? practiceText(attempt.q) : '';
    if (!key || !isMap(attempt)) continue;
    const q = questionAt(doc, key);
    if (!q) {
      errors.push({ path: ['attempts', id, 'q'], message: `no question "${key}" in the bank`, kind: 'warning' });
    } else if (Number.isInteger(attempt.choice) && Array.isArray(q.choices) && attempt.choice >= q.choices.length) {
      dep(['attempts', id, 'choice'], `choice ${attempt.choice} is not one of the ${q.choices.length} choices`);
    }
  }

  const flagged = isMap(doc?.flagged) ? doc.flagged : {};
  for (const key of Object.keys(flagged)) {
    if (!questionAt(doc, key)) {
      errors.push({ path: ['flagged', key], message: `no question "${key}" in the bank`, kind: 'warning' });
    }
  }
}

/** Worker-safe plugin core — registered in src/shared/schemas (validation) and
 * spread into the full document plugin (src/client/ui/doc-plugins/practice/plugin.tsx). */
export const practiceSchemaPlugin: DocSchemaPlugin = {
  type: PRACTICE_TYPE,
  schema: practiceDocumentSchema,
  checkDeps: checkPracticeDependencies,
};

export function createPracticeDoc(name: string): PracticeDocument {
  return { '@type': PRACTICE_TYPE, name, bank: { version: '', title: '' }, skills: {}, traps: {}, sets: {}, attempts: {}, flagged: {} };
}
