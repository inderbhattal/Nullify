/**
 * The version record the rules build writes beside rules/filter-sources.json.
 *
 * The service worker reads rules/filter-sources.version.json on every start
 * instead of fetching, parsing and hashing the 7 MB of sources it describes
 * (tests/sw-harness/sw-packaged-version.test.mjs has the worker's half). That
 * is only safe if the record always belongs to the sources next to it: a
 * record left over from an earlier build would tell the worker that nothing
 * changed, and the new sources would never be taken in.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { commitStagedRules, writeFilterSourcesVersion, writeSampleOutputs } from './build-rules.mjs';

const RECORD = 'filter-sources.version.json';
const SOURCES = 'filter-sources.json';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `nullify-${name}-`));
}

test('the record is the SHA-256 and the size of the sources file beside it', () => {
  const dir = tempDir('version');
  try {
    const text = '{"easylist":{"cosmetic":{"generic":[".ad"]},"scriptlets":[]}}';
    fs.writeFileSync(path.join(dir, SOURCES), text);

    const returned = writeFilterSourcesVersion(dir);

    const written = fs.readFileSync(path.join(dir, RECORD), 'utf8');
    const record = JSON.parse(written);
    assert.deepEqual(record, { sha256: sha256(text), bytes: Buffer.byteLength(text) });
    assert.deepEqual(returned, record);
    assert.match(record.sha256, /^[0-9a-f]{64}$/, 'the shape the worker accepts');
    assert.ok(written.length < 200, 'a hundred bytes, not megabytes: that is the point of it');

    // One byte of difference in the sources is another record.
    fs.writeFileSync(path.join(dir, SOURCES), `${text} `);
    assert.notEqual(writeFilterSourcesVersion(dir).sha256, record.sha256);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('every build writes the record for the sources it wrote', () => {
  const outDir = tempDir('version-build');
  try {
    // The sample build goes through the same output step as the real one.
    writeSampleOutputs(outDir);

    const bytes = fs.readFileSync(path.join(outDir, SOURCES));
    const record = JSON.parse(fs.readFileSync(path.join(outDir, RECORD), 'utf8'));
    assert.equal(record.sha256, sha256(bytes), 'the record describes the sources written by the same build');
    assert.equal(record.bytes, bytes.length);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('a build that wrote no record does not inherit the previous build\'s', () => {
  const stagingDir = tempDir('staging');
  const targetDir = tempDir('rules');
  try {
    // The previous generation, with its record.
    fs.writeFileSync(path.join(targetDir, SOURCES), '{"old":true}');
    writeFilterSourcesVersion(targetDir);
    fs.writeFileSync(path.join(targetDir, 'system-unbreak.json'), '[]');

    // A new generation that, for whatever reason, staged sources and no record.
    fs.writeFileSync(path.join(stagingDir, SOURCES), '{"new":true}');

    commitStagedRules(stagingDir, targetDir);

    assert.equal(fs.readFileSync(path.join(targetDir, SOURCES), 'utf8'), '{"new":true}');
    assert.equal(fs.existsSync(path.join(targetDir, RECORD)), false,
      'a record for the old sources beside the new ones would tell the worker nothing changed');
    assert.equal(fs.existsSync(path.join(targetDir, 'system-unbreak.json')), true,
      'hand-maintained files are still carried over');
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.rmSync(targetDir, { recursive: true, force: true });
    for (const name of fs.readdirSync(path.dirname(targetDir))) {
      if (name.startsWith(`${path.basename(targetDir)}.old-`)) {
        fs.rmSync(path.join(path.dirname(targetDir), name), { recursive: true, force: true });
      }
    }
  }
});
