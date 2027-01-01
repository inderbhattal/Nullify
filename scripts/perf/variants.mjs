// What a bundle would weigh without one of its modules: rebuilds single
// entries with a module swapped for a stub, and lists each bundle's modules
// by source size. A measuring build only — its output never ships.
// usage: node variants.mjs [--root repo] [--out dir] [--json]
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { repoRoot, argValue, hasFlag, metricStore, emitJson } from './lib.mjs';
import { ownDirectory } from './own-directory.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

async function build(root, outDir, entry, replacements) {
  const require = createRequire(path.join(root, 'package.json'));
  const webpack = require('webpack');
  const makeConfig = (await import(pathToFileURL(path.join(root, 'webpack.config.js')).href)).default;
  const base = makeConfig({}, { mode: 'production' });
  const config = {
    ...base,
    mode: 'production',
    context: root,
    entry,
    output: { ...base.output, path: outDir, clean: true },
    plugins: [...(base.plugins || []), ...replacements.map(([pattern, stub]) => new webpack.NormalModuleReplacementPlugin(pattern, stub))],
    performance: { hints: false },
  };
  const stats = await new Promise((resolve, reject) => {
    webpack(config, (err, result) => (err ? reject(err) : resolve(result)));
  });
  const json = stats.toJson({ all: false, modules: true, errors: true, assets: true, nestedModules: true });
  if (json.errors.length) throw new Error(json.errors.map((e) => e.message).join('\n'));
  return json;
}

function flattenModules(json, root) {
  const out = [];
  const visit = (m) => {
    if (m.modules && m.modules.length) { m.modules.forEach(visit); return; }
    if (typeof m.size === 'number' && m.name) out.push({ name: m.name.replace(/^\.\//, '').replace(root, ''), size: m.size });
  };
  (json.modules || []).forEach(visit);
  return out.sort((a, b) => b.size - a.size);
}

export async function measureVariants(root, store, outBase) {
  // Every build below starts from an empty directory. Only one this harness
  // made is emptied; anything else is refused (own-directory.mjs).
  ownDirectory(outBase);
  const entries = {
    content: './src/content/content-main.js',
    'service-worker': './src/background/service-worker.js',
    'scriptlets-main': './src/scriptlets/main-boot.js',
    popup: './src/popup/popup.js',
    options: './src/options/options.js',
  };
  const modulesOf = {};
  for (const [name, file] of Object.entries(entries)) {
    const json = await build(root, path.join(outBase, `plain-${name}`), { [name]: file }, []);
    modulesOf[name] = flattenModules(json, root);
    const total = modulesOf[name].reduce((s, m) => s + m.size, 0);
    for (const m of modulesOf[name].slice(0, 8)) {
      store.exact(`modules.${name}.${m.name}`, m.size, 'bytes', `source bytes of this module inside the ${name} bundle (before minification; ${total} in all)`);
    }
  }
  const noPicker = [/element-picker\.js$/, path.join(here, 'stubs/no-picker.js')];
  const noPsl = [/[\\/]psl\.js$/, path.join(here, 'stubs/no-psl.js')];
  const variants = {
    'content.no-picker': [{ content: entries.content }, [noPicker]],
    'content.no-psl': [{ content: entries.content }, [noPsl]],
    'content.no-picker-no-psl': [{ content: entries.content }, [noPicker, noPsl]],
    'popup.no-psl': [{ popup: entries.popup }, [noPsl]],
    'options.no-psl': [{ options: entries.options }, [noPsl]],
  };
  for (const [id, [entry, replacements]] of Object.entries(variants)) {
    const dir = path.join(outBase, id);
    await build(root, dir, entry, replacements);
    const name = Object.keys(entry)[0];
    const bytes = readFileSync(path.join(dir, `${name}.js`)).length;
    const plain = readFileSync(path.join(outBase, `plain-${name}`, `${name}.js`)).length;
    store.exact(`variant.${id}.bytes`, bytes, 'bytes', `minified ${name}.js rebuilt with the named module(s) stubbed out (plain build: ${plain})`);
  }
  return modulesOf;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = repoRoot();
  const store = metricStore();
  const modulesOf = await measureVariants(root, store, path.resolve(argValue('--out', path.join(os.tmpdir(), 'nullify-perf', 'measuring-builds'))));
  if (hasFlag('--json')) emitJson(store.metrics, { modulesOf });
  else {
    for (const [name, list] of Object.entries(modulesOf)) {
      console.log(`--- ${name}: ${list.length} modules, ${list.reduce((s, m) => s + m.size, 0)} source bytes`);
      for (const m of list.slice(0, 10)) console.log(String(m.size).padStart(8), m.name);
    }
    for (const [id, m] of Object.entries(store.metrics)) if (id.startsWith('variant.')) console.log(id.padEnd(36), m.value, m.method.match(/\(plain build: \d+\)/)[0]);
  }
}
