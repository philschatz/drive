import {
  type ValidationError, type DocSchemaPlugin,
  str, num, bool, obj, record, union, arr,
} from './core';

/**
 * Lsat — a bank of multiple-choice questions tagged by skill, the log of
 * one learner's answers, and nothing else: scores and what to ask next are
 * derived from the log (src/shared/lsat/logic.ts), never stored.
 *
 * Two halves with different lives:
 *
 * - The BANK (`bank`, `skills`, `traps`, `sets`) is written by an import, in
 *   one change, and replaced whole by the next import. Its text is stored as
 *   Automerge ImmutableStrings: a bank is a few thousand strings nobody edits
 *   character by character, and as plain (collaborative) strings a
 *   400-question bank took 330 ms to load against 58 ms
 *   (src/shared/lsat/changes.test.ts builds that bank). They reach a
 *   reader as a string or, cloned across a thread, as `{ val }`: read every
 *   text field through `lsatText`.
 * - The LOG (`attempts`, `flagged`) grows by one small change per answer.
 *
 * `choices`, `rationales` and `traps` are arrays although the rest is maps:
 * they are written once, never edited in place, and `answer` is an index into
 * them. An attempt stores the choice made, not whether it was right, so an
 * import that corrects an answer key re-scores the past.
 *
 * A document has no per-user state, so it is one learner's: share a bank by
 * importing it into each learner's own document.
 */

export const LSAT_TYPE = 'Lsat';

/** A bank text: plain, or an ImmutableString as it arrives across a thread. */
export type LsatText = string | { val: string };

export interface LsatSkill {
  /** 'task': what a question asks for. 'pattern': the kind of reasoning under it. */
  axis: 'task' | 'pattern';
  /** The part of the test it belongs to, as shown: "Logical Reasoning". */
  section: string;
  name: string;
  /** Position within its section and axis. */
  order: number;
  /** How much of the real test asks for it, 0..1: weights what is practised first. */
  share?: number;
  description: LsatText;
  /** How to recognise a question of this skill. */
  looksLike?: LsatText;
  /** How to approach one. */
  method?: LsatText;
  /** Key (`<set>/<question>`) of a worked example, shown on the skill's page and never asked. */
  example?: string;
}

export interface LsatTrap {
  name: string;
  description: LsatText;
}

export interface LsatQuestion {
  /** Position within its set, from 1. */
  n: number;
  stem: LsatText;
  choices: LsatText[];
  /** Index into `choices`. */
  answer: number;
  /** Why each choice is right or wrong, aligned with `choices`. */
  rationales?: LsatText[];
  /** The trap each choice sets, aligned with `choices`: a key of the document's `traps`, or '' for none. */
  traps?: string[];
  /** The skills it tests: keys of the document's `skills`. */
  skills: Record<string, true>;
  /** 1 (plain) to 3 (hard). */
  level?: number;
  /** 'example': shown on a skill's page, never asked. 'diagnostic': part of the first run-through. */
  role?: 'example' | 'diagnostic';
}

export interface LsatSet {
  section: string;
  /** What the shared text is: "argument", "passage", "comparative". */
  kind?: string;
  /** Where it comes from: "generated", or the name of a real test. Shown as a label. */
  source: string;
  /** The text the questions are about. Paragraphs are separated by a blank line; `*…*` is italic, `**…**` bold. */
  stimulus: LsatText;
  questions: Record<string, LsatQuestion>;
}

export type LsatMode = 'diagnostic' | 'practice' | 'review';

export interface LsatAttempt {
  /** Which question: `<set>/<question>`. */
  q: string;
  /** Index of the choice picked. */
  choice: number;
  /** When, UTC, ISO 8601. */
  at: string;
  /** How long the question was on screen, in milliseconds. */
  ms?: number;
  mode: LsatMode;
}

export interface LsatFlag {
  at: string;
  note: string;
}

/** Which bank is loaded. `version` and `title` are '' before the first import. */
export interface LsatBankInfo {
  /** The bank's own version, as its file states it. */
  version: string;
  title: string;
  /** When it was imported, UTC: with `version`, tells a reader its copy of the bank is stale. */
  imported?: string;
  /** The pace of the real test, to show a learner's time against. */
  secondsPerQuestion?: number;
}

export interface LsatDocument {
  '@type': typeof LSAT_TYPE;
  name: string;
  bank: LsatBankInfo;
  skills: Record<string, LsatSkill>;
  traps: Record<string, LsatTrap>;
  sets: Record<string, LsatSet>;
  /** The learner's answers; key = a time-ordered id. */
  attempts: Record<string, LsatAttempt>;
  /** Questions the learner reported as wrong or unclear (key `<set>/<question>`): left out of every score. */
  flagged: Record<string, LsatFlag>;
}

/** A bank text, whichever form it arrived in ('' when absent). */
export function lsatText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && typeof (v as any).val === 'string') return (v as any).val;
  return '';
}

/** Ids are path segments (`skill/<id>` in the URL, `<set>/<question>` in the log), so no slash. */
export const LSAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export function questionKey(setId: string, questionId: string): string {
  return `${setId}/${questionId}`;
}

