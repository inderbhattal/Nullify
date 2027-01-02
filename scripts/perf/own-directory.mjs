// A directory the harness may empty.
//
// The measuring builds (variants.mjs) start from an empty directory, and the
// directory is named on the command line. Emptying whatever a path names is
// how a typo deletes a checkout: nothing here is ever deleted unless this
// module made it, which it records with a marker file inside.
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const OWN_DIRECTORY_MARKER = '.nullify-perf-builds';

/**
 * Make `dir` an empty directory of the harness's own and return its path.
 *
 *   - a path that does not exist is created;
 *   - an empty directory is adopted;
 *   - a directory carrying the marker is one an earlier run made: emptied;
 *   - anything else (a directory with other people's files, a file, a link)
 *     is refused with an error, untouched.
 */
export function ownDirectory(dir) {
  const target = path.resolve(dir);
  const marker = path.join(target, OWN_DIRECTORY_MARKER);
  if (existsSync(target) || lstatSync(target, { throwIfNoEntry: false })) {
    // lstat: a link is refused whatever it points at.
    if (!lstatSync(target).isDirectory()) {
      throw new Error(`${target} is not a directory. Nothing was deleted; name a new directory for the measuring builds.`);
    }
    if (readdirSync(target).length > 0) {
      if (!existsSync(marker) || !lstatSync(marker).isFile()) {
        throw new Error(`${target} is not empty and was not made by the performance harness (no ${OWN_DIRECTORY_MARKER} in it). Nothing was deleted; name a new directory for the measuring builds.`);
      }
      rmSync(target, { recursive: true, force: true });
    }
  }
  mkdirSync(target, { recursive: true });
  writeFileSync(marker, 'Measuring builds of scripts/perf. This directory is emptied on every run.\n');
  return target;
}
