/**
 * content/scriptlet-relay.js
 *
 * The entry of dist/scriptlet-relay.js: the isolated-world half of the
 * document-start scriptlet path. The service worker registers it as a
 * `document_start` content script together with dist/scriptlets-main.js, and
 * only while the `docStartScriptlets` flag is on — with the flag off this file
 * is in the package and runs nowhere.
 *
 * It meets the MAIN-world boot before any page script runs and leaves
 * content-main.js (same world, manifest-declared) a hook to pass the page's
 * scriptlet specs through once the worker has answered.
 */

import { installRelayHook } from './relay-channel.js';

installRelayHook(globalThis);
