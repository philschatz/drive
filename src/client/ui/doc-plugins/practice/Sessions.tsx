/**
 * The three ways of being asked questions: practice (what to ask is worked out
 * from the scores), the diagnostic (a fixed run, no feedback until the end)
 * and review (the questions last answered wrong).
 *
 * Each holds only what the log cannot say: which question is on screen while
 * its explanation is being read, and which ones were already offered in this
 * sitting. Everything else is derived from the log on every render, so a
 * reload, or the same document on another device, carries on where it was.
 */
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import {
  nextQuestion, reviewQueue,
  type DiagnosticState, type NextQuestion, type Progress as LearnerProgress,
} from '../../../../shared/practice/logic';
import { QuestionTurn, QuestionView, card, letter } from './Question';
import { Inline } from './PracticeText';

type AnswerFn = (key: string, choice: number, ms: number) => void;
type FlagFn = (key: string, note: string) => void;

const WHY: Record<NextQuestion['why'], string> = {
  new: '',
  continue: '',
  retry: 'You missed this one last time.',
  again: 'You have answered every question here. This is the one from longest ago.',
};

export function PracticeTab({ docId, progress, skill, canEdit, onClearSkill, onAnswer, onFlag }: {
  docId: string;
  progress: LearnerProgress;
  /** Practise this skill only. */
  skill: string | null;
  canEdit: boolean;
  onClearSkill: () => void;
  onAnswer: AnswerFn;
  onFlag: FlagFn;
}) {
  const { bank } = progress;
  /** Offered in this sitting — answered, skipped or flagged — so not offered again straight away. */
  const [asked, setAsked] = useState<string[]>([]);
  /** undefined: not picked yet. null: nothing to ask. */
  const [current, setCurrent] = useState<NextQuestion | null | undefined>(undefined);
  const progressRef = useRef(progress);
  progressRef.current = progress;

  const pick = useCallback((offered: string[]) => {
    const p = progressRef.current;
    let next = nextQuestion(p, { seed: p.log.length + offered.length, skill: skill ?? undefined, skip: offered });
    if (!next && offered.length > 0) {
      // Everything has been offered once: go round again.
      offered = [];
      next = nextQuestion(p, { seed: p.log.length, skill: skill ?? undefined });
    }
    setAsked(offered);
    setCurrent(next);
  }, [skill]);

  // A new bank or a new focus starts the sitting over.
  useEffect(() => { pick([]); }, [bank, pick]);

  if (current === undefined) return null;
  const focus = skill ? bank.skill[skill] : undefined;
  const question = current ? bank.question[current.key] : undefined;
  const moveOn = () => pick(current ? [...asked, current.key] : asked);

  return (
    <div data-testid="practice-tab">
      {focus && (
        <div className="flex flex-wrap items-center gap-x-2 text-sm px-1 pb-2" data-testid="practice-focus">
          <span>Practising <strong>{focus.name}</strong></span>
          <Button variant="link" className="px-0" data-testid="practice-all" onClick={onClearSkill}>Practise everything</Button>
        </div>
      )}
      {!question ? (
        <p className="text-sm text-muted-foreground py-4" data-testid="practice-empty">
          {focus ? 'This skill has no questions to ask.' : 'This bank has no questions to ask.'}
        </p>
      ) : (
        <>
          {current && WHY[current.why] && (
            <div className="text-xs text-muted-foreground px-1 pb-2" data-testid="practice-why">{WHY[current.why]}</div>
          )}
          <QuestionTurn
            key={question.key}
            docId={docId} bank={bank} question={question} feedback canEdit={canEdit}
            onAnswer={onAnswer}
            onNext={moveOn}
            onSkip={moveOn}
            onFlag={(key, note) => { onFlag(key, note); moveOn(); }}
          />
        </>
      )}
    </div>
  );
}

