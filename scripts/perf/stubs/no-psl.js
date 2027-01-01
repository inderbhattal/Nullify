// Stand-in for src/shared/psl.js without the suffix tables: what a bundle
// would carry if it did not need public-suffix answers.
export function isPublicSuffix() { return false; }
export function* ancestorDomains(hostname) {
  let host = String(hostname || '');
  for (;;) {
    const dot = host.indexOf('.');
    if (dot === -1) return;
    host = host.slice(dot + 1);
    if (host.includes('.')) yield host;
  }
}
export function* lookupDomains(hostname) { yield String(hostname || ''); yield* ancestorDomains(hostname); }
