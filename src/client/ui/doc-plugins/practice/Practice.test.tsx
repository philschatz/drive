import { render, screen, fireEvent, waitFor } from '@testing-library/preact';

// In-memory + jq mock so the real Practice container runs in jsdom.
jest.mock('../../worker-api');
import * as api from '../../worker-api';
import { Practice } from './Practice';
import { createPracticeDoc, practiceText, type PracticeDocument } from '../../../../shared/schemas/practice';
import { practiceDoc, attempts } from '../../../../../tests/support/practice-bank';

const mock = api as any;

// Guards the positional __mocks__ resolution: a drift would silently load the
// real module and fail everything below for unrelated-looking reasons.
it('uses the manual worker-api mock', () => expect(mock.__isMock).toBe(true));

const DOC = 'doc-practice';
const RIGHT = 1; // the fixture's right choice (B)
const WRONG = 0; // choice A, which carries the 'reversal' trap

const $ = (testId: string) => document.querySelector(`[data-testid="${testId}"]`);
const $$ = (testId: string) => Array.from(document.querySelectorAll(`[data-testid="${testId}"]`));
const click = (testId: string) => fireEvent.click($(testId)!);
const tab = (id: string) => fireEvent.click(document.querySelector(`[data-tab="${id}"]`)!);
const shownKey = () => $('question')?.getAttribute('data-key');
const stored = (): PracticeDocument => mock.__getDoc(DOC);

/**
 * Choose a file in the hidden bank input. Not `fireEvent.change`: under
 * preact/compat the testing library sends that as an `input` event, which is
 * right for a text field and never reaches a file input's onChange.
 */
const chooseFile = (data: unknown, name = 'bank.json') => {
  const input = $('bank-file')!;
  const file = new File([typeof data === 'string' ? data : JSON.stringify(data)], name, { type: 'application/json' });
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
};

/** Pick a choice and commit it. */
const answerWith = (choice: number) => {
  click(`choice-${choice}`);
  click('commit');
};

const renderPractice = async (props: { skillId?: string; readOnly?: boolean } = {}) => {
  const utils = render(<Practice docId={DOC} {...props} />);
  await waitFor(() => expect(
    document.querySelector('[data-testid="practice-tabs"], [data-testid="practice-no-bank"], [data-testid="skill-page"], [data-testid="skill-missing"]'),
  ).toBeTruthy());
  return utils;
};

