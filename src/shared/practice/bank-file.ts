/**
 * Reading a question-bank file: a whole Practice document as JSON, of which
 * only the bank half is taken. Whatever log the file carries belongs to
 * whoever made it and is ignored.
 *
 * Validation is advisory everywhere else in the app (it runs after a change
 * has been made); here it is a gate, because a bank comes from outside and
 * replaces everything the learner practises on.
 */
import { validateDocument } from '../schemas';
import { PRACTICE_TYPE } from '../schemas/practice';
import type { BankFile } from './changes';

export type BankFileResult =
  | { ok: true; file: BankFile; title: string; questions: number }
  | { ok: false; problems: string[] };

/** How many of a file's problems are spelled out before "and N more". */
const SHOWN = 5;

export function parseBankFile(text: string): BankFileResult {
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, problems: ['This is not a JSON file.'] };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || data['@type'] !== PRACTICE_TYPE) {
    return { ok: false, problems: [`This is not a question bank: its "@type" is not "${PRACTICE_TYPE}".`] };
  }
  const file: BankFile = { bank: data.bank, skills: data.skills, traps: data.traps, sets: data.sets };
  const errors = validateDocument({ '@type': PRACTICE_TYPE, name: 'Bank', ...file, attempts: {}, flagged: {} })
    .filter(e => e.kind !== 'warning');
  if (errors.length > 0) {
    const problems = errors.slice(0, SHOWN).map(e => `${e.path.join('.') || 'file'}: ${e.message}`);
    if (errors.length > SHOWN) problems.push(`…and ${errors.length - SHOWN} more.`);
    return { ok: false, problems };
  }
  let questions = 0;
  for (const set of Object.values(file.sets)) questions += Object.keys(set.questions).length;
  if (questions === 0) return { ok: false, problems: ['This question bank has no questions.'] };
  return { ok: true, file, title: file.bank.title, questions };
}
