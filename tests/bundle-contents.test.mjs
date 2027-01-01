/**
 * What the page-side bundles are made of.
 *
 * dist/content.js is loaded in every frame of every site, dist/popup.js on
 * every click on the toolbar button. Until this test each carried the
 * public-suffix table (src/shared/psl.js, 84 KB of source): the content
 * script to lower-case a hostname and for an element picker most frames never
 * open, the popup and the options page to ask it about one host now and then.
 * The table was 61 % of the content script and 94 % of the popup.
 *
 * Only the worker needs it. The others name a host with
 * src/shared/hostname-core.js and ask the worker for the table's answers
 * (src/shared/suffix-answers.js). What keeps it that way is one import: any
 * module that takes `normalizeHostname` from hostname.js brings the table back
 * whole, and nothing fails for it. So the bundles are built here, the way a
 * release builds them but into a directory of their own, and checked two ways:
 * which modules webpack put in each, and whether the emitted text holds the
 * table's data.
 *
 * tests/perf-budget.test.mjs puts a ceiling on the bytes of each bundle in
 * dist/. This file says what must not be in them, and runs without a dist/.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TABLE = 'src/shared/psl.js';
// Imports the table, so importing it is importing the table.
const TABLE_USER = 'src/shared/hostname.js';

let built = null;
/**
 * Every bundle of a production build: `{ modules, text }` by entry name, where
 * `modules` are the source files webpack put in the bundle, repo-relative.
 */
function bundles() {
  if (built === null) {
    built = (async () => {
      const { default: webpack } = await import('webpack');
      const { default: makeConfig } = await import('../webpack.config.js');
      const config = makeConfig({}, { mode: 'production' });
      const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-contents-'));
      try {
        const compiler = webpack({
          ...config,
          mode: 'production',
          context: ROOT,
          output: { ...config.output, path: out, clean: false },
          // The WASM copy is not a bundle.
          plugins: config.plugins.filter((plugin) => !/^Copy/.test(plugin.constructor.name)),
          performance: { hints: false },
        });
        const stats = await new Promise((resolve, reject) => {
          compiler.run((err, result) => (err ? reject(err) : resolve(result)));
        });
        assert.equal(stats.hasErrors(), false, stats.toString({ all: false, errors: true }));
        const { compilation } = stats;
        const result = {};
        for (const chunk of compilation.chunks) {
          const modules = new Set();
          for (const module of compilation.chunkGraph.getChunkModulesIterable(chunk)) {
            // A concatenated module is the modules it was joined from.
            for (const inner of module.modules ?? [module]) {
              if (inner.resource && inner.resource.endsWith('.js')) modules.add(path.relative(ROOT, inner.resource));
            }
          }
          const file = path.join(out, `${chunk.name}.js`);
          // `scriptlets-gate` is joined into scriptlets-main.js and has no file of its own.
          result[chunk.name] = { modules: [...modules].sort(), text: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null };
        }
        await new Promise((resolve) => { compiler.close(resolve); });
        return result;
      } finally {
        fs.rmSync(out, { recursive: true, force: true });
      }
    })();
  }
  return built;
}

/** Names from the table that nothing else in the codebase would spell out. */
function tableProbes() {
  const source = fs.readFileSync(path.join(ROOT, TABLE), 'utf8');
  const block = (name) => new RegExp(`const ${name} = \`\\n([^\`]*)\\n\`;`).exec(source)[1].split('\n');
  const long = block('PUBLIC_SUFFIX_DATA').filter((rule) => rule.length >= 14 && rule.split('.').length >= 3);
  const probes = [...long.filter((_, i) => i % 40 === 0), ...block('SUFFIX_EXCEPTION_DATA').filter((rule) => rule.length >= 14)];
  assert.ok(probes.length > 40, `${probes.length} probes`);
  return probes;
}

test('the build emits the bundles this file is about', async () => {
  const all = await bundles();
  for (const name of ['service-worker', 'content', 'popup', 'options', 'youtube-shield', 'scriptlets-world',
    'scriptlets-main', 'scriptlet-relay', 'scriptlet-table']) {
    assert.ok(all[name], `${name} is built`);
    assert.ok(all[name].text.length > 1000, `${name}.js is emitted`);
    assert.ok(all[name].modules.length > 0, `${name} has modules`);
  }
});

