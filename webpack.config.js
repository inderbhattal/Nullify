import path from 'path';
import { fileURLToPath } from 'url';
import webpack from 'webpack';
import MiniCssExtractPlugin from 'mini-css-extract-plugin';
import CopyWebpackPlugin from 'copy-webpack-plugin';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Puts the gate in front of the document-start boot: dist/scriptlets-main.js
 * becomes one block that evaluates the gate's bundle, and the boot's only if
 * the gate says this document is served (src/scriptlets/main-gate.js says why
 * nothing in the module graph can do that). The gate's own asset is not
 * emitted.
 *
 * It runs after minification and before source maps are made, so a
 * development build's map covers the joined file. Only a production build
 * keeps the promise that nothing but the gate is evaluated: without scope
 * hoisting the gate's bundle starts with webpack's own module helpers.
 */
export class GateFirstPlugin {
  constructor({ gate, boot, flag }) {
    Object.assign(this, { gate, boot, flag });
  }

  apply(compiler) {
    const { Compilation, sources } = webpack;
    compiler.hooks.thisCompilation.tap('GateFirstPlugin', (compilation) => {
      compilation.hooks.processAssets.tap(
        { name: 'GateFirstPlugin', stage: Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE + 1 },
        () => {
          const gate = compilation.getAsset(this.gate);
          const boot = compilation.getAsset(this.boot);
          if (!gate || !boot) {
            // One of the two entries was left out of this build: nothing to join.
            if (gate) compilation.deleteAsset(this.gate);
            return;
          }
          // A labelled block, not a function: the flag is scoped to it (a
          // top-level `let` or `var` would be a name the page can see), and
          // the boot's own function stays at the top level of the script,
          // where the engine compiles it as it always did.
          compilation.updateAsset(this.boot, new sources.ConcatSource(
            `gate:{let ${this.flag}=!0;`, gate.source, `\nif(${this.flag})break gate;`, boot.source, '\n}'
          ));
          compilation.deleteAsset(this.gate);
        }
      );
    });
  }
}

/**
 * A function, so the devtool can depend on `--mode`.
 *
 * webpack's default devtool in development is `eval`: every module is wrapped
 * in an `eval()` call. An MV3 extension cannot run that — the extension CSP
 * forbids `eval` in the service worker, the pages and the content scripts —
 * so `npm run dev` produced bundles in which the service worker registered no
 * listeners and nothing loaded at all (REVIEW-2026-12 W2). Development builds
 * get real source maps instead; production builds get none.
 */
export default (_env = {}, argv = {}) => ({
  devtool: argv.mode === 'development' ? 'cheap-module-source-map' : false,

  entry: {
    'service-worker': './src/background/service-worker.js',
    'content': './src/content/content-main.js',
    'popup': './src/popup/popup.js',
    'options': './src/options/options.js',
    'youtube-shield': './src/content/youtube-shield.js',
    // Scriptlets bundle injected into MAIN world — must be self-contained
    'scriptlets-world': './src/scriptlets/index.js',
    // The same scriptlets behind the document-start boot, which keeps no
    // global. Registered by the service worker under `docStartScriptlets`.
    'scriptlets-main': './src/scriptlets/main-boot.js',
    // What that bundle starts with: is this a document the path serves at
    // all? Not emitted on its own; `GateFirstPlugin` puts it in front.
    'scriptlets-gate': './src/scriptlets/main-gate.js',
    // Its isolated-world partner: hands the page's specs to that boot.
    'scriptlet-relay': './src/content/scriptlet-relay.js',
    // What a scriptlet table runs in the page: the lookup, and no scriptlet.
    'scriptlet-table': './src/scriptlets/table-entry.js',
  },

  output: {
    path: path.resolve(__dirname, 'dist'),
    filename: '[name].js',
    clean: true,
    assetModuleFilename: '[name][ext]', // Keep filenames static for WASM
    publicPath: '',  // Prevent webpack's auto-detection IIFE (fails in extension MAIN world content scripts)
  },

  module: {
    rules: [
      {
        test: /\.css$/,
        use: [MiniCssExtractPlugin.loader, 'css-loader'],
      },
    ],
  },

  plugins: [
    // tests/boot-bundle-inert.test.mjs builds the joined bundle and runs it.
    new GateFirstPlugin({ gate: 'scriptlets-gate.js', boot: 'scriptlets-main.js', flag: 'leftToWorkerHere' }),
    new MiniCssExtractPlugin({ filename: '[name].css' }),
    // Narrow Copy — wasm-pack emits to `src/shared/wasm/`, but the manifest
    // can load either the repo-root manifest or a generated dist manifest.
    // Keep a copy beside the generated bundles so both layouts can resolve it.
    new CopyWebpackPlugin({
      patterns: [
        {
          from: path.resolve(__dirname, 'src/shared/wasm/nullify_core_bg.wasm'),
          // Relative, so it lands in `output.path` wherever that points. An
          // absolute target is rewritten relative to output.path by
          // copy-webpack-plugin, so `--output-path <elsewhere>` still wrote
          // the repo's own dist/ — overwriting the WASM in a loaded unpacked
          // extension while its dist/service-worker.js kept the old glue.
          to: 'nullify_core_bg.wasm',
          noErrorOnMissing: false,
        },
      ],
    }),
  ],

  resolve: {
    extensions: ['.js'],
    alias: {
      '@shared': path.resolve(__dirname, 'src/shared'),
      '@scriptlets': path.resolve(__dirname, 'src/scriptlets'),
    },
  },

  optimization: {
    // Every entry is a single chunk. Content scripts (`content`,
    // `youtube-shield`) and the MAIN-world scriptlets bundle have no
    // chunk-loading runtime, and the extension pages are no better off:
    // popup.html and options.html each load exactly ONE script by name, so a
    // numbered chunk is emitted that nothing loads and both pages die at
    // load. This block used to exempt only the first group, on the theory
    // that a page with a document can fetch a chunk — it cannot, unless the
    // HTML asks for it. The margin was 8.6 KB against the 20 KB `minSize`
    // until the generated public-suffix table landed (§9.15).
    splitChunks: false,
  },
});
