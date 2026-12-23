import type { DocTypePlugin, DocViewProps } from '../types';
import { practiceSchemaPlugin, createPracticeDoc } from '../../../../shared/schemas/practice';
import { lazyView } from '../../common/lazy-view';

const Practice = lazyView(() => import('./Practice').then(m => m.Practice));

/** The open skill page rides in the URL as `skill/<id>` — the only view
 * state the URL carries (tabs and the question on screen are the view's own).
 * Recomputed every render so back/forward reach the view (see kitchen/plugin.tsx). */
function skillIdFromRest(rest?: string): string | undefined {
  const id = rest?.match(/^skill\/([^/]+)/)?.[1];
  return id === undefined ? undefined : decodeURIComponent(id);
}

function PracticeView(p: DocViewProps) {
  return <Practice docId={p.docId} skillId={skillIdFromRest(p.rest)} readOnly={p.readOnly} />;
}

export const practicePlugin: DocTypePlugin = {
  ...practiceSchemaPlugin,
  label: 'practice set',
  icon: 'quiz',
  createLabel: 'Practice',
  createInitialDoc: name => ({ ...createPracticeDoc(name) }),
  View: PracticeView,
};
