#!/usr/bin/env node
/**
 * Changes to installed packages that this app cannot do without. Runs after
 * every install (`postinstall` in package.json), is safe to run again, and
 * fails the install rather than leave a package unchanged without saying so.
 *
 * One change today:
 *
 * `@automerge/automerge-repo-subduction` — hand subduction the `policy` it is
 * given. Subduction asks its `policy` whether to take a record a peer hands
 * over (`authorizePut`); that is where a read-only member's changes are
 * refused (src/shared/keyhive-repo.ts). `SubductionBackend` builds the
 * subduction node from a fixed list of its options, and `policy` is not on it,
 * so the one the app passes — through `KeyhiveBackend.load`, which forwards
 * every option it does not know — never arrives, and every member can write.
 * There is no other way in: the node is constructed inside the backend, from a
 * module the app cannot reach.
 *
 * The package is pinned exactly, so the line this looks for is the line that is
 * there. When the pin moves: if the backend passes `policy` itself, delete the
 * change; if the line has only moved, update it here. Either way
 * `tests/e2ee-access.test.ts` ("does not take a read-only member's changes")
 * is what says whether it worked.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

const changes = [
  {
    file: 'node_modules/@automerge/automerge-repo-subduction/dist/index.js',
    why: 'SubductionBackend hands subduction the policy it was given',
    find: '            keyhive: options.keyhive,\n            onKeyhiveOutcome:',
    replace: '            keyhive: options.keyhive,\n            policy: options.policy,\n            onKeyhiveOutcome:',
  },
];

let failed = false;
for (const change of changes) {
  const path = root + change.file;
  let source;
  try {
    source = readFileSync(path, 'utf8');
  } catch {
    // Not installed (an install that left this package out): nothing to change.
    console.log(`patch-deps: ${change.file} is not installed; skipped`);
    continue;
  }
  if (source.includes(change.replace)) continue; // already applied
  if (source.split(change.find).length !== 2) {
    console.error(`patch-deps: cannot apply "${change.why}" to ${change.file}: the code it changes is not there.`);
    console.error('patch-deps: the package has changed. See scripts/patch-deps.mjs.');
    failed = true;
    continue;
  }
  writeFileSync(path, source.replace(change.find, change.replace));
  console.log(`patch-deps: ${change.why}`);
}
if (failed) process.exit(1);
