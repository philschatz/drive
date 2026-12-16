import type { DocTypePlugin, DocViewProps } from '../types';
import { lsatSchemaPlugin, createLsatDoc } from '../../../../shared/schemas/lsat';
import { lazyView } from '../../common/lazy-view';

const Lsat = lazyView(() => import('./Lsat').then(m => m.Lsat));

/** The open skill page rides in the URL as `skill/<id>` — the only LSAT
 * state the URL carries (tabs and the question on screen are the view's own).
 * Recomputed every render so back/forward reach the view (see kitchen/plugin.tsx). */
function skillIdFromRest(rest?: string): string | undefined {
  const id = rest?.match(/^skill\/([^/]+)/)?.[1];
  return id === undefined ? undefined : decodeURIComponent(id);
}

function LsatView(p: DocViewProps) {
  return <Lsat docId={p.docId} skillId={skillIdFromRest(p.rest)} readOnly={p.readOnly} />;
}

export const lsatPlugin: DocTypePlugin = {
  ...lsatSchemaPlugin,
  label: 'LSAT practice set',
  icon: 'quiz',
  createLabel: 'LSAT practice',
  createInitialDoc: name => ({ ...createLsatDoc(name) }),
  View: LsatView,
};
