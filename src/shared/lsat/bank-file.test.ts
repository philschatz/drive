import { parseBankFile } from './bank-file';
import { lsatDoc, attempts } from '../../../tests/support/lsat-bank';

describe('parseBankFile', () => {
  it('takes the bank half of an Lsat document and leaves its log behind', () => {
    const doc = lsatDoc();
    doc.attempts = attempts([['f1/1', 0]]);
    doc.flagged = { 'f2/1': { at: '2026-12-16T09:00:00.000Z', note: '' } };
    const result = parseBankFile(JSON.stringify(doc));
    expect(result).toMatchObject({ ok: true, title: 'Invented bank', questions: 11 });
    if (!result.ok) throw new Error('unreachable');
    expect(Object.keys(result.file).sort()).toEqual(['bank', 'sets', 'skills', 'traps']);
    expect(result.file.sets).toEqual(doc.sets);
  });

  it('says what is wrong with a file that is not one', () => {
    expect(parseBankFile('not json')).toEqual({ ok: false, problems: ['This is not a JSON file.'] });
    for (const other of ['[]', 'null', '{"@type":"TaskList","name":"x","tasks":{}}']) {
      expect(parseBankFile(other)).toEqual({ ok: false, problems: ['This is not a question bank: its "@type" is not "Lsat".'] });
    }
    expect(parseBankFile(JSON.stringify(lsatDoc({})))).toEqual({ ok: false, problems: ['This question bank has no questions.'] });
  });

  it('refuses a bank that does not validate, naming the first few problems', () => {
    const doc: any = lsatDoc();
    doc.sets.f1.questions['1'].answer = 9;
    expect(parseBankFile(JSON.stringify(doc))).toEqual({
      ok: false, problems: ['sets.f1.questions.1.answer: answer 9 is not one of the 5 choices'],
    });
    for (const id of Object.keys(doc.sets)) delete doc.sets[id].stimulus;
    delete doc.bank;
    const result = parseBankFile(JSON.stringify(doc));
    if (result.ok) throw new Error('should not validate');
    expect(result.problems).toHaveLength(6);
    expect(result.problems[5]).toMatch(/^…and \d+ more\.$/);
  });
});
