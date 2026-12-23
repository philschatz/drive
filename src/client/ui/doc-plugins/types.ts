import type { ComponentType } from 'preact';
import type { DocSchemaPlugin } from '../../../shared/schemas';

export interface DocViewProps {
  docId: string;
  /** Deep-link remainder after the docId in `#/d/<docId>/<rest>`, owned by the
   * plugin — e.g. `events/<uid>`, `tasks/<uid>`, `sheets/<sid>/cells/<r>:<c>`. */
  rest?: string;
  /** Set when the user must not edit: view-only access, or an older document version. */
  readOnly?: boolean;
}

/** Progress-banner state shared by every importer on Home. */
export type ImportProgress = { label: string; progress: number };

/**
 * A file format that becomes a new document of a plugin's type. Each one is a
 * row in Home's Create sheet (with the file picker behind it) and a format Home
 * accepts when files are dropped on it — Home lists them from the plugins, so
 * declaring one is all it takes. `home/importers.ts` adds the one importer no
 * type owns, whole-document `.json`.
 *
 * plugin.tsx is in the main chunk: `import` must load its parser with a dynamic
 * `import()`, never a static one.
 */
export interface DocImporter {
  /** The Create-sheet row, e.g. "Import .ics". */
  label: string;
  /** Material Symbols icon for that row. */
  icon: string;
  /** File-name extensions, lowercase with the dot (`['.xlsx', '.csv']`). A file
   *  is matched by these first; no two importers may claim the same one. */
  extensions: string[];
  /** MIME types also accepted: offered to the picker, and matched for a file
   *  whose name has no extension any importer claims. */
  mimeTypes?: string[];
  /** Create one document from the file and resolve to its id; throw on failure. */
  import: (file: File, onProgress: (status: ImportProgress) => void) => Promise<string>;
}

/**
 * A document-type plugin: everything drive needs to validate, create, list and
 * render one `@type`. Extends the worker-safe DocSchemaPlugin (type + schema +
 * checkDeps — see src/shared/schemas/core.ts), whose validation runs after every
 * edit, local or synced. Register instances in src/client/doc-plugins/index.ts.
 */
export interface DocTypePlugin extends DocSchemaPlugin {
  /** Lowercase noun for prose ("calendar", "task list", "spreadsheet"). */
  label: string;
  /** Material Symbols icon name shown in document lists. */
  icon: string;
  /** Item label in Home's "New" menu. */
  createLabel: string;
  /** Initial Automerge JSON for a new document of this type. */
  createInitialDoc: (name: string) => Record<string, unknown>;
  /** Renders the document editor; the readOnly prop flips it into a viewer. */
  View: ComponentType<DocViewProps>;
  /** File formats that become a new document of this type (see DocImporter). */
  importers?: DocImporter[];
}
