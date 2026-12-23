/**
 * Every change to a Practice document, as a standalone function.
 *
 * The UI sends these to the worker through `updateDoc(docId, fn, ...args)`,
 * which ships `fn.toString()` and rebuilds it with `new Function` — so each
 * function here must be SELF-CONTAINED: no closures, no imports, no calls to
 * each other. Anything computed (the time, an id) is computed by the caller
 * and passed in as plain data. changes.test.ts rebuilds every one of them from
 * its source text and runs it on real Automerge, which the jsdom mock of
 * updateDoc cannot do.
 *
 * Automerge rules that apply inside: never store `undefined` (omit the key),
 * and never assign an object read from the document to another place in it.
 */
import type { PracticeDocument, PracticeMode } from '../schemas/practice';

/** The half of a Practice document an import takes from a file. The log is the learner's and stays. */
export type BankFile = Pick<PracticeDocument, 'bank' | 'skills' | 'traps' | 'sets'>;

/**
 * Replace the whole bank, in one change, and leave the log alone: an answer
 * to a question the new bank still has keeps counting, re-scored against the
 * new answer key.
 *
 * `wrap` stores a string as an Automerge ImmutableString (pass worker-api's
 * `immutableString`; the engine's `changeDoc` offers the same). Every text of
 * the bank goes through it — see the load times in schemas/practice.ts.
 * `imported` is the time, in milliseconds since 1970. Refuses a document that is not a Practice document.
 */
export function importBank(d: any, wrap: (s: string) => unknown, file: BankFile, imported: number): void {
  if (d['@type'] !== 'Practice') return;
  const text = (v: any) => wrap(typeof v === 'string' ? v : v && typeof v.val === 'string' ? v.val : '');
  const has = (v: any) => v !== undefined && v !== null;

  const skills: any = {};
  for (const id of Object.keys(file.skills || {})) {
    const src: any = file.skills[id];
    const k: any = { axis: src.axis, section: src.section, name: src.name, index: src.index, description: text(src.description) };
    if (has(src.share)) k.share = src.share;
    if (has(src.looksLike)) k.looksLike = text(src.looksLike);
    if (has(src.method)) k.method = text(src.method);
    if (has(src.example)) k.example = src.example;
    skills[id] = k;
  }

  const traps: any = {};
  for (const id of Object.keys(file.traps || {})) {
    const src: any = file.traps[id];
    traps[id] = { name: src.name, description: text(src.description) };
  }

  const sets: any = {};
  for (const setId of Object.keys(file.sets || {})) {
    const src: any = file.sets[setId];
    const questions: any = {};
    for (const qId of Object.keys(src.questions || {})) {
      const from: any = src.questions[qId];
      const choices = (from.choices || []).map((c: any) => {
        const choice: any = { text: text(c.text) };
        if (has(c.rationale)) choice.rationale = text(c.rationale);
        if (typeof c.trap === 'string' && c.trap !== '') choice.trap = c.trap;
        if (c.answer === true) choice.answer = true;
        return choice;
      });
      const q: any = { stem: text(from.stem), choices, skills: {} };
      if (has(from.index)) q.index = from.index;
      for (const skill of Object.keys(from.skills || {})) q.skills[skill] = true;
      if (has(from.level)) q.level = from.level;
      if (has(from.role)) q.role = from.role;
      questions[qId] = q;
    }
    const s: any = { section: src.section, source: src.source, stimulus: text(src.stimulus), questions };
    if (has(src.kind)) s.kind = src.kind;
    sets[setId] = s;
  }

  const info: any = file.bank || {};
  const bank: any = { version: info.version || '', title: info.title || '', imported };
  if (has(info.secondsPerQuestion)) bank.secondsPerQuestion = info.secondsPerQuestion;

  d.bank = bank;
  d.skills = skills;
  d.traps = traps;
  d.sets = sets;
  if (!d.attempts) d.attempts = {};
  if (!d.flagged) d.flagged = {};
}

/**
 * Log one answer. `id` sorts by time (logic.ts `attemptId`); `at` is the time
 * in milliseconds since 1970; `ms` is how long the question was on screen, or
 * null when that is not known. The choice is stored, never whether it was
 * right. `wrap` is `immutableString`, as for `importBank`: the question key and
 * the mode are stored as ImmutableStrings, which keeps the log small.
 */
export function recordAttempt(
  d: any, wrap: (s: string) => unknown, id: string, q: string, choice: number, at: number, mode: PracticeMode, ms: number | null,
): void {
  if (!d.attempts) d.attempts = {};
  if (id in d.attempts) return;
  const a: any = { q: wrap(q), choice, at, mode: wrap(mode) };
  if (typeof ms === 'number' && ms >= 0) a.ms = Math.round(ms);
  d.attempts[id] = a;
}

/** Report a question as wrong or unclear: it is no longer asked or scored. Flagging again replaces the note. */
export function flagQuestion(d: any, q: string, at: number, note: string): void {
  if (!d.flagged) d.flagged = {};
  d.flagged[q] = { at, note };
}

export function clearFlag(d: any, q: string): void {
  if (d.flagged && q in d.flagged) delete d.flagged[q];
}

/** Forget every answer and every flag. The bank stays. */
export function resetProgress(d: any): void {
  d.attempts = {};
  d.flagged = {};
}