/** The question a key names, or null when the document has none. */
export function questionAt(doc: Pick<LsatDocument, 'sets'>, key: string): LsatQuestion | null {
  const slash = key.indexOf('/');
  if (slash < 0) return null;
  return doc.sets?.[key.slice(0, slash)]?.questions?.[key.slice(slash + 1)] ?? null;
}

const text = (opts?: { optional?: boolean }) => union([str(), obj({ val: str() })], opts);

const skillSchema = obj({
  axis: str({ enum: ['task', 'pattern'] }),
  section: str(),
  name: str(),
  order: num(),
  share: num({ min: 0, max: 1, optional: true }),
  description: text(),
  looksLike: text({ optional: true }),
  method: text({ optional: true }),
  example: str({ optional: true }),
});

const questionSchema = obj({
  n: num({ min: 1, integer: true }),
  stem: text(),
  choices: arr(text()),
  answer: num({ min: 0, integer: true }),
  rationales: arr(text(), { optional: true }),
  traps: arr(str(), { optional: true }),
  skills: record(bool({ literal: true }), { keyPattern: LSAT_ID_RE }),
  level: num({ min: 1, max: 3, integer: true, optional: true }),
  role: str({ enum: ['example', 'diagnostic'], optional: true }),
});

const setSchema = obj({
  section: str(),
  kind: str({ optional: true }),
  source: str(),
  stimulus: text(),
  questions: record(questionSchema, { keyPattern: LSAT_ID_RE }),
});

export const lsatDocumentSchema = obj({
  '@type': str({ enum: [LSAT_TYPE] }),
  name: str(),
  bank: obj({
    version: str(),
    title: str(),
    imported: str({ pattern: UTC_RE, optional: true }),
    secondsPerQuestion: num({ min: 1, optional: true }),
  }),
  skills: record(skillSchema, { keyPattern: LSAT_ID_RE }),
  traps: record(obj({ name: str(), description: text() }), { keyPattern: LSAT_ID_RE }),
  sets: record(setSchema, { keyPattern: LSAT_ID_RE }),
  attempts: record(obj({
    q: str(),
    choice: num({ min: 0, integer: true }),
    at: str({ pattern: UTC_RE }),
    ms: num({ min: 0, optional: true }),
    mode: str({ enum: ['diagnostic', 'practice', 'review'] }),
  })),
  flagged: record(obj({ at: str({ pattern: UTC_RE }), note: str() })),
});

const isMap = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * What the shape cannot say: an answer that is one of the choices, reasons and
 * traps that line up with them, skills and traps that exist. A log entry about
 * a question the bank no longer has is only a warning — an import may drop a
 * question, and the entry is then ignored rather than wrong.
 */
export function checkLsatDependencies(doc: any, errors: ValidationError[]): void {
  const skills = isMap(doc?.skills) ? doc.skills : {};
  const traps = isMap(doc?.traps) ? doc.traps : {};
  const sets = isMap(doc?.sets) ? doc.sets : {};
  const dep = (path: (string | number)[], message: string) => errors.push({ path, message, kind: 'dependency' });

  for (const [setId, set] of Object.entries(sets)) {
    if (!isMap(set) || !isMap(set.questions)) continue;
    for (const [qId, q] of Object.entries(set.questions as Record<string, any>)) {
      if (!isMap(q)) continue;
      const p = ['sets', setId, 'questions', qId];
      const count = Array.isArray(q.choices) ? q.choices.length : 0;
      if (count < 2) dep([...p, 'choices'], 'a question needs at least two choices');
      if (Number.isInteger(q.answer) && q.answer >= count) {
        dep([...p, 'answer'], `answer ${q.answer} is not one of the ${count} choices`);
      }
      for (const field of ['rationales', 'traps'] as const) {
        if (Array.isArray(q[field]) && q[field].length !== count) {
          dep([...p, field], `${q[field].length} ${field} for ${count} choices`);
        }
      }
      if (Array.isArray(q.traps)) {
        q.traps.forEach((trap: unknown, i: number) => {
          if (typeof trap === 'string' && trap !== '' && !(trap in traps)) dep([...p, 'traps', i], `no trap "${trap}"`);
        });
      }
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
    if (!isMap(attempt) || typeof attempt.q !== 'string') continue;
    const q = questionAt(doc, attempt.q);
    if (!q) {
      errors.push({ path: ['attempts', id, 'q'], message: `no question "${attempt.q}" in the bank`, kind: 'warning' });
    } else if (Number.isInteger(attempt.choice) && Array.isArray(q.choices) && attempt.choice >= q.choices.length) {
      dep(['attempts', id, 'choice'], `choice ${attempt.choice} is not one of the ${q.choices.length} choices`);
    }
    if (typeof attempt.at === 'string' && UTC_RE.test(attempt.at) && Number.isNaN(Date.parse(attempt.at))) {
      dep(['attempts', id, 'at'], `"${attempt.at}" is not a real time`);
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
 * spread into the full document plugin (src/client/ui/doc-plugins/lsat/plugin.tsx). */
export const lsatSchemaPlugin: DocSchemaPlugin = {
  type: LSAT_TYPE,
  schema: lsatDocumentSchema,
  checkDeps: checkLsatDependencies,
};

export function createLsatDoc(name: string): LsatDocument {
  return { '@type': LSAT_TYPE, name, bank: { version: '', title: '' }, skills: {}, traps: {}, sets: {}, attempts: {}, flagged: {} };
}
