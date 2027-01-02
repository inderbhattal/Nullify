import { proxyApplyPath } from './shared-utils.js';

/**
 * trusted-prevent-dom-bypass.js
 *
 * uBlock Origin equivalent: `trusted-prevent-dom-bypass`.
 *
 * Every other scriptlet patches methods of THIS window. A page gets around all
 * of them by inserting an empty `<iframe>` and taking pristine copies from its
 * `contentWindow` (`frame.contentWindow.fetch`, `…JSON.parse`). This closes
 * that door: whenever a node is inserted through `methodPath`, each embedded
 * same-origin browsing context it carries has the listed properties replaced
 * with this window's — already patched — ones.
 *
 *   www.youtube.com##+js(trusted-prevent-dom-bypass, Node.prototype.appendChild, fetch)
 *
 * @param {string} methodPath  Insertion method to watch
 *                             (`Node.prototype.appendChild`).
 * @param {string} targetProp  Space-separated property chains to copy from
 *                             this window into the embedded one (`fetch`,
 *                             `JSON.parse`, `XMLHttpRequest.prototype`). When
 *                             empty, the element's `contentWindow` answers
 *                             with this window for as long as the frame stays
 *                             same-origin.
 */
export function trustedPreventDomBypass(methodPath = '', targetProp = '') {
  if (methodPath === '') return;

  const ElementCtor = globalThis.Element;
  const HTMLElementCtor = globalThis.HTMLElement;
  const FragmentCtor = globalThis.DocumentFragment;
  if (typeof HTMLElementCtor !== 'function') return;
  // Captured natives: the page can replace `querySelectorAll` on its own nodes.
  const elementQSA = ElementCtor?.prototype?.querySelectorAll;
  const fragmentQSA = FragmentCtor?.prototype?.querySelectorAll;
  const EMBEDDERS = 'iframe,frame,object';

  const chains = targetProp.split(/\s+/).filter(Boolean);
  const unsafeLink = (name) => name === '__proto__' || name === 'constructor';

  /** Copy one property chain from this window onto the embedded window. */
  const delegate = (embedded, chain) => {
    const parts = chain.split('.');
    const leaf = parts.pop();
    let mine = globalThis;
    let theirs = embedded;
    for (const part of parts) {
      if (unsafeLink(part)) return;
      mine = mine[part];
      theirs = theirs[part];
    }
    if (unsafeLink(leaf)) return;
    theirs[leaf] = mine[leaf];
  };

  const defuse = (elem) => {
    const embedded = elem.contentWindow;
    if (`${embedded}` !== '[object Window]') return;
    // Only a context the page can script: `about:blank`, or a same-document
    // URL. A cross-origin frame throws on `location.href` (caught by the
    // caller) and a real same-origin page is somebody's document, not a
    // bypass vehicle.
    const href = embedded.location.href;
    if (href !== 'about:blank' && href !== globalThis.location.href) return;

    if (chains.length !== 0) {
      for (const chain of chains) delegate(embedded, chain);
      return;
    }
    // No property list: hand out this window in place of the embedded one,
    // but only while the frame is still same-origin. Once it has navigated
    // cross-origin the real window comes back, so legitimate embeds
    // (postMessage and the like) keep working.
    Object.defineProperty(elem, 'contentWindow', {
      __proto__: null,
      configurable: true,
      get() {
        try { void embedded.location.href; } catch { return embedded; }
        return globalThis;
      },
    });
  };

  proxyApplyPath(methodPath, (context) => {
    // Collected BEFORE the call: a DocumentFragment is emptied by insertion.
    let candidates = null;
    try {
      for (const arg of context.callArgs) {
        let nested;
        if (arg instanceof HTMLElementCtor) {
          (candidates ??= new Set()).add(arg);
          nested = elementQSA?.call(arg, EMBEDDERS);
        } else if (typeof FragmentCtor === 'function' && arg instanceof FragmentCtor) {
          nested = fragmentQSA?.call(arg, EMBEDDERS);
        }
        if (!nested) continue;
        for (const elem of nested) (candidates ??= new Set()).add(elem);
      }
    } catch {
      // Whatever went wrong while looking, the page's insertion still happens.
    }

    const result = context.reflect();
    if (candidates === null) return result;
    for (const elem of candidates) {
      try {
        defuse(elem);
      } catch {
        // Cross-origin frame, or a detached/odd element: not a bypass.
      }
    }
    return result;
  });
}
