/**
 * The cards on the Prompts and Pin down tabs: a photo moment to write up and
 * an empty stretch of life to fill (each with the chapters you were in then),
 * a stretch with nowhere to live yet, a chapter short of memories, and one
 * before/after question at a time.
 */
import { Button } from '@/components/ui/button';
import type { TimelineDocument, TimelinePrompt, Rel } from '../../../../shared/schemas/timeline';
import type { Question } from '../../../../shared/timeline/planner';
import type { Gap } from '../../../../shared/timeline/planner';
import { isPeriod, type Conflict } from '../../../../shared/timeline/order';
import type { ChapterGap } from '../../../../shared/timeline/chapters';
import { formatFuzzy, formatDayRange, formatPartial, partialOf, fromDay, parsePartial } from '../../../../shared/timeline/fuzzy-date';
import { Thumb } from './Thumb';
import { mapUrl, geoText } from './map-link';

const card = 'rounded-2xl border p-4 mb-3 flex flex-col gap-3';

export function PromptCard({ docId, promptKey, prompt, birth, canEdit, onWrite, onSkip, backThen = [] }: {
  docId?: string;
  promptKey: string;
  prompt: TimelinePrompt;
  birth?: string;
  canEdit: boolean;
  /** The chapters under way during the moment: memory cues. */
  backThen?: ChapterChip[];
  onWrite: (key: string) => void;
  onSkip: (key: string) => void;
}) {
  const photos = Object.keys(prompt.links ?? {});
  const cover = prompt.cover ?? photos[0];
  const href = cover ? prompt.links?.[cover]?.href : undefined;
  // The moment's other photos the prompt carries; "+N more" counts the rest.
  const others = photos.filter(id => id !== cover);
  const extra = (prompt.count ?? photos.length) - (cover ? 1 : 0) - others.length;
  const people = Object.values(prompt.participants ?? {}).map(x => x.name).filter((n): n is string => !!n);
  const map = mapUrl(prompt.coordinates);
  const place = prompt.location || (map ? geoText(prompt.coordinates) : '');
  return (
    <div className={card} data-testid="timeline-prompt" data-key={promptKey}>
      <div className="flex gap-3 items-start">
        {cover && (
          href
            ? <a href={href} target="_blank" rel="noopener noreferrer" title="Open the photo"><Thumb docId={docId} photoId={cover} size={96} /></a>
            : <Thumb docId={docId} photoId={cover} size={96} />
        )}
        <div className="flex-1 text-sm">
          <div className="font-semibold">
            {formatFuzzy(prompt.when, birth)}{prompt.until ? ` – ${formatFuzzy(prompt.until, birth)}` : ''}
          </div>
          {place && (map
            ? (
              <a href={map} target="_blank" rel="noopener noreferrer" title="Show on a map" data-testid="prompt-map"
                className="text-muted-foreground inline-flex items-center gap-1 underline decoration-dotted underline-offset-2">
                <span aria-hidden="true" className="material-symbols-outlined text-[16px] leading-none">map</span>
                {place}
              </a>
            )
            : <div className="text-muted-foreground">{place}</div>)}
          {people.length > 0 && <div className="text-muted-foreground" data-testid="prompt-people">With {people.join(', ')}</div>}
          {extra > 0 && <div className="text-muted-foreground">+{extra} more photo{extra === 1 ? '' : 's'}</div>}
          <div className="mt-1">What was happening here?</div>
        </div>
      </div>
      {/* The card's full width, not the column beside the thumbnail: three chapters at once is ordinary. */}
      <BackThen chips={backThen} testId="prompt-chapter" className="text-sm" />
      {others.length > 0 && (
        <div className="flex gap-2 overflow-x-auto" data-testid="prompt-photos">
          {others.map(id => {
            const h = prompt.links?.[id]?.href;
            return h
              ? <a key={id} href={h} target="_blank" rel="noopener noreferrer" title="Open the photo" className="shrink-0"><Thumb docId={docId} photoId={id} size={56} /></a>
              : <Thumb key={id} docId={docId} photoId={id} size={56} className="shrink-0" />;
          })}
        </div>
      )}
      {canEdit && (
        <div className="flex gap-2 justify-end">
          <Button variant="outline" data-testid="prompt-skip" onClick={() => onSkip(promptKey)}>Skip</Button>
          <Button data-testid="prompt-write" onClick={() => onWrite(promptKey)}>Write entry</Button>
        </div>
      )}
    </div>
  );
}

/** A chapter as a small coloured label. */
export interface ChapterChip { uid: string; title: string; color?: string; icon: string }

