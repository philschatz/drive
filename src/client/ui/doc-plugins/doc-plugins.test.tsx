// The plugin Views are lazy (see common/lazy-view.ts), so importing the
// registry never loads the editor components — no View mocks needed here.
import { DOC_PLUGINS } from './index';
import { SCHEMA_PLUGINS } from '../../../shared/schemas';
import { allImporters } from '../home/importers';

/**
 * Types that are validated by the worker but intentionally have no editor View
 * (they are inspected/edited only through the universal source viewer), so they
 * are exempt from the "every validated type has a rendering plugin" rule.
 */
const HEADLESS_TYPES = new Set(['DriveSettings']);

/**
 * The registry is split across the worker boundary: rendering plugins live here
 * (Preact-bearing), their validation cores in src/shared/schemas (worker-safe).
 * These tests guard the two lists against drifting apart.
 */
describe('doc-plugins registry parity', () => {
  it('every rendering plugin has its schema core registered for worker-side validation', () => {
    const schemaTypes = new Set(SCHEMA_PLUGINS.map(p => p.type));
    for (const p of DOC_PLUGINS) {
      expect(schemaTypes).toContain(p.type);
    }
  });

  it('every validated type has a rendering plugin (except headless types)', () => {
    const renderTypes = new Set(DOC_PLUGINS.map(p => p.type));
    for (const p of SCHEMA_PLUGINS) {
      if (HEADLESS_TYPES.has(p.type)) continue;
      expect(renderTypes).toContain(p.type);
    }
  });

  it('plugins carry the exact schema objects the worker validates with', () => {
    for (const p of DOC_PLUGINS) {
      const core = SCHEMA_PLUGINS.find(s => s.type === p.type);
      expect(core).toBeDefined();
      expect(p.schema).toBe(core!.schema);
      expect(p.checkDeps).toBe(core!.checkDeps);
    }
  });
});

/**
 * Plugins declare their own importers (DocTypePlugin.importers) and Home takes
 * a file to the first one claiming its extension — so a second claim would
 * silently never run. Home's own `.json` importer is in the list it checks.
 */
describe('doc-plugin importers', () => {
  const importers = allImporters();

  it('no two importers claim the same extension', () => {
    const owner = new Map<string, string>();
    for (const imp of importers) {
      for (const ext of imp.extensions) {
        expect([ext, owner.get(ext)]).toEqual([ext, undefined]);
        owner.set(ext, imp.label);
      }
    }
  });

  it('extensions are lowercase and start with a dot, as importerFor matches them', () => {
    for (const imp of importers) {
      expect(imp.extensions.length).toBeGreaterThan(0);
      for (const ext of imp.extensions) expect(ext).toMatch(/^\.[a-z0-9]+$/);
      for (const mime of imp.mimeTypes ?? []) expect(mime).toBe(mime.toLowerCase());
    }
  });
});
