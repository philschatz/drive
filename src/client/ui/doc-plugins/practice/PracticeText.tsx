import { parseInline } from '../sentences/markdown';

/**
 * A bank text, read-only: paragraphs separated by a blank line, `*italic*` and
 * `**bold**`. A bank comes from a file someone imported, so nothing else is
 * interpreted — a `[link](…)` shows as its text and goes nowhere.
 */
export function PracticeText({ text, className, 'data-testid': testId }: {
  text: string;
  className?: string;
  'data-testid'?: string;
}) {
  const paragraphs = text.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
  return (
    <div className={'flex flex-col gap-2 ' + (className ?? '')} data-testid={testId}>
      {paragraphs.map((p, i) => <p key={i}><Inline text={p} /></p>)}
    </div>
  );
}

/** One line of bank text with its marks, for use inside a sentence or a button. */
export function Inline({ text }: { text: string }) {
  return (
    <>
      {parseInline(text.replace(/\s*\n\s*/g, ' ')).map((run, i) => {
        let node: preact.ComponentChildren = run.text;
        if (run.marks?.em) node = <em>{node}</em>;
        if (run.marks?.strong) node = <strong>{node}</strong>;
        return <span key={i}>{node}</span>;
      })}
    </>
  );
}
