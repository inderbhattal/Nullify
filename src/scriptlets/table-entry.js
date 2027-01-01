/**
 * scriptlets/table-entry.js
 *
 * The entry of dist/scriptlet-table.js: the second of the three sources of
 * every scriptlet-table registration (flag `docStartScriptlets`). See
 * table-runtime.js. Nothing thrown here may reach the page: an uncaught error
 * from a MAIN-world script is delivered to the page's own `error` handlers.
 */

import { startTable } from './table-runtime.js';

try {
  startTable(globalThis);
} catch {
  // This frame does without its table.
}
