/**
 * scriptlets/main-boot.js
 *
 * The document-start boot: the entry of dist/scriptlets-main.js, which the
 * service worker registers as a MAIN-world `document_start` content script
 * under the `docStartScriptlets` flag (src/background/scriptlet-registration.js).
 *
 * Unlike the boot-key boot in index.js it publishes nothing: no property on
 * the global, no boot key, no registry object. It holds the registry in this
 * closure and is reached only through the document-start channel
 * (boot-channel.js), over a name the page never learns.
 *
 * Nothing thrown here may reach the page: an uncaught error from a MAIN-world
 * script is delivered to the page's own `error` handlers with this file's URL.
 */

import { createDispatcher } from './registry.js';
import { startBoot } from './boot-channel.js';

try {
  // One dispatcher for this document: a spec that reaches it twice runs once.
  startBoot(globalThis, createDispatcher().run);
} catch {
  // No channel in this frame; the worker's fallback covers it.
}
