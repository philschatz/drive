import { useRef, useState } from 'preact/hooks';
import { Button } from '@/components/ui/button';
import { docUrl } from '../../common/doc-urls';
import type { Bank, Question } from '../../../../shared/practice/logic';
import { PracticeText, Inline } from './PracticeText';

const LETTERS = 'ABCDEFGHIJ';
export const letter = (i: number): string => LETTERS[i] ?? String(i + 1);

/** `1:05` for 65,000 ms. */
export function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export const card = 'rounded-2xl border p-4 mb-3 flex flex-col gap-3';

const CHOICE = 'flex items-start gap-2 rounded-xl border p-3 text-sm w-full text-left';
const CHOICE_TONE: Record<string, string> = {
  open: '',
  selected: ' border-primary bg-secondary-container text-on-secondary-container',
  right: ' border-primary',
  wrong: ' border-error bg-error-container text-on-error-container',
  other: '',
};

/**
 * One question as it reads on the page: the text it is about, the stem, the
 * choices. With `onSelect` the choices are buttons; with `reveal` the right
 * one is marked, the learner's wrong one (`given`) too, and each carries its
 * reason. Holds no state.
 */
export function QuestionView({ bank, question, selected = null, given = null, reveal = false, onSelect }: {
  bank: Bank;
  question: Question;
  selected?: number | null;
  /** The choice the learner made; marked when it is wrong and `reveal` is on. */
  given?: number | null;
  reveal?: boolean;
  onSelect?: (choice: number) => void;
}) {
  const set = bank.sets[question.set];
  const position = set.questions.length > 1 ? `question ${set.questions.indexOf(question.key) + 1} of ${set.questions.length}` : '';
  const label = [set.section, set.source, position].filter(Boolean).join(' · ');
  return (
    <div className="flex flex-col gap-3" data-testid="question" data-key={question.key}>
      {label && <div className="text-xs text-muted-foreground" data-testid="question-label">{label}</div>}
      <PracticeText text={set.stimulus} className="text-sm leading-relaxed" data-testid="stimulus" />
      <div className="text-sm font-semibold" data-testid="stem"><Inline text={question.stem} /></div>
      <div className="flex flex-col gap-2" role={onSelect && !reveal ? 'radiogroup' : undefined}>
        {question.choices.map((choice, i) => {
          const state = reveal
            ? i === question.answer ? 'right' : i === given ? 'wrong' : 'other'
            : i === selected ? 'selected' : 'open';
          const body = (
            <>
              <span className="font-semibold w-5 shrink-0">{letter(i)}</span>
              <span className="flex-1">
                <Inline text={choice.text} />
                {reveal && choice.rationale && (
                  <span className="block mt-1 text-muted-foreground" data-testid={`rationale-${i}`}>
                    <Inline text={choice.rationale} />
                  </span>
                )}
              </span>
              {state === 'right' && <span className="material-symbols-outlined text-primary" role="img" aria-label="The right answer">check_circle</span>}
              {state === 'wrong' && <span className="material-symbols-outlined text-error" role="img" aria-label="Your answer">cancel</span>}
            </>
          );
          return onSelect && !reveal ? (
            <button
              key={i} type="button" role="radio" aria-checked={i === selected}
              data-testid={`choice-${i}`} data-state={state}
              className={CHOICE + CHOICE_TONE[state] + ' state-layer cursor-pointer'}
              onClick={() => onSelect(i)}
            >{body}</button>
          ) : (
            <div key={i} data-testid={`choice-${i}`} data-state={state} className={CHOICE + CHOICE_TONE[state]}>{body}</div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * One question being answered. The learner picks a choice and commits it;
 * with `feedback` the answer is then explained (the reasons, the trap taken,
 * the skills tested, the time against the test's pace) until they move on,
 * without it — the diagnostic — the caller simply shows the next question.
 *
 * Give it `key={question.key}`: its state is one question's, and the clock
 * starts when it mounts.
 */
export function QuestionTurn({
  docId, bank, question, feedback, canEdit, commitLabel = 'Check answer', onAnswer, onNext, onSkip, onFlag,
}: {
  docId: string;
  bank: Bank;
  question: Question;
  feedback: boolean;
  canEdit: boolean;
  commitLabel?: string;
  onAnswer: (key: string, choice: number, ms: number) => void;
  /** After feedback: on to the next question. */
  onNext?: () => void;
  /** Before answering: not this one now. */
  onSkip?: () => void;
  /** Report the question as wrong or unclear; the caller moves on. */
  onFlag?: (key: string, note: string) => void;
}) {
  const [selected, setSelected] = useState<number | null>(null);
  const [given, setGiven] = useState<{ choice: number; ms: number } | null>(null);
  const [flagging, setFlagging] = useState(false);
  const [note, setNote] = useState('');
  const startedAt = useRef(Date.now());

  const commit = () => {
    if (selected === null || given) return;
    const ms = Date.now() - startedAt.current;
    onAnswer(question.key, selected, ms);
    if (feedback) setGiven({ choice: selected, ms });
  };

  const correct = given?.choice === question.answer;
  const trap = given && !correct ? bank.trap[question.choices[given.choice].trap] : undefined;
  const skills = question.skills.map(id => bank.skill[id]).filter(Boolean);

  return (
    <div className={card} data-testid="turn">
      <QuestionView
        bank={bank} question={question}
        selected={selected} given={given?.choice ?? null} reveal={!!given}
        onSelect={canEdit && !given ? setSelected : undefined}
      />

      {canEdit && !given && (
        <div className="flex flex-wrap gap-2 justify-end">
          {onSkip && <Button variant="outline" data-testid="skip" onClick={onSkip}>Skip</Button>}
          <Button data-testid="commit" disabled={selected === null} onClick={commit}>{commitLabel}</Button>
        </div>
      )}

      {given && (
        <div className="flex flex-col gap-3 text-sm" data-testid="feedback" data-correct={String(correct)}>
          <div className={'font-semibold ' + (correct ? 'text-primary' : 'text-error')} data-testid="verdict">
            {correct ? 'Right.' : `Not ${letter(given.choice)}. The answer is ${letter(question.answer)}.`}
          </div>
          {trap && (
            <div data-testid="trap">
              <span className="font-semibold">The trap you took: {trap.name}.</span>{' '}
              <Inline text={trap.description} />
            </div>
          )}
          {skills.length > 0 && (
            <div className="flex flex-wrap items-center gap-2" data-testid="tested">
              <span className="text-muted-foreground">Tests</span>
              {skills.map(k => (
                <a
                  key={k.id} href={docUrl(docId, `skill/${encodeURIComponent(k.id)}`)}
                  className="rounded-full bg-secondary-container text-on-secondary-container px-3 py-0.5 text-xs font-semibold"
                >{k.name}</a>
              ))}
            </div>
          )}
          <div className="text-muted-foreground" data-testid="time">
            You took {clock(given.ms)}.
            {bank.secondsPerQuestion !== null && ` The test allows about ${clock(bank.secondsPerQuestion * 1000)} a question.`}
          </div>

          {flagging && onFlag ? (
            <div className="flex flex-col gap-2">
              <label className="text-muted-foreground" htmlFor="practice-flag-note">
                What is wrong with it? It will not be asked again or counted in your scores.
              </label>
              <textarea
                id="practice-flag-note" data-testid="flag-note" rows={2}
                className="rounded-md border bg-transparent p-2 text-sm"
                value={note} onInput={e => setNote((e.target as HTMLTextAreaElement).value)}
              />
              <div className="flex flex-wrap gap-2 justify-end">
                <Button variant="outline" onClick={() => setFlagging(false)}>Cancel</Button>
                <Button data-testid="flag-confirm" onClick={() => onFlag(question.key, note.trim())}>Flag it and move on</Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 justify-between">
              {onFlag
                ? <Button variant="link" className="px-0" data-testid="flag" onClick={() => setFlagging(true)}>This question is wrong or unclear</Button>
                : <span />}
              {onNext && <Button data-testid="next" onClick={onNext}>Next question</Button>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
