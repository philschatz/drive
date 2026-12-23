/**
 * The Practice engine: pure functions over a question bank and the log of one
 * learner's answers. No DOM, no Preact, no worker — node-project Jest covers
 * it directly.
 *
 * Nothing here is stored. A Practice document holds the bank and the log
 * (src/shared/schemas/practice.ts); how well a skill is known, which wrong
 * answers keep working on the learner, and what to ask next are worked out
 * from those two every time, so correcting a bank's answer key or flagging a
 * bad question re-scores the past.
 *
 * `readBank` and `readProgress` turn the document's two halves into the plain
 * shapes everything else takes. They are forgiving: validation is advisory in
 * this app, so a malformed question is left out rather than thrown on.
 */

import {
  practiceText, questionKey,
  type PracticeDocument, type PracticeAttempt, type PracticeMode,
} from '../schemas/practice';

// ---------------------------------------------------------------------------
// The bank, as the views read it
// ---------------------------------------------------------------------------

export interface Skill {
  id: string;
  axis: 'task' | 'pattern';
  section: string;
  name: string;
  /** Position within its section and axis. */
  index: number;
  /** Share of the real test, 0..1; null when the bank does not say. */
  share: number | null;
  description: string;
  looksLike: string;
  method: string;
  /** Key of its worked example, when the bank has that question. */
  example: string | null;
}

export interface Trap {
  id: string;
  name: string;
  description: string;
}

export interface Choice {
  text: string;
  /** '' where the bank gives no reason. */
  rationale: string;
  /** A trap id; '' where the choice sets none. */
  trap: string;
}

export interface Question {
  /** `<set>/<question>`: how the log names it. */
  key: string;
  set: string;
  /** Position within its set; 0 when the bank gives none (a set of one question). */
  index: number;
  stem: string;
  choices: Choice[];
  /** Position in `choices` of the right one. */
  answer: number;
  skills: string[];
  /** 1 (plain) to 3 (hard); 2 when the bank does not say. */
  level: number;
  role: 'example' | 'diagnostic' | null;
}

export interface QuestionSet {
  id: string;
  section: string;
  kind: string;
  source: string;
  stimulus: string;
  /** Keys of its questions, in the order they are asked. */
  questions: string[];
}

export interface Bank {
  version: string;
  title: string;
  secondsPerQuestion: number | null;
  /** Every skill: by section as first met, tasks before patterns, then `index`. */
  skills: Skill[];
  skill: Record<string, Skill>;
  traps: Trap[];
  trap: Record<string, Trap>;
  sets: Record<string, QuestionSet>;
  question: Record<string, Question>;
  /** Every question key, in a stable order: by set id, then position. */
  keys: string[];
}

const isMap = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** What tells one loaded bank from the next: its version and when it was imported. */
export function bankStamp(info: PracticeDocument['bank'] | null | undefined): string {
  return `${info?.version ?? ''}@${info?.imported ?? ''}`;
}

