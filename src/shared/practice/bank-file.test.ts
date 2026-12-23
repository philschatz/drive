import { parseBankFile } from './bank-file';
import { practiceDoc, attempts, minute } from '../../../tests/support/practice-bank';

describe('parseBankFile', () => {
  it('takes the bank half of a Practice document and leaves its log behind', () => {
    const doc = practiceDoc();
    doc.attempts = attempts([['f1/1', 0]]);
    doc.flagged = { 'f2/1': { at: minute(0), note: '' } };
    const result = parseBankFile(JSON.stringify(doc));
    expect(result).toMatchObject({ ok: true, title: 'Invented bank', questions: 11 });
    if (!result.ok) throw new Error('unreachable');
    expect(Object.keys(result.file).sort()).toEqual(['bank', 'sets', 'skills', 'traps']);
    expect(result.file.sets).toEqual(doc.sets);
  });

  it('says what is wrong with a file that is not one', () => {
    expect(parseBankFile('not json')).toEqual({ ok: false, problems: ['This is not a JSON file.'] });
    for (const other of ['[]', 'null', '{"@type":"TaskList","name":"x","tasks":{}}']) {
      expect(parseBankFile(other)).toEqual({ ok: false, problems: ['This is not a question bank: its "@type" is not "Practice".'] });
    }
    expect(parseBankFile(JSON.stringify(practiceDoc({})))).toEqual({ ok: false, problems: ['This question bank has no questions.'] });
  });

  it('refuses a bank that does not validate, naming the first few problems', () => {
    const doc: any = practiceDoc();
    doc.sets.f1.questions['1'].choices[3].answer = true;
    expect(parseBankFile(JSON.stringify(doc))).toEqual({
      ok: false, problems: ['sets.f1.questions.1.choices: 2 choices are the answer'],
    });
    for (const id of Object.keys(doc.sets)) delete doc.sets[id].stimulus;
    delete doc.bank;
    const result = parseBankFile(JSON.stringify(doc));
    if (result.ok) throw new Error('should not validate');
    expect(result.problems).toHaveLength(6);
    expect(result.problems[5]).toMatch(/^…and \d+ more\.$/);
  });
});