export function DiagnosticTab({ docId, progress, state, canEdit, onAnswer, onPractise }: {
  docId: string;
  progress: LearnerProgress;
  state: DiagnosticState;
  canEdit: boolean;
  onAnswer: AnswerFn;
  onPractise: () => void;
}) {
  const { bank } = progress;
  /** Answered, and waiting for the log to say so: the question is not shown twice. */
  const [sent, setSent] = useState<string | null>(null);
  const total = state.plan.length;
  const done = Object.keys(state.answered).length;

  if (total === 0) {
    return <p className="text-sm text-muted-foreground py-4" data-testid="diagnostic-empty">This bank has no diagnostic.</p>;
  }

  if (!state.done) {
    const question = state.next ? bank.question[state.next] : undefined;
    return (
      <div data-testid="diagnostic-tab">
        <div className="px-1 pb-3">
          <div className="text-sm" data-testid="diagnostic-progress">Question {Math.min(done + 1, total)} of {total}</div>
          <Progress value={Math.round((done / total) * 100)} className="mt-1" aria-label="Diagnostic progress" />
          <div className="text-xs text-muted-foreground mt-2">
            No feedback until the end. Answer every question, guessing where you must, as you would on the day.
          </div>
        </div>
        {question && sent !== question.key && (
          <QuestionTurn
            key={question.key}
            docId={docId} bank={bank} question={question} feedback={false} canEdit={canEdit}
            commitLabel={done + 1 === total ? 'Finish' : 'Next'}
            onAnswer={(key, choice, ms) => { setSent(key); onAnswer(key, choice, ms); }}
          />
        )}
      </div>
    );
  }

  const right = state.plan.filter(key => state.answered[key].correct).length;
  return (
    <div data-testid="diagnostic-results">
      <div className={card}>
        <div className="text-sm">
          <div className="font-semibold" data-testid="diagnostic-score">You got {right} of {total}.</div>
          <div className="text-muted-foreground mt-1">
            Each question below opens to its explanation. Practice now leans toward the kinds you missed.
          </div>
        </div>
        {canEdit && (
          <div className="flex justify-end">
            <Button data-testid="diagnostic-practise" onClick={onPractise}>Start practising</Button>
          </div>
        )}
      </div>
      {state.plan.map(key => {
        const question = bank.question[key];
        const answer = state.answered[key];
        const names = question.skills.map(id => bank.skill[id]?.name).filter(Boolean).join(' · ');
        return (
          <details key={key} className="rounded-2xl border mb-2" data-testid="diagnostic-row" data-key={key} data-correct={String(answer.correct)}>
            <summary className="flex items-center gap-2 p-3 text-sm cursor-pointer list-none">
              <span
                className={'material-symbols-outlined ' + (answer.correct ? 'text-primary' : 'text-error')}
                role="img" aria-label={answer.correct ? 'Right' : 'Wrong'}
              >{answer.correct ? 'check_circle' : 'cancel'}</span>
              <span className="flex-1 min-w-0">
                <span className="block font-semibold truncate">{names || key}</span>
                <span className="block text-xs text-muted-foreground truncate">
                  {answer.correct ? `You answered ${letter(answer.choice)}` : `You answered ${letter(answer.choice)}; the answer is ${letter(question.answer)}`}
                  {' · '}<Inline text={question.stem} />
                </span>
              </span>
              <span className="material-symbols-outlined text-muted-foreground" aria-hidden="true">expand_more</span>
            </summary>
            <div className="p-3 pt-0">
              <QuestionView bank={bank} question={question} given={answer.choice} reveal />
            </div>
          </details>
        );
      })}
    </div>
  );
}

export function ReviewTab({ docId, progress, canEdit, onAnswer, onFlag }: {
  docId: string;
  progress: LearnerProgress;
  canEdit: boolean;
  onAnswer: AnswerFn;
  onFlag: FlagFn;
}) {
  const { bank } = progress;
  const [asked, setAsked] = useState<string[]>([]);
  /** undefined: not picked yet. null: nothing left this round. */
  const [current, setCurrent] = useState<string | null | undefined>(undefined);
  const progressRef = useRef(progress);
  progressRef.current = progress;

  const pick = useCallback((offered: string[]) => {
    const next = reviewQueue(progressRef.current).find(item => !offered.includes(item.key));
    setAsked(offered);
    setCurrent(next ? next.key : null);
  }, []);

  useEffect(() => { pick([]); }, [bank, pick]);

  if (current === undefined) return null;
  const question = current ? bank.question[current] : undefined;
  const left = reviewQueue(progress).length;
  const moveOn = () => pick(current ? [...asked, current] : asked);

  if (!question) {
    return (
      <div className="py-4" data-testid="review-empty">
        {left === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nothing to review: every question you have answered, you last answered right.
          </p>
        ) : (
          <div className={card}>
            <div className="text-sm">
              That is every miss once through. {left} still {left === 1 ? 'needs' : 'need'} a right answer.
            </div>
            <div className="flex justify-end">
              <Button data-testid="review-again" onClick={() => pick([])}>Go round again</Button>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div data-testid="review-tab">
      <div className="text-xs text-muted-foreground px-1 pb-2" data-testid="review-count">
        {left} question{left === 1 ? '' : 's'} last answered wrong. A right answer here takes one off the list.
      </div>
      <QuestionTurn
        key={question.key}
        docId={docId} bank={bank} question={question} feedback canEdit={canEdit}
        onAnswer={onAnswer}
        onNext={moveOn}
        onSkip={moveOn}
        onFlag={(key, note) => { onFlag(key, note); moveOn(); }}
      />
    </div>
  );
}