export function readBank(doc: Partial<Pick<PracticeDocument, 'bank' | 'skills' | 'traps' | 'sets'>> | null | undefined): Bank {
  const bank: Bank = {
    version: typeof doc?.bank?.version === 'string' ? doc.bank.version : '',
    title: typeof doc?.bank?.title === 'string' ? doc.bank.title : '',
    secondsPerQuestion: typeof doc?.bank?.secondsPerQuestion === 'number' ? doc.bank.secondsPerQuestion : null,
    skills: [], skill: {}, traps: [], trap: {}, sets: {}, question: {}, keys: [],
  };

  for (const id of Object.keys(isMap(doc?.traps) ? doc!.traps! : {}).sort(byText)) {
    const t: any = doc!.traps![id];
    if (!isMap(t)) continue;
    bank.trap[id] = { id, name: typeof t.name === 'string' ? t.name : id, description: practiceText(t.description) };
    bank.traps.push(bank.trap[id]);
  }

  const rawSets = isMap(doc?.sets) ? doc!.sets! : {};
  for (const setId of Object.keys(rawSets).sort(byText)) {
    const s: any = rawSets[setId];
    if (!isMap(s) || !isMap(s.questions)) continue;
    const questions: Question[] = [];
    for (const [qId, q] of Object.entries(s.questions as Record<string, any>)) {
      if (!isMap(q) || !Array.isArray(q.choices) || q.choices.length < 2 || !q.choices.every(isMap)) continue;
      const flagged = q.choices.flatMap((c: any, i: number) => (c.answer === true ? [i] : []));
      if (flagged.length !== 1) continue;
      questions.push({
        key: questionKey(setId, qId),
        set: setId,
        index: typeof q.index === 'number' ? q.index : 0,
        stem: practiceText(q.stem),
        choices: q.choices.map((c: any) => ({
          text: practiceText(c.text),
          rationale: practiceText(c.rationale),
          trap: typeof c.trap === 'string' ? c.trap : '',
        })),
        answer: flagged[0],
        skills: isMap(q.skills) ? Object.keys(q.skills).sort(byText) : [],
        level: q.level === 1 || q.level === 3 ? q.level : 2,
        role: q.role === 'example' || q.role === 'diagnostic' ? q.role : null,
      });
    }
    if (questions.length === 0) continue;
    questions.sort((a, b) => a.index - b.index || byText(a.key, b.key));
    bank.sets[setId] = {
      id: setId,
      section: typeof s.section === 'string' ? s.section : '',
      kind: typeof s.kind === 'string' ? s.kind : '',
      source: typeof s.source === 'string' ? s.source : '',
      stimulus: practiceText(s.stimulus),
      questions: questions.map(q => q.key),
    };
    for (const q of questions) { bank.question[q.key] = q; bank.keys.push(q.key); }
  }

  const rawSkills = isMap(doc?.skills) ? doc!.skills! : {};
  for (const [id, k] of Object.entries(rawSkills as Record<string, any>)) {
    if (!isMap(k)) continue;
    bank.skill[id] = {
      id,
      axis: k.axis === 'pattern' ? 'pattern' : 'task',
      section: typeof k.section === 'string' ? k.section : '',
      name: typeof k.name === 'string' ? k.name : id,
      index: typeof k.index === 'number' ? k.index : 0,
      share: typeof k.share === 'number' ? k.share : null,
      description: practiceText(k.description),
      looksLike: practiceText(k.looksLike),
      method: practiceText(k.method),
      example: typeof k.example === 'string' && bank.question[k.example] ? k.example : null,
    };
  }
  // Sections in the order of their first task (by `index`), so the bank decides which comes first.
  const all = Object.values(bank.skill);
  const first = new Map<string, number>();
  for (const k of [...all].sort((a, b) => a.index - b.index || byText(a.id, b.id))) {
    if (!first.has(k.section)) first.set(k.section, first.size);
  }
  bank.skills = all.sort((a, b) =>
    first.get(a.section)! - first.get(b.section)!
    || (a.axis === b.axis ? 0 : a.axis === 'task' ? -1 : 1)
    || a.index - b.index
    || byText(a.id, b.id));
  return bank;
}

/** The skills, grouped the way they are listed: one group per section. */
export function skillGroups(bank: Bank): { section: string; tasks: Skill[]; patterns: Skill[] }[] {
  const groups: { section: string; tasks: Skill[]; patterns: Skill[] }[] = [];
  for (const k of bank.skills) {
    let g = groups.find(x => x.section === k.section);
    if (!g) { g = { section: k.section, tasks: [], patterns: [] }; groups.push(g); }
    (k.axis === 'task' ? g.tasks : g.patterns).push(k);
  }
  return groups;
}

// ---------------------------------------------------------------------------
// The log, as scored against the bank
// ---------------------------------------------------------------------------

export interface Answer {
  id: string;
  q: string;
  choice: number;
  /** Milliseconds since 1970, UTC. */
  at: number;
  ms: number | null;
  mode: PracticeMode;
  correct: boolean;
  /** The learner had answered this question before. */
  repeat: boolean;
}

export interface Progress {
  bank: Bank;
  /** Answers the bank can score, oldest first. Flagged questions are left out. */
  log: Answer[];
  /** The same answers, per question, oldest first. */
  byQuestion: Record<string, Answer[]>;
  flagged: Record<string, true>;
}

