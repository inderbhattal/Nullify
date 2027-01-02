/**
 * scriptlets/main-gate.js
 *
 * The first thing dist/scriptlets-main.js does, and in a document that is
 * left to the worker the only thing.
 *
 * A MAIN-world script runs in the page's own realm, and in a window that
 * another window of the same origin could have prepared, that realm's builtins
 * may already be the page's: a `Map.prototype.set` it replaced would be called
 * with every scriptlet's name and function while the registry builds its
 * table, and a stack trace taken inside it names the file. An `import` cannot
 * keep that from happening: what a module imports is evaluated before its own
 * first line, top-level code and all (the registry's `new Map([...])`, a
 * scriptlet's `Symbol('…')`, a helper's `Math.random()`).
 *
 * So this file is built as a bundle of its own, and webpack.config.js puts it
 * in front of the boot's, inside one block: the boot's bundle is evaluated
 * only if the answer here is no. This file imports the question and nothing
 * else; the question stands alone and only reads properties
 * (src/shared/left-to-worker.js). In a declined document the whole file
 * therefore calls no builtin, builds nothing and leaves nothing behind;
 * tests/boot-bundle-inert.test.mjs holds the built file to that. What is read
 * there, `top`, `opener` and the like, a prepared window can see being read:
 * it learns that a script ran, and nothing of what the script is.
 *
 * `leftToWorkerHere` is not a global. It is a variable of the block the two
 * bundles are put into; a build that left this file on its own would fail on
 * the assignment, in strict mode, before anything else ran.
 */

import { leftToWorker } from '../shared/left-to-worker.js';

// eslint-disable-next-line no-undef -- declared by the block the build puts around this bundle
leftToWorkerHere = leftToWorker(globalThis);