describe('Practice container', () => {
  beforeEach(() => {
    mock.__reset();
    window.location.hash = '';
  });

  it('opens on the skills, grouped by section, with the diagnostic on offer', async () => {
    mock.__setDoc(DOC, practiceDoc());
    await renderPractice();

    expect($$('skill-group').map(g => g.querySelector('h2')!.textContent)).toEqual(['Logic', 'Reading']);
    expect($$('skill-row').map(r => r.getAttribute('data-skill'))).toEqual(['flaw', 'assumption', 'weaken', 'cause', 'main']);
    expect($$('skill-row').every(r => r.getAttribute('data-mastery') === 'new')).toBe(true);
    expect($('totals')!.textContent).toBe('10 questions, none answered yet.');
    expect($('diagnostic-offer')!.textContent).toContain('4 questions');
    expect(document.title).toBe('Logic practice - Practice');

    click('start-diagnostic');
    expect($('diagnostic-progress')!.textContent).toBe('Question 1 of 4');
  });

  it('imports a question bank into an empty document, as immutable text', async () => {
    mock.__setDoc(DOC, createPracticeDoc('Mine'));
    await renderPractice();
    expect($('practice-no-bank')).toBeTruthy();
    expect($('practice-tabs')).toBeNull();

    chooseFile(practiceDoc());
    await waitFor(() => expect($('practice-tabs')).toBeTruthy());

    const doc = stored();
    expect(doc.name).toBe('Mine');
    expect(doc.bank).toMatchObject({ version: 'v1', title: 'Invented bank' });
    expect(doc.bank.imported).toEqual(expect.any(Number));
    // What the worker stores as an ImmutableString reaches a reader as { val }.
    expect(doc.sets.f1.stimulus).toEqual({ val: practiceText(practiceDoc().sets.f1.stimulus) });
    expect(doc.sets.f1.questions['1'].choices[0].text).toEqual({ val: 'Choice A' });
    expect($$('skill-row')).toHaveLength(5);

    tab('practice');
    expect($('stimulus')!.textContent).toMatch(/^Text of \w+\.Its second paragraph\.$/);
    expect($('stimulus')!.querySelector('em')!.textContent).toBe('second');
  });

  it('waits for the bank the log names, past the stale answer the engine caches', async () => {
    // The real engine answers a new subscription first from its cache of that
    // query's last result, and only then runs the query (drive-engine.ts,
    // subscribeQuery). After an import the cached bank is the one just
    // replaced. The mock keeps no cache, so replay one here.
    const real = mock.subscribeQuery;
    const last = new Map<string, unknown>();
    const spy = jest.spyOn(mock, 'subscribeQuery').mockImplementation(((docId: string, filter: string, cb: any, onError: any, opts: any) => {
      const key = docId + '\n' + filter;
      if (last.has(key)) cb(last.get(key), []);
      return real(docId, filter, (result: unknown, ...rest: unknown[]) => { last.set(key, result); cb(result, ...rest); }, onError, opts);
    }) as any);
    try {
      mock.__setDoc(DOC, createPracticeDoc('Fresh'));
      await renderPractice();
      expect($('practice-no-bank')).toBeTruthy();

      chooseFile(practiceDoc());
      await waitFor(() => expect($('practice-tabs')).toBeTruthy());
      expect($('totals')!.textContent).toBe('10 questions, none answered yet.');
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses a file that is not a valid bank and says why', async () => {
    mock.__setDoc(DOC, createPracticeDoc('Mine'));
    await renderPractice();
    const bad: any = practiceDoc();
    bad.sets.f1.questions['1'].choices[3].answer = true;
    chooseFile(bad);
    await waitFor(() => expect($('import-problems')).toBeTruthy());
    expect($('import-problems')!.textContent).toContain('2 choices are the answer');
    expect(stored().sets).toEqual({});
  });

  it('asks before replacing a bank, and keeps the answers', async () => {
    const doc = practiceDoc();
    doc.attempts = attempts([['f1/1', RIGHT]]);
    mock.__setDoc(DOC, doc);
    await renderPractice();

    const next = practiceDoc({ f1: [{ skills: ['flaw'] }], n1: [{ skills: ['assumption'] }] });
    next.bank.title = 'Smaller bank';
    chooseFile(next);
    await waitFor(() => expect(screen.getByText('Replace the question bank?')).toBeTruthy());
    expect(Object.keys(stored().sets)).toHaveLength(9); // nothing yet
    fireEvent.click(screen.getByText('Replace the bank'));

    await waitFor(() => expect(Object.keys(stored().sets)).toEqual(['f1', 'n1']));
    expect(Object.keys(stored().attempts)).toEqual(['a00']);
    await waitFor(() => expect($('totals')!.textContent).toBe('1 of 1 answers right · 1 of 2 questions seen'));
  });

  it('records an answer and then explains every choice', async () => {
    mock.__setDoc(DOC, practiceDoc());
    await renderPractice();
    tab('practice');
    const key = shownKey()!;
    expect($('feedback')).toBeNull();
    expect(($('commit') as HTMLButtonElement).disabled).toBe(true);

    answerWith(RIGHT);
    const log = Object.entries(stored().attempts);
    expect(log).toHaveLength(1);
    expect(log[0][0]).toMatch(/^\d{8}T\d{9}Z-[a-z0-9]+$/);
    // The key and mode are stored as ImmutableStrings, which reach a reader as { val }.
    expect(log[0][1]).toMatchObject({ q: { val: key }, choice: RIGHT, mode: { val: 'practice' } });
    expect(log[0][1].at).toEqual(expect.any(Number));
    expect(typeof log[0][1].ms).toBe('number');
    expect(log[0][1]).not.toHaveProperty('correct');

    expect($('verdict')!.textContent).toBe('Right.');
    expect($('trap')).toBeNull();
    expect([0, 1, 2, 3, 4].map(i => $(`rationale-${i}`)!.textContent)).toEqual(['A is wrong.', 'B is right.', 'C is wrong.', 'D is wrong.', 'E is wrong.']);
    expect($('choice-1')!.getAttribute('data-state')).toBe('right');
    expect($('time')!.textContent).toMatch(/^You took 0:0\d\. The test allows about 1:20 a question\.$/);
    expect($('tested')!.querySelectorAll('a').length).toBeGreaterThan(0);
    // The question stays, explained, until the learner moves on; then a different one.
    expect(shownKey()).toBe(key);
    expect(document.querySelector('[role="radio"]')).toBeNull();
    click('next');
    expect(shownKey()).not.toBe(key);
    expect($('feedback')).toBeNull();
  });

  it('names the trap behind a wrong answer and lists it under the skills', async () => {
    mock.__setDoc(DOC, practiceDoc());
    await renderPractice();
    tab('practice');
    answerWith(WRONG);
    expect($('verdict')!.textContent).toBe('Not A. The answer is B.');
    expect($('choice-0')!.getAttribute('data-state')).toBe('wrong');
    expect($('trap')!.textContent).toBe('The trap you took: Runs the rule backwards. Swaps the two halves of an if–then.');

    tab('skills');
    expect($$('trap-row').map(r => r.getAttribute('data-trap'))).toEqual(['reversal']);
    expect($('trap-row')!.textContent).toContain('Took it 1 time in 1 question that set it');
    expect($('totals')!.textContent).toBe('0 of 1 answers right · 1 of 10 questions seen');
    expect($$('skill-row').some(r => r.getAttribute('data-mastery') === 'learning')).toBe(true);
  });

  it('skips a question without logging anything', async () => {
    mock.__setDoc(DOC, practiceDoc());
    await renderPractice();
    tab('practice');
    const key = shownKey();
    click('skip');
    expect(shownKey()).not.toBe(key);
    expect(stored().attempts).toEqual({});
  });

  it('runs the diagnostic without feedback and shows the results at the end', async () => {
    mock.__setDoc(DOC, practiceDoc());
    await renderPractice();
    tab('diagnostic');

    const plan = ['a1/1', 'f1/1', 'p1/1', 'w1/1'];
    const given = [RIGHT, WRONG, RIGHT, RIGHT];
    for (let i = 0; i < plan.length; i++) {
      expect(shownKey()).toBe(plan[i]);
      expect($('diagnostic-progress')!.textContent).toBe(`Question ${i + 1} of 4`);
      expect($('commit')!.textContent).toBe(i === 3 ? 'Finish' : 'Next');
      expect($('skip')).toBeNull();
      answerWith(given[i]);
      // No verdict and no reasons, until the last answer brings up the results.
      expect($('feedback')).toBeNull();
      if (i < 3) expect(document.querySelector('[data-testid^="rationale-"]')).toBeNull();
    }
    expect(Object.values(stored().attempts).map(a => [practiceText(a.q), a.choice, practiceText(a.mode)])).toEqual(plan.map((q, i) => [q, given[i], 'diagnostic']));

    expect($('diagnostic-score')!.textContent).toBe('You got 3 of 4.');
    expect($$('diagnostic-row').map(r => [r.getAttribute('data-key'), r.getAttribute('data-correct')]))
      .toEqual([['a1/1', 'true'], ['f1/1', 'false'], ['p1/1', 'true'], ['w1/1', 'true']]);
    expect($$('diagnostic-row')[1].textContent).toContain('You answered A; the answer is B');
    expect($$('diagnostic-row')[1].querySelector('[data-testid="rationale-0"]')!.textContent).toBe('A is wrong.');
    expect(document.querySelector('[data-tab="diagnostic"]')!.textContent).toBe('Diagnostic'); // no count left

    click('diagnostic-practise');
    expect($('practice-tab')).toBeTruthy();
    tab('skills');
    expect($('diagnostic-offer')).toBeNull();
  });

  it('carries on a half-done diagnostic from the log', async () => {
    const doc = practiceDoc();
    doc.attempts = attempts([['a1/1', RIGHT, 'diagnostic'], ['f1/1', RIGHT, 'diagnostic']]);
    mock.__setDoc(DOC, doc);
    await renderPractice();
    expect(document.querySelector('[data-tab="diagnostic"]')!.textContent).toBe('Diagnostic2');
    tab('diagnostic');
    expect($('diagnostic-progress')!.textContent).toBe('Question 3 of 4');
    expect(shownKey()).toBe('p1/1');
  });

  it('takes a flagged question out of the scores and never asks it again', async () => {
    const sets = { only: [{ skills: ['flaw'] }], other: [{ skills: ['flaw'] }] };
    mock.__setDoc(DOC, practiceDoc(sets));
    await renderPractice();
    tab('practice');
    const key = shownKey()!;
    answerWith(WRONG);
    click('flag');
    fireEvent.input($('flag-note')!, { target: { value: ' A and B both work. ' } });
    click('flag-confirm');

    expect(stored().flagged[key]).toMatchObject({ note: 'A and B both work.' });
    expect(Object.keys(stored().attempts)).toHaveLength(1); // the answer stays in the log; it just stops counting
    expect(shownKey()).not.toBe(key);
    for (let i = 0; i < 4; i++) { click('skip'); expect(shownKey()).not.toBe(key); }

    tab('skills');
    expect($('totals')!.textContent).toBe('1 questions, none answered yet.');
    expect(document.querySelector('[data-skill="flaw"]')!.getAttribute('data-mastery')).toBe('new');
    expect($$('trap-row')).toEqual([]);
    expect(document.querySelector('[data-tab="review"]')!.textContent).toBe('Review0');
  });

  it('reviews the misses until each is answered right', async () => {
    const doc = practiceDoc();
    doc.attempts = attempts([['f1/1', WRONG], ['a1/1', WRONG], ['f2/1', RIGHT]]);
    mock.__setDoc(DOC, doc);
    await renderPractice();
    expect(document.querySelector('[data-tab="review"]')!.textContent).toBe('Review2');
    tab('review');
    expect(shownKey()).toBe('f1/1');
    answerWith(RIGHT);
    expect(Object.values(stored().attempts).pop()).toMatchObject({ q: { val: 'f1/1' }, mode: { val: 'review' } });
    click('next');
    expect(shownKey()).toBe('a1/1');
    answerWith(WRONG);
    click('next');
    // Once through; a1/1 is still a miss.
    expect($('review-empty')!.textContent).toContain('1 still needs a right answer');
    click('review-again');
    expect(shownKey()).toBe('a1/1');
    answerWith(RIGHT);
    click('next');
    expect($('review-empty')!.textContent).toContain('Nothing to review');
  });

  it('shows a skill page with its worked example, and practises that skill from it', async () => {
    mock.__setDoc(DOC, practiceDoc());
    const { rerender } = await renderPractice({ skillId: 'flaw' });
    expect($('skill-page')!.querySelector('h2')!.textContent).toBe('Find the flaw');
    expect($('skill-description')!.querySelector('em')!.textContent).toBe('wrong');
    expect($('skill-page')!.textContent).toContain('It asks for the error.');
    expect($('skill-page')!.textContent).toContain('Find the gap first.');
    const example = $('skill-example')!;
    expect(example.querySelector('[data-testid="question"]')!.getAttribute('data-key')).toBe('ex/1');
    expect(example.querySelector('[data-testid="choice-2"]')!.getAttribute('data-state')).toBe('right');
    expect(example.querySelector('[data-testid="rationale-2"]')!.textContent).toBe('C is right.');
    expect(example.querySelector('button')).toBeNull();

    click('practise-skill');
    expect(window.location.hash).toBe(`#/d/${DOC}`);
    rerender(<Practice docId={DOC} />);
    expect($('practice-focus')!.textContent).toContain('Practising Find the flaw');
    for (let i = 0; i < 6; i++) {
      expect(['f1/1', 'f2/1', 'f3/1']).toContain(shownKey());
      click('skip');
    }
    click('practice-all');
    expect($('practice-focus')).toBeNull();
  });

  it('says so when the URL names a skill the bank does not have', async () => {
    mock.__setDoc(DOC, practiceDoc());
    await renderPractice({ skillId: 'juggling' });
    expect($('skill-missing')).toBeTruthy();
  });

  it('offers nothing to press when read-only', async () => {
    const doc = practiceDoc();
    doc.attempts = attempts([['f1/1', WRONG]]);
    mock.__setDoc(DOC, doc);
    const { unmount } = await renderPractice({ readOnly: true });
    expect($('diagnostic-offer')).toBeNull();
    for (const id of ['practice', 'diagnostic', 'review']) {
      tab(id);
      expect($('question')).toBeTruthy();
      expect(document.querySelector('[role="radio"]')).toBeNull();
      expect($('commit')).toBeNull();
      expect($('skip')).toBeNull();
    }
    unmount();

    await renderPractice({ skillId: 'flaw', readOnly: true });
    expect($('practise-skill')).toBeNull();
    expect(mock.__getDoc(DOC).attempts).toEqual(doc.attempts);
  });

  it('shows no import button on an empty read-only document', async () => {
    mock.__setDoc(DOC, createPracticeDoc('Mine'));
    await renderPractice({ readOnly: true });
    expect($('practice-no-bank')).toBeTruthy();
    expect($('import-bank')).toBeNull();
  });
});