export function readProgress(
  bank: Bank,
  attempts: Record<string, PracticeAttempt> | null | undefined,
  flagged: Record<string, unknown> | null | undefined,
): Progress {
  const flags: Record<string, true> = {};
  for (const key of Object.keys(isMap(flagged) ? flagged : {})) flags[key] = true;

  const log: Answer[] = [];
  for (const [id, a] of Object.entries(isMap(attempts) ? attempts : {})) {
    if (!isMap(a) || typeof a.at !== 'number') continue;
    const key = practiceText(a.q);
    const q = bank.question[key];
    if (!q || flags[key] || q.role === 'example') continue;
    if (!Number.isInteger(a.choice) || a.choice < 0 || a.choice >= q.choices.length) continue;
    const mode = practiceText(a.mode);
    log.push({
      id, q: key, choice: a.choice, at: a.at,
      ms: typeof a.ms === 'number' ? a.ms : null,
      mode: mode === 'diagnostic' || mode === 'review' ? mode : 'practice',
      correct: a.choice === q.answer,
      repeat: false,
    });
  }
  log.sort((a, b) => a.at - b.at || byText(a.id, b.id));

  const byQuestion: Record<string, Answer[]> = {};
  for (const a of log) {
    const seen = byQuestion[a.q] ?? (byQuestion[a.q] = []);
    a.repeat = seen.length > 0;
    seen.push(a);
  }
  return { bank, log, byQuestion, flagged: flags };
}

/** A question the learner can be asked: not a worked example, not flagged. */
export function askable(p: Progress, key: string): boolean {
  const q = p.bank.question[key];
  return !!q && q.role !== 'example' && !p.flagged[key];
}

// ---------------------------------------------------------------------------
// How well each skill is known
// ---------------------------------------------------------------------------

/**
 * Every number the scoring rests on. A skill's score is the share of right
 * answers, the newest counting most, pulled toward `prior` as if the learner
 * had `priorWeight` answers behind them already — so two lucky answers do not
 * read as mastery, and two unlucky ones do not read as hopeless.
 */
export const SCORING = {
  prior: 0.5,
  priorWeight: 2,
  /** Each answer counts this much of the one after it. */
  decay: 0.85,
  /** A question answered before has had its explanation read: it counts for less. */
  repeatWeight: 0.5,
  /** Scores below this are 'learning'; from `strong` up, and after `strongAfter` answers, 'strong'. */
  learning: 0.55,
  strong: 0.8,
  strongAfter: 5,
  /** The level of question a score calls for: below `easyBelow` level 1, below `hardFrom` level 2, else 3. */
  easyBelow: 0.5,
  hardFrom: 0.75,
} as const;

export type Mastery = 'new' | 'learning' | 'practising' | 'strong';

export interface SkillStat {
  /** Answers counted (a question answered twice counts twice). */
  answers: number;
  correct: number;
  /** 0..1, see SCORING. `prior` before the first answer. */
  score: number;
  mastery: Mastery;
  /** Questions of this skill that can be asked, and how many of those were never answered. */
  available: number;
  unseen: number;
}

export function skillStats(p: Progress): Record<string, SkillStat> {
  const stats: Record<string, SkillStat> = {};
  const sums: Record<string, { weight: number; right: number; next: number }> = {};
  for (const k of p.bank.skills) {
    stats[k.id] = { answers: 0, correct: 0, score: SCORING.prior, mastery: 'new', available: 0, unseen: 0 };
    sums[k.id] = { weight: 0, right: 0, next: 1 };
  }
  for (const key of p.bank.keys) {
    if (!askable(p, key)) continue;
    for (const id of p.bank.question[key].skills) {
      if (!stats[id]) continue;
      stats[id].available++;
      if (!p.byQuestion[key]) stats[id].unseen++;
    }
  }
  for (let i = p.log.length - 1; i >= 0; i--) { // newest first
    const a = p.log[i];
    for (const id of p.bank.question[a.q].skills) {
      const s = stats[id];
      if (!s) continue;
      const sum = sums[id];
      const w = sum.next * (a.repeat ? SCORING.repeatWeight : 1);
      sum.next *= SCORING.decay;
      sum.weight += w;
      if (a.correct) { sum.right += w; s.correct++; }
      s.answers++;
    }
  }
  for (const k of p.bank.skills) {
    const s = stats[k.id];
    const sum = sums[k.id];
    s.score = (SCORING.prior * SCORING.priorWeight + sum.right) / (SCORING.priorWeight + sum.weight);
    s.mastery = s.answers === 0 ? 'new'
      : s.score < SCORING.learning ? 'learning'
      : s.score >= SCORING.strong && s.answers >= SCORING.strongAfter ? 'strong'
      : 'practising';
  }
  return stats;
}