test('the content script is built from these modules, and the public-suffix table is not one of them', async () => {
  const { content } = await bundles();
  // Loaded in every frame of every site: a module added here is paid for
  // everywhere. Add it to this list on purpose, with its bytes in the commit.
  assert.deepEqual(content.modules, [
    'src/content/content-main.js',
    'src/content/cosmetic-engine.js',
    'src/content/element-picker.js',
    'src/shared/hostname-core.js',
    'src/shared/left-to-worker.js',
    'src/shared/proc-ops.js',
    'src/shared/rule-transport.js',
    'src/shared/scriptlet-channel.js',
    // The engine's refusal of a page-blanking `:style()` declaration, now one
    // predicate shared with the service worker: 35 lines.
    'src/shared/style-declarations.js',
    'src/shared/suffix-answers.js',
  ]);
});

test('the popup is built from these modules', async () => {
  const { popup } = await bundles();
  assert.deepEqual(popup.modules, [
    'src/popup/format-count.js',
    'src/popup/popup.js',
    'src/shared/filter-list-names.js',
    'src/shared/hostname-asked.js',
    'src/shared/hostname-core.js',
    'src/shared/suffix-answers.js',
  ]);
});

test('the options page is built from these modules', async () => {
  const { options } = await bundles();
  assert.deepEqual(options.modules, [
    'src/options/allowlist-names.js',
    'src/options/import-export.js',
    // The page's end of the logger (`quietStats`): 2.8 KB of source, 500 bytes built.
    'src/options/logger-link.js',
    'src/options/messaging.js',
    'src/options/options.js',
    'src/options/status-format.js',
    'src/shared/filter-list-names.js',
    'src/shared/hostname-asked.js',
    'src/shared/hostname-core.js',
    'src/shared/suffix-answers.js',
  ]);
});

test('only the worker\'s bundle is built with the table, or with the module that imports it', async () => {
  const all = await bundles();
  const carriers = Object.entries(all)
    .filter(([, { modules }]) => modules.includes(TABLE) || modules.includes(TABLE_USER))
    .map(([name]) => name);
  assert.deepEqual(carriers, ['service-worker'],
    `${TABLE} is 84 KB of source. A bundle gets all of it by importing ${TABLE_USER}; `
    + 'src/shared/hostname-core.js names a host without it, and src/shared/suffix-answers.js asks the worker for its answers.');
  assert.ok(all['service-worker'].modules.includes(TABLE) && all['service-worker'].modules.includes(TABLE_USER),
    'the worker does carry it: it is the one that answers');
});

test('no emitted bundle but the worker\'s holds the table\'s data', async () => {
  // The same claim on the text that ships, whatever the module graph says: a
  // copy of the list pasted into another module would pass the test above.
  const all = await bundles();
  const probes = tableProbes();
  const inWorker = probes.filter((probe) => all['service-worker'].text.includes(probe));
  assert.equal(inWorker.length, probes.length, 'the probes can see the table where it is: all of them are in the worker bundle');
  for (const [name, { text }] of Object.entries(all)) {
    if (name === 'service-worker' || text === null) continue;
    assert.deepEqual(probes.filter((probe) => text.includes(probe)), [], `${name}.js holds public-suffix data`);
  }
});

test('the three bundles that lost the table are a fraction of what they were', async () => {
  // Not the budget (tests/perf-budget.test.mjs has the bytes): a floor under
  // the claim, from the sizes with the table in. 137,717, 90,137 and 107,318.
  const all = await bundles();
  const bytes = (name) => Buffer.byteLength(all[name].text);
  assert.ok(bytes('content') < 70000, `content.js is ${bytes('content')} bytes`);
  assert.ok(bytes('popup') < 12000, `popup.js is ${bytes('popup')} bytes`);
  assert.ok(bytes('options') < 32000, `options.js is ${bytes('options')} bytes`);
});