/** The chapters under way at a card's time, as memory cues. Nothing when there are none. */
function BackThen({ chips, testId, className = '' }: { chips: ChapterChip[]; testId: string; className?: string }) {
  if (!chips.length) return null;
  return (
    // One wrapping row with the label as its first item: the label stays centred on the
    // first line of chips however many lines follow. (Baseline alignment sits it too low —
    // the icon font sets a chip's baseline.)
    <div className={`flex flex-wrap items-center gap-1 text-muted-foreground ${className}`}>
      <span className="mr-1">Back then:</span>
      {chips.map(c => (
        <span key={c.uid} data-testid={testId} className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs">
          <span aria-hidden="true" className="material-symbols-outlined text-sm" style={c.color ? { color: c.color } : undefined}>{c.icon}</span>
          {c.title}
        </span>
      ))}
    </div>
  );
}

export function GapCard({ gap, birth, canEdit, onAdd, onNothing, backThen = [] }: {
  gap: Gap;
  birth?: string;
  canEdit: boolean;
  /** The chapters under way in the middle of the gap: memory cues. */
  backThen?: ChapterChip[];
  onAdd: (gap: Gap) => void;
  onNothing: (gap: Gap) => void;
}) {
  const b = birth ? parsePartial(birth) : null;
  const lo = fromDay(gap.lo);
  const hi = fromDay(gap.hi);
  const ages = b ? ` — you were ${Math.max(0, lo.year - b.first.year)} to ${hi.year - b.first.year}` : '';
  return (
    <div className={card} data-testid="timeline-gap-card">
      <div className="text-sm">
        {/* Month precision: a gap's ends are best guesses, not known days. */}
        <div className="font-semibold">Nothing between {formatPartial(partialOf(gap.lo, 'month'))} and {formatPartial(partialOf(gap.hi, 'month'))} yet{ages}.</div>
        <div className="mt-1">What do you remember from around {fromDay(Math.floor((gap.lo + gap.hi) / 2)).year}?</div>
        <BackThen chips={backThen} testId="gap-chapter" className="mt-2" />
      </div>
      {canEdit && (
        <div className="flex gap-2 justify-end">
          <Button variant="outline" data-testid="gap-nothing" onClick={() => onNothing(gap)}>Nothing comes to mind</Button>
          <Button data-testid="gap-add" onClick={() => onAdd(gap)}>Add a memory</Button>
        </div>
      )}
    </div>
  );
}

/**
 * Somewhere you must have lived: a stretch no Place chapter covers. With no
 * places at all (`gap` null), the invitation to start with them.
 */
export function PlaceGapCard({ gap, birth, canEdit, onAdd, onSkip }: {
  gap: ChapterGap | null;
  birth?: string;
  canEdit: boolean;
  onAdd: (gap: ChapterGap | null) => void;
  onSkip: (gap: ChapterGap) => void;
}) {
  const b = birth ? parsePartial(birth) : null;
  const ages = gap && b
    ? ` — you were ${Math.max(0, fromDay(gap.lo).year - b.first.year)} to ${fromDay(gap.hi).year - b.first.year}` : '';
  return (
    <div className={card} data-testid="timeline-place-gap">
      <div className="flex gap-3 items-start text-sm">
        <span aria-hidden="true" className="material-symbols-outlined">home</span>
        <div className="flex-1">
          {gap ? (
            <div className="font-semibold">
              Where were you living between {formatPartial(partialOf(gap.lo, 'month'))} and {formatPartial(partialOf(gap.hi, 'month'))}{ages}?
            </div>
          ) : (<>
            <div className="font-semibold">Where have you lived?</div>
            <div className="mt-1">Add each place as a chapter — they become the backbone of your timeline, and every memory has somewhere to sit.</div>
          </>)}
        </div>
      </div>
      {canEdit && (
        <div className="flex gap-2 justify-end">
          {gap && <Button variant="outline" data-testid="place-gap-skip" onClick={() => onSkip(gap)}>Skip</Button>}
          <Button data-testid="place-gap-add" onClick={() => onAdd(gap)}>Add a place</Button>
        </div>
      )}
    </div>
  );
}