export interface TrapStat {
  trap: Trap;
  /** Answers to a question that set this trap, and how many of them took it. */
  met: number;
  fell: number;
}

/** The traps the learner has met, the ones that catch them most often first. */
export function trapStats(p: Progress): TrapStat[] {
  const stats: Record<string, TrapStat> = {};
  for (const a of p.log) {
    const q = p.bank.question[a.q];
    const met: Record<string, true> = {};
    for (const { trap: id } of q.choices) if (id && p.bank.trap[id]) met[id] = true;
    for (const id of Object.keys(met)) {
      const s = stats[id] ?? (stats[id] = { trap: p.bank.trap[id], met: 0, fell: 0 });
      s.met++;
      if (!a.correct && q.choices[a.choice].trap === id) s.fell++;
    }
  }
  return Object.values(stats).sort((a, b) => b.fell - a.fell || b.met - a.met || byText(a.trap.id, b.trap.id));
}

export interface Totals {
  answers: number;
  correct: number;
  /** Different questions answered, of those that can be asked. */
  questions: number;
  available: number;
}

export function totals(p: Progress): Totals {
  let available = 0;
  let questions = 0;
  for (const key of p.bank.keys) {
    if (!askable(p, key)) continue;
    available++;
    if (p.byQuestion[key]) questions++;
  }
  return { answers: p.log.length, correct: p.log.filter(a => a.correct).length, questions, available };
}

// ---------------------------------------------------------------------------
// The diagnostic: a first run through, one question per task, no feedback
// ---------------------------------------------------------------------------

/**
 * The questions of the diagnostic, in order. The bank marks them (`role:
 * 'diagnostic'`); a bank that marks none gets one mid-level question per task.
 */
export function diagnosticPlan(p: Progress): string[] {
  const marked = p.bank.keys.filter(key => p.bank.question[key].role === 'diagnostic' && askable(p, key));
  if (marked.length > 0) return marked;
  const plan: string[] = [];
  for (const k of p.bank.skills) {
    if (k.axis !== 'task') continue;
    const pool = p.bank.keys.filter(key => askable(p, key) && !plan.includes(key) && p.bank.question[key].skills.includes(k.id));
    const pick = pool.find(key => p.bank.question[key].level === 2) ?? pool[0];
    if (pick) plan.push(pick);
  }
  return plan;
}

export interface DiagnosticState {
  plan: string[];
  /** The learner's diagnostic answer to each question of the plan answered so far. */
  answered: Record<string, Answer>;
  /** The next question, or null when every one is answered (or there are none). */
  next: string | null;
  done: boolean;
}

export function diagnosticState(p: Progress): DiagnosticState {
  const plan = diagnosticPlan(p);
  const answered: Record<string, Answer> = {};
  for (const key of plan) {
    const a = (p.byQuestion[key] ?? []).find(x => x.mode === 'diagnostic');
    if (a) answered[key] = a;
  }
  const next = plan.find(key => !answered[key]) ?? null;
  return { plan, answered, next, done: plan.length > 0 && next === null };
}

// ---------------------------------------------------------------------------
// What to ask next
// ---------------------------------------------------------------------------

/** A small seeded generator (mulberry32), so a pick is exact in a test and stable across renders. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface NextQuestion {
  key: string;
  /** The skill it was picked for. */
  skill: string;
  /**
   * 'continue': the next question about the text the learner is already reading.
   * 'new': never answered. 'retry': last answered wrong. 'again': everything of
   * this skill has been answered right, so the one answered longest ago.
   */
  why: 'continue' | 'new' | 'retry' | 'again';
}

export interface NextOptions {
  /** Same seed and same log, same pick. */
  seed: number;
  /** Practise this skill only. */
  skill?: string;
  /** Questions to leave out this time (skipped by the learner). */
  skip?: string[];
}

