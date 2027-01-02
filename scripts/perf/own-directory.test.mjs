/**
 * The one place the performance harness deletes a directory tree.
 *
 * `variants.mjs` used to run a recursive delete on whatever `--out` named
 * before building into it, and `run-all.mjs` put that directory next to its
 * own `--out`: `--out before.json` in the repository root emptied `./variants`,
 * and `--out ~/x.json` would have emptied `~/variants`. The harness now only
 * empties a directory it made itself.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { OWN_DIRECTORY_MARKER, ownDirectory } from './own-directory.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nullify-own-directory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a directory that holds anything the harness did not put there is refused, and left as it was', (t) => {
  const base = scratch(t);
  const theirs = path.join(base, 'someone-elses');
  fs.mkdirSync(path.join(theirs, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(theirs, 'thesis.txt'), 'three years of work');
  fs.writeFileSync(path.join(theirs, 'nested', 'more.txt'), 'and more');

  assert.throws(() => ownDirectory(theirs), /was not made by the performance harness/);

  assert.equal(fs.readFileSync(path.join(theirs, 'thesis.txt'), 'utf8'), 'three years of work');
  assert.equal(fs.readFileSync(path.join(theirs, 'nested', 'more.txt'), 'utf8'), 'and more');
  assert.equal(fs.existsSync(path.join(theirs, OWN_DIRECTORY_MARKER)), false, 'and not marked as the harness\'s');
});

test('a file, and a link to a directory, are refused', (t) => {
  const base = scratch(t);
  const file = path.join(base, 'before.json');
  fs.writeFileSync(file, '{}');
  assert.throws(() => ownDirectory(file), /is not a directory/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');

  const real = path.join(base, 'real');
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'kept.txt'), 'kept');
  fs.writeFileSync(path.join(real, OWN_DIRECTORY_MARKER), ''); // even one of the harness's own, reached through a link
  const link = path.join(base, 'link');
  fs.symlinkSync(real, link, 'dir');
  assert.throws(() => ownDirectory(link), /is not a directory/);
  assert.equal(fs.readFileSync(path.join(real, 'kept.txt'), 'utf8'), 'kept');
});

test('a new path is made, an empty directory adopted, and its own directory emptied', (t) => {
  const base = scratch(t);

  const fresh = ownDirectory(path.join(base, 'a', 'b'));
  assert.deepEqual(fs.readdirSync(fresh), [OWN_DIRECTORY_MARKER]);

  const empty = path.join(base, 'empty');
  fs.mkdirSync(empty);
  assert.deepEqual(fs.readdirSync(ownDirectory(empty)), [OWN_DIRECTORY_MARKER]);

  // A run's output, then the next run.
  fs.mkdirSync(path.join(fresh, 'plain-content'));
  fs.writeFileSync(path.join(fresh, 'plain-content', 'content.js'), '// built');
  assert.deepEqual(fs.readdirSync(ownDirectory(fresh)), [OWN_DIRECTORY_MARKER], 'its own earlier output is gone');
});

test('the harness deletes through this and nothing else', () => {
  const sources = fs.readdirSync(HERE).filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs'));
  const deleting = sources.filter((name) => /\brm(?:dir)?Sync\b|\bunlinkSync\b|\bfs\.rm\b|\brimraf\b/.test(fs.readFileSync(path.join(HERE, name), 'utf8')));
  assert.deepEqual(deleting, ['own-directory.mjs']);

  const variants = fs.readFileSync(path.join(HERE, 'variants.mjs'), 'utf8');
  assert.match(variants, /ownDirectory\(outBase\)/, 'variants.mjs builds into a directory of the harness\'s own');
  const runAll = fs.readFileSync(path.join(HERE, 'run-all.mjs'), 'utf8');
  assert.doesNotMatch(runAll, /path\.dirname\(out\),\s*'variants'/, 'and run-all does not put that directory next to --out');
});