/** A chapter short of memories, asking for one. */
export function ChapterCard({ chip, dates, memories, question, canEdit, onAdd, onLater }: {
  chip: ChapterChip;
  dates: string;
  memories: number;
  question: string;
  canEdit: boolean;
  onAdd: (uid: string) => void;
  onLater: (uid: string) => void;
}) {
  return (
    <div className={card} data-testid="timeline-chapter-card" data-chapter={chip.uid}>
      <div className="flex gap-3 items-start text-sm">
        <span aria-hidden="true" className="material-symbols-outlined" style={chip.color ? { color: chip.color } : undefined}>{chip.icon}</span>
        <div className="flex-1">
          <div className="font-semibold">{chip.title}</div>
          <div className="text-muted-foreground">{dates} · {memories === 0 ? 'no memories yet' : `${memories} ${memories === 1 ? 'memory' : 'memories'}`}</div>
          <div className="mt-1">{question}</div>
        </div>
      </div>
      {canEdit && (
        <div className="flex gap-2 justify-end">
          <Button variant="outline" data-testid="chapter-card-later" onClick={() => onLater(chip.uid)}>Not now</Button>
          <Button data-testid="chapter-card-add" onClick={() => onAdd(chip.uid)}>Add a memory</Button>
        </div>
      )}
    </div>
  );
}

const REL_LABELS: Record<Rel, string> = {
  before: 'Before', after: 'After', during: 'During it', near: 'About the same time', unsure: 'Not sure',
};

export function PinDownCard({ question, doc, birth, canEdit, onAnswer, onPivot, onSkip, onSettle }: {
  question: Question | null;
  doc: Pick<TimelineDocument, 'events'>;
  birth?: string;
  canEdit: boolean;
  onAnswer: (q: Question & { kind: 'anchor' }, rel: Rel) => void;
  onPivot: (q: Question & { kind: 'pivot' }, answer: 'before' | 'after') => void;
  onSkip: (q: Question) => void;
  onSettle: (uid: string) => void;
}) {
  if (!question) {
    return (
      <p className="text-sm text-muted-foreground py-4" data-testid="pin-done">
        Every date is pinned down as well as it needs to be. Recent years ask for more precision than early ones.
      </p>
    );
  }
  const me = doc.events[question.uid];
  const verb = question.end === 'end' ? 'end' : isPeriod(me) ? 'begin' : 'happen';
  const now = formatDayRange(question.range.lo, question.range.hi);
  let text: string;
  if (question.kind === 'anchor') {
    const a = doc.events[question.anchor];
    const aDate = formatFuzzy(a.when, birth);
    text = `Did “${me.title}” ${verb} before or after “${a.title}”${aDate === 'Undated' ? '' : ` (${aDate})`}?`;
  } else {
    text = `Did “${me.title}” ${verb} before or after ${question.label}?`;
  }
  return (
    <div className={card} data-testid="pin-question" data-kind={question.kind}>
      <div className="text-sm">
        <div className="font-semibold">{text}</div>
        <div className="text-muted-foreground mt-1" data-testid="pin-range">Now known: {now}</div>
      </div>
      {canEdit && (
        <div className="flex flex-wrap gap-2 justify-end">
          {question.kind === 'anchor'
            ? question.options.map(rel => (
              <Button key={rel} variant={rel === 'unsure' ? 'outline' : 'default'} data-testid={`pin-${rel}`}
                onClick={() => onAnswer(question, rel)}>{REL_LABELS[rel]}</Button>
            ))
            : (<>
              <Button data-testid="pin-before" onClick={() => onPivot(question, 'before')}>Before</Button>
              <Button data-testid="pin-after" onClick={() => onPivot(question, 'after')}>After</Button>
              <Button variant="outline" data-testid="pin-unsure" onClick={() => onSkip(question)}>Not sure</Button>
            </>)}
          <Button variant="outline" data-testid="pin-settle" onClick={() => onSettle(question.uid)}>Close enough</Button>
        </div>
      )}
    </div>
  );
}

export function ConflictList({ conflicts, titleOf, canEdit, onRemove }: {
  conflicts: Conflict[];
  titleOf: (uid: string) => string;
  canEdit: boolean;
  onRemove: (c: Conflict) => void;
}) {
  if (!conflicts.length) return null;
  return (
    <div className="mb-3 flex flex-col gap-2" data-testid="pin-conflicts">
      {conflicts.map(c => (
        <div key={`${c.owner}|${c.field}|${c.target}`} className="rounded-xl border border-error p-2 text-sm flex items-center gap-2">
          <span aria-hidden="true" className="material-symbols-outlined text-error">error</span>
          <span className="flex-1">
            You said “{titleOf(c.owner)}” {c.field === 'untilRel' ? 'ended' : 'was'} {c.rel} “{titleOf(c.target)}”, which
            {c.reason === 'contradicts-answer' ? ' contradicts another answer.' : ' doesn’t fit their dates.'}
          </span>
          {canEdit && <button type="button" className="text-primary md-label-large" onClick={() => onRemove(c)}>Remove</button>}
        </div>
      ))}
    </div>
  );
}