/**
 * The next practice question.
 *
 * With no skill named, a skill is drawn with weight (1 − score) × its share of
 * the real test, so weak and common skills come up most. Then, of that
 * skill's questions: one never answered, at the level the score calls for;
 * failing that, the one whose last answer was wrong longest ago; failing that,
 * the one answered longest ago.
 *
 * A text with several questions is finished before anything else is asked —
 * except when one skill is being practised, where only that skill's questions
 * are wanted.
 */
export function nextQuestion(p: Progress, opts: NextOptions): NextQuestion | null {
  const { bank } = p;
  const skip = new Set(opts.skip ?? []);
  const open = (key: string) => askable(p, key) && !skip.has(key);
  const random = seeded(opts.seed);

  if (!opts.skill) {
    const last = p.log[p.log.length - 1];
    const set = last && last.mode === 'practice' ? bank.sets[bank.question[last.q].set] : undefined;
    const rest = set && set.questions.length > 1 ? set.questions.find(key => open(key) && !p.byQuestion[key]) : undefined;
    if (rest) return { key: rest, skill: bank.question[rest].skills.find(id => bank.skill[id]) ?? '', why: 'continue' };
  }

  const pools: Record<string, string[]> = {};
  for (const key of bank.keys) {
    if (!open(key)) continue;
    for (const id of bank.question[key].skills) if (bank.skill[id]) (pools[id] ?? (pools[id] = [])).push(key);
  }
  const stats = skillStats(p);

  let skill = opts.skill;
  if (!skill) {
    const candidates = bank.skills.filter(k => pools[k.id]);
    if (candidates.length === 0) return null;
    const known = candidates.filter(k => k.share !== null).map(k => k.share!);
    const typical = known.length > 0 ? known.reduce((a, b) => a + b, 0) / known.length : 1;
    // The floor keeps a skill the learner is strong at from never coming up again.
    const weights = candidates.map(k => Math.max(0.05, 1 - stats[k.id].score) * (k.share ?? typical));
    let at = random() * weights.reduce((a, b) => a + b, 0);
    skill = candidates[candidates.length - 1].id;
    for (let i = 0; i < candidates.length; i++) {
      at -= weights[i];
      if (at < 0) { skill = candidates[i].id; break; }
    }
  }
  const pool = pools[skill];
  if (!pool) return null;

  const unseen = pool.filter(key => !p.byQuestion[key]);
  if (unseen.length > 0) {
    const score = stats[skill]?.score ?? SCORING.prior;
    const level = score < SCORING.easyBelow ? 1 : score < SCORING.hardFrom ? 2 : 3;
    const gap = (key: string) => Math.abs(bank.question[key].level - level);
    const nearest = Math.min(...unseen.map(gap));
    const fits = unseen.filter(key => gap(key) === nearest);
    return { key: fits[Math.floor(random() * fits.length)], skill, why: 'new' };
  }
  const latest = (key: string) => p.byQuestion[key][p.byQuestion[key].length - 1];
  const oldestFirst = (a: string, b: string) => latest(a).at - latest(b).at || byText(a, b);
  const missed = pool.filter(key => !latest(key).correct).sort(oldestFirst);
  if (missed.length > 0) return { key: missed[0], skill, why: 'retry' };
  return { key: [...pool].sort(oldestFirst)[0], skill, why: 'again' };
}

/** Questions whose latest answer was wrong, the one missed longest ago first. */
export function reviewQueue(p: Progress): { key: string; last: Answer }[] {
  const queue: { key: string; last: Answer }[] = [];
  for (const key of p.bank.keys) {
    const answers = p.byQuestion[key];
    if (!answers || !askable(p, key)) continue;
    const last = answers[answers.length - 1];
    if (!last.correct) queue.push({ key, last });
  }
  return queue.sort((a, b) => a.last.at - b.last.at || byText(a.key, b.key));
}

/**
 * An id for a new log entry that sorts by time: the time to the millisecond
 * (`at`, milliseconds since 1970), then a few characters to keep two devices
 * answering in the same millisecond apart. `salt` is anything random-ish the
 * caller has.
 */
export function attemptId(at: number, salt: string): string {
  return `${new Date(at).toISOString().replace(/[^0-9TZ]/g, '')}-${salt.replace(/[^A-Za-z0-9]/g, '').slice(0, 6) || '0'}`;
}
