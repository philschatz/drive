import { useState, useEffect, useRef, useCallback, useMemo } from 'preact/hooks';
import { subscribeQuery, updateDoc, immutableString } from '../../worker-api';
import { DocumentTitleBar, type OverflowItem } from '../../common/DocumentTitleBar';
import { useDocumentHistory } from '../../common/useDocumentHistory';
import { useEditorUndoRedo } from '../../common/useUndoRedo';
import { useCanEdit } from '../../common/useCanEdit';
import { HistorySlider } from '../../common/HistorySlider';
import { useDocumentValidation } from '../../common/useDocumentValidation';
import { DocLoader } from '../../common/useDocument';
import { useConfirm } from '../../common/ConfirmSheet';
import { PillTabs, type PillTab } from '../../common/PillTabs';
import { docUrl } from '../../common/doc-urls';
import { Button } from '@/components/ui/button';
import type { PracticeAttempt, PracticeBankInfo, PracticeFlag, PracticeMode } from '../../../../shared/schemas/practice';
import {
  readBank, readProgress, bankStamp, skillStats, trapStats, totals, diagnosticState, reviewQueue, attemptId,
  type Bank,
} from '../../../../shared/practice/logic';
import { importBank, recordAttempt, flagQuestion, resetProgress } from '../../../../shared/practice/changes';
import { parseBankFile } from '../../../../shared/practice/bank-file';
import { SkillsTab, SkillPage } from './Skills';
import { PracticeTab, DiagnosticTab, ReviewTab } from './Sessions';
import { card } from './Question';

/**
 * What changes as the learner works: read by a live subscription. The engine
 * re-runs every subscription's query after every change, so the bank — a few
 * hundred kilobytes that change only on import — is deliberately NOT in it.
 */
const LOG_QUERY =
  '{ name: (.name // "Practice"), bank: (.bank // {}), attempts: (.attempts // {}), flagged: (.flagged // {}) }';

/** The bank: read once, and again only when `bank` in the log subscription says it was replaced. */
const BANK_QUERY =
  '{ bank: (.bank // {}), skills: (.skills // {}), traps: (.traps // {}), sets: (.sets // {}) }';

function readText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

