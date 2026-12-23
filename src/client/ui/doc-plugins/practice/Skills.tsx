import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { docUrl } from '../../common/doc-urls';
import {
  skillGroups,
  type Bank, type Mastery, type Skill, type SkillStat, type Totals, type TrapStat,
} from '../../../../shared/practice/logic';
import { PracticeText, Inline } from './PracticeText';
import { QuestionView, card } from './Question';

const MASTERY_LABEL: Record<Mastery, string> = {
  new: 'Not tried',
  learning: 'Learning',
  practising: 'Practising',
  strong: 'Strong',
};

/** A part of the test, and the traps section: primary-coloured, like a Material list section. */
const SECTION = 'md-title-medium text-primary px-3 pt-4 pb-1';
/** Within a part: the app's list-subheader style (Counters' sections, the Timeline's "Undated"). */
const SUBHEAD = 'text-xs font-semibold uppercase tracking-wide text-muted-foreground px-3 pt-3 pb-1';

const record = (s: SkillStat): string =>
  s.answers === 0 ? `${s.available} question${s.available === 1 ? '' : 's'}` : `${s.correct} of ${s.answers} right`;

function SkillRow({ docId, skill, stat }: { docId: string; skill: Skill; stat: SkillStat }) {
  return (
    <a
      href={docUrl(docId, `skill/${encodeURIComponent(skill.id)}`)}
      className="flex items-center gap-3 rounded-xl px-3 py-2 state-layer"
      data-testid="skill-row" data-skill={skill.id} data-mastery={stat.mastery}
    >
      <div className="flex-1 min-w-0">
        <div className="text-sm font-semibold truncate">{skill.name}</div>
        <div className="text-xs text-muted-foreground">{MASTERY_LABEL[stat.mastery]} · {record(stat)}</div>
      </div>
      <Progress
        value={stat.answers === 0 ? 0 : Math.round(stat.score * 100)}
        className="w-24 shrink-0" aria-label={`${skill.name}: ${MASTERY_LABEL[stat.mastery]}`}
      />
      <span className="material-symbols-outlined text-muted-foreground" aria-hidden="true">chevron_right</span>
    </a>
  );
}

/**
 * Every skill of the bank with how well the learner knows it, and the wrong
 * answers that keep working on them. Opens here: before anything is answered
 * it is the list of what there is to learn.
 */
export function SkillsTab({ docId, bank, stats, traps, totals, diagnostic, onStartDiagnostic }: {
  docId: string;
  bank: Bank;
  stats: Record<string, SkillStat>;
  traps: TrapStat[];
  totals: Totals;
  /** Questions of the diagnostic still unanswered; 0 when it is done or there is none. */
  diagnostic: number;
  onStartDiagnostic: () => void;
}) {
  return (
    <div data-testid="skills-tab">
      {diagnostic > 0 && (
        <div className={card} data-testid="diagnostic-offer">
          <div className="text-sm">
            <div className="font-semibold">Start with the diagnostic</div>
            <div className="text-muted-foreground mt-1">
              {diagnostic} question{diagnostic === 1 ? '' : 's'} across the kinds of question in this bank, with no
              feedback until the end. It shows where to spend your practice.
            </div>
          </div>
          <div className="flex justify-end">
            <Button data-testid="start-diagnostic" onClick={onStartDiagnostic}>Go to the diagnostic</Button>
          </div>
        </div>
      )}

      <p className="text-sm text-muted-foreground px-3 py-1" data-testid="totals">
        {totals.answers === 0
          ? `${totals.available} questions, none answered yet.`
          : `${totals.correct} of ${totals.answers} answers right · ${totals.questions} of ${totals.available} questions seen`}
      </p>

      {skillGroups(bank).map((group, i) => (
        <section key={group.section} className={'mb-4' + (i > 0 ? ' border-t' : '')} data-testid="skill-group">
          <h2 className={SECTION}>{group.section}</h2>
          {group.tasks.length > 0 && <h3 className={SUBHEAD}>What the question asks for</h3>}
          {group.tasks.map(k => <SkillRow key={k.id} docId={docId} skill={k} stat={stats[k.id]} />)}
          {group.patterns.length > 0 && <h3 className={SUBHEAD}>The reasoning underneath</h3>}
          {group.patterns.map(k => <SkillRow key={k.id} docId={docId} skill={k} stat={stats[k.id]} />)}
        </section>
      ))}

      {bank.traps.length > 0 && (
        <section className="mb-4 border-t" data-testid="traps">
          <h2 className={SECTION}>Wrong answers you fall for</h2>
          {traps.every(t => t.fell === 0) ? (
            <p className="text-sm text-muted-foreground px-3 py-2">
              Every wrong choice is wrong for a reason, and the reasons repeat. The ones that catch you will be listed here.
            </p>
          ) : traps.filter(t => t.fell > 0).map(t => (
            <div key={t.trap.id} className="px-3 py-2" data-testid="trap-row" data-trap={t.trap.id}>
              <div className="text-sm font-semibold">{t.trap.name}</div>
              <div className="text-xs text-muted-foreground">
                Took it {t.fell} time{t.fell === 1 ? '' : 's'} in {t.met} question{t.met === 1 ? '' : 's'} that set it
              </div>
              <div className="text-sm mt-1"><Inline text={t.trap.description} /></div>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

/** One skill: what it is, how to spot it, how to go about it, one worked example. */
export function SkillPage({ docId, bank, skill, stat, canEdit, onPractise }: {
  docId: string;
  bank: Bank;
  skill: Skill;
  stat: SkillStat;
  canEdit: boolean;
  onPractise: () => void;
}) {
  const example = skill.example ? bank.question[skill.example] : undefined;
  return (
    <div className="py-2" data-testid="skill-page" data-skill={skill.id}>
      <a href={docUrl(docId)} className="inline-flex items-center gap-1 text-sm text-primary py-2" data-testid="skill-back">
        <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 18 }}>arrow_back</span>
        All skills
      </a>
      <h2 className="md-title-large">{skill.name}</h2>
      <div className="text-xs text-muted-foreground mb-3">
        {skill.section} · {MASTERY_LABEL[stat.mastery]} · {record(stat)}
      </div>

      <PracticeText text={skill.description} className="text-sm leading-relaxed mb-4" data-testid="skill-description" />
      {skill.looksLike && (
        <section className="mb-4">
          <h3 className="text-sm font-semibold mb-1">How to spot it</h3>
          <PracticeText text={skill.looksLike} className="text-sm leading-relaxed" />
        </section>
      )}
      {skill.method && (
        <section className="mb-4">
          <h3 className="text-sm font-semibold mb-1">How to go about it</h3>
          <PracticeText text={skill.method} className="text-sm leading-relaxed" />
        </section>
      )}

      {canEdit && stat.available > 0 && (
        <div className="flex justify-end mb-4">
          <Button data-testid="practise-skill" onClick={onPractise}>Practise this</Button>
        </div>
      )}

      {example && (
        <section data-testid="skill-example">
          <h3 className="text-sm font-semibold mb-2">A worked example</h3>
          <div className={card}><QuestionView bank={bank} question={example} reveal /></div>
        </section>
      )}
    </div>
  );
}