export function Practice({ docId, skillId, readOnly }: {
  docId?: string;
  /** The skill page to show, from the URL (`skill/<id>`). */
  skillId?: string;
  readOnly?: boolean;
}) {
  const [name, setName] = useState('Practice');
  /** null until the document has been read. */
  const [info, setInfo] = useState<PracticeBankInfo | null>(null);
  const [attempts, setAttempts] = useState<Record<string, PracticeAttempt>>({});
  const [flagged, setFlagged] = useState<Record<string, PracticeFlag>>({});
  const [loaded, setLoaded] = useState<{ stamp: string; bank: Bank } | null>(null);
  const [userTab, setUserTab] = useState<string | null>(null);
  /** The one skill being practised, when the learner asked for that. */
  const [focus, setFocus] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[] | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const history = useDocumentHistory(docId!);
  const { undo, redo, canUndo, canRedo, onHeads } = useEditorUndoRedo(docId!, history);
  const validationErrors = useDocumentValidation(docId);
  const { canEdit, canEditRef, noAccess } = useCanEdit(docId, readOnly, history);
  const { confirm, confirmSheet } = useConfirm();

  useEffect(() => {
    if (!docId) return;
    let mounted = true;
    const unsubscribe = subscribeQuery(docId, LOG_QUERY, (result, heads) => {
      if (!mounted || !result) return;
      setInfo(result.bank || {});
      setAttempts(result.attempts || {});
      setFlagged(result.flagged || {});
      if (result.name) {
        setName(result.name);
        document.title = result.name + ' - Practice';
      }
      onHeads(heads);
    });
    return () => { mounted = false; unsubscribe(); };
  }, [docId]);

  // The bank, read once per bank: subscribe, take the result that is the bank
  // the log names, let go. Not simply the first result: the engine answers a
  // new subscription from its cache of this query's last result before it
  // runs the query, and after an import that is the bank just replaced.
  // (A subscription rather than queryDoc so that the history slider, which
  // re-runs subscriptions at the version on screen, gets that version's bank.)
  const stamp = info ? bankStamp(info) : null;
  useEffect(() => {
    if (!docId || stamp === null) return;
    let wanted = true;
    let stop: (() => void) | null = null;
    const release = () => { const s = stop; stop = null; s?.(); };
    stop = subscribeQuery(docId, BANK_QUERY, result => {
      if (!wanted || !result || bankStamp(result.bank) !== stamp) return;
      wanted = false;
      setLoaded({ stamp, bank: readBank(result) });
      queueMicrotask(release); // not inside the push that may still be setting `stop`
    }, undefined, { peek: true });
    return () => { wanted = false; release(); };
  }, [docId, stamp]);

  const bank = loaded && loaded.stamp === stamp ? loaded.bank : null;
  const progress = useMemo(() => (bank ? readProgress(bank, attempts, flagged) : null), [bank, attempts, flagged]);
  const stats = useMemo(() => (progress ? skillStats(progress) : {}), [progress]);
  const traps = useMemo(() => (progress ? trapStats(progress) : []), [progress]);
  const sums = useMemo(() => (progress ? totals(progress) : null), [progress]);
  const diagnostic = useMemo(() => (progress ? diagnosticState(progress) : null), [progress]);
  const misses = useMemo(() => (progress ? reviewQueue(progress).length : 0), [progress]);

  // ------------------------------------------------------------------
  // Mutations: the standalone change functions of shared/practice/changes.ts,
  // with the time and the id computed here and passed in.
  // ------------------------------------------------------------------

  const answer = useCallback((mode: PracticeMode) => (key: string, choice: number, ms: number) => {
    if (!canEditRef.current || !docId) return;
    const at = Date.now();
    updateDoc(docId, recordAttempt, immutableString, attemptId(at, Math.random().toString(36).slice(2)), key, choice, at, mode, ms);
  }, [docId]);
  const answerPractice = useMemo(() => answer('practice'), [answer]);
  const answerDiagnostic = useMemo(() => answer('diagnostic'), [answer]);
  const answerReview = useMemo(() => answer('review'), [answer]);

  const flag = useCallback((key: string, note: string) => {
    if (!canEditRef.current || !docId) return;
    updateDoc(docId, flagQuestion, key, Date.now(), note);
  }, [docId]);

  const onFile = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = ''; // so choosing the same file again fires a change
    if (!file || !canEditRef.current || !docId) return;
    const result = parseBankFile(await readText(file));
    if (!result.ok) { setProblems(result.problems); return; }
    setProblems(null);
    if (bank && bank.keys.length > 0) {
      const ok = await confirm({
        title: 'Replace the question bank?',
        body: `“${result.title || file.name}” has ${result.questions} questions. Your answers are kept, and count wherever the new bank still has the question.`,
        confirmLabel: 'Replace the bank',
        confirmIcon: 'upload_file',
      });
      if (!ok) return;
    }
    await updateDoc(docId, importBank, immutableString, result.file, Date.now());
  };

  const reset = async () => {
    if (!canEditRef.current || !docId) return;
    const ok = await confirm({
      title: 'Reset your progress?',
      body: 'Every answer and every flag in this document is forgotten. The questions stay.',
      confirmLabel: 'Forget my answers',
      confirmIcon: 'restart_alt',
      destructive: true,
    });
    if (ok) updateDoc(docId, resetProgress);
  };

  const rename = (value: string) => {
    if (!docId || !canEdit) return;
    const newName = value.trim() || 'Practice';
    setName(newName);
    updateDoc(docId, (d, name) => { d.name = name; }, newName);
    document.title = newName + ' - Practice';
  };

  // ------------------------------------------------------------------
  // Derived view state
  // ------------------------------------------------------------------

  const remaining = diagnostic ? diagnostic.plan.length - Object.keys(diagnostic.answered).length : 0;
  const tabs: PillTab[] = [
    { id: 'skills', label: 'Skills' },
    { id: 'practice', label: 'Practice' },
    ...(diagnostic && diagnostic.plan.length > 0 ? [{ id: 'diagnostic', label: 'Diagnostic', ...(remaining > 0 ? { count: remaining } : {}) }] : []),
    { id: 'review', label: 'Review', count: misses },
  ];
  const activeTab = userTab && tabs.some(t => t.id === userTab) ? userTab : 'skills';

  const practise = (skill: string | null) => {
    setFocus(skill);
    setUserTab('practice');
    if (docId && skillId !== undefined) window.location.hash = docUrl(docId);
  };

  const overflow: OverflowItem[] = [
    { icon: 'upload_file', label: 'Import question bank', onSelect: () => fileInput.current?.click(), disabled: !canEdit },
    { icon: 'restart_alt', label: 'Reset progress', onSelect: reset, disabled: !canEdit || (Object.keys(attempts).length === 0 && Object.keys(flagged).length === 0) },
  ];

  const skill = bank && skillId !== undefined ? bank.skill[skillId] : undefined;

  return (
    <DocLoader docId={docId}>
      <>
        <DocumentTitleBar
          icon="quiz"
          title={name}
          titleEditable={canEdit}
          onRename={rename}
          docId={docId}
          onToggleHistory={history.toggleHistory}
          historyActive={history.active}
          onUndo={canEdit ? undo : undefined}
          onRedo={canEdit ? redo : undefined}
          canUndo={canUndo}
          canRedo={canRedo}
          hasValidationErrors={validationErrors.length > 0}
          sourcePath={skillId !== undefined ? ['skills', skillId] : undefined}
          overflow={overflow}
        />
        <HistorySlider history={history} />
        <input
          ref={fileInput} type="file" accept=".json,application/json" className="hidden"
          data-testid="bank-file" onChange={onFile}
        />
        <div
          className="max-w-screen-md mx-auto w-full px-2 sm:px-4 pb-28"
          style={noAccess ? { opacity: 0.4, pointerEvents: 'none' } : undefined}
        >
          {problems && (
            <div className={card + ' border-error mt-2'} role="alert" data-testid="import-problems">
              <div className="text-sm">
                <div className="font-semibold">That file was not imported.</div>
                <ul className="list-disc pl-5 mt-1 text-muted-foreground">
                  {problems.map((p, i) => <li key={i}>{p}</li>)}
                </ul>
              </div>
              <div className="flex justify-end">
                <Button variant="outline" onClick={() => setProblems(null)}>Dismiss</Button>
              </div>
            </div>
          )}

          {!bank || !progress || !sums || !diagnostic ? null : bank.keys.length === 0 ? (
            <div className={card + ' mt-4'} data-testid="practice-no-bank">
              <div className="text-sm">
                <div className="font-semibold">No questions yet</div>
                <div className="text-muted-foreground mt-1">
                  A practice document holds a bank of questions, each tagged with the skills it tests, and the record
                  of your answers. Import a question bank (a .json file) to start.
                </div>
              </div>
              {canEdit && (
                <div className="flex justify-end">
                  <Button data-testid="import-bank" onClick={() => fileInput.current?.click()}>Import question bank</Button>
                </div>
              )}
            </div>
          ) : skillId !== undefined ? (
            skill ? (
              <SkillPage
                docId={docId!} bank={bank} skill={skill} stat={stats[skill.id]} canEdit={canEdit}
                onPractise={() => practise(skill.id)}
              />
            ) : (
              <div className="py-8 text-center text-sm text-muted-foreground" data-testid="skill-missing">
                <p>This bank has no such skill.</p>
                <a href={docUrl(docId!)} className="text-primary underline">Back to the skills</a>
              </div>
            )
          ) : (
            <>
              <PillTabs tabs={tabs} active={activeTab} onSelect={setUserTab} data-testid="practice-tabs" />
              {activeTab === 'skills' && (
                <SkillsTab
                  docId={docId!} bank={bank} stats={stats} traps={traps} totals={sums}
                  diagnostic={canEdit ? remaining : 0}
                  onStartDiagnostic={() => setUserTab('diagnostic')}
                />
              )}
              {activeTab === 'practice' && (
                <PracticeTab
                  docId={docId!} progress={progress} skill={focus} canEdit={canEdit}
                  onClearSkill={() => setFocus(null)} onAnswer={answerPractice} onFlag={flag}
                />
              )}
              {activeTab === 'diagnostic' && (
                <DiagnosticTab
                  docId={docId!} progress={progress} state={diagnostic} canEdit={canEdit}
                  onAnswer={answerDiagnostic} onPractise={() => practise(null)}
                />
              )}
              {activeTab === 'review' && (
                <ReviewTab docId={docId!} progress={progress} canEdit={canEdit} onAnswer={answerReview} onFlag={flag} />
              )}
            </>
          )}
        </div>
        {confirmSheet}
      </>
    </DocLoader>
  );
}
