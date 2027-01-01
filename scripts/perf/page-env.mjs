// A page-shaped global for node:vm, just wide enough for the extension's
// page-side bundles to load the way they do at document_start. It is a
// measuring stand-in, not a DOM: nothing here lays out, parses CSS or matches
// selectors, so no number taken in it says what Chrome pays for those.
import vm from 'node:vm';

export function makePageContext({ hostname = 'example.com', chrome = true, bootKey = null } = {}) {
  const listeners = new Map();
  class FakeNode extends EventTarget {
    constructor() { super(); this.childNodes = []; this.children = []; this.style = {}; this.dataset = {}; this.classList = { add() {}, remove() {}, contains: () => false }; }
    appendChild(n) { this.childNodes.push(n); return n; }
    prepend(n) { this.childNodes.unshift(n); }
    remove() {}
    setAttribute() {}
    getAttribute() { return null; }
    removeAttribute() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
    matches() { return false; }
    closest() { return null; }
    contains() { return false; }
    getBoundingClientRect() { return { width: 0, height: 0, top: 0, left: 0 }; }
    attachShadow() { return new FakeNode(); }
  }
  const document = new FakeNode();
  Object.assign(document, {
    readyState: 'loading',
    documentElement: new FakeNode(),
    head: null,
    body: null,
    createElement: () => new FakeNode(),
    createTextNode: () => new FakeNode(),
    createTreeWalker: () => ({ nextNode: () => null }),
    getElementById: () => null,
    getElementsByTagName: () => [],
    currentScript: null,
    cookie: '',
    hidden: false,
    visibilityState: 'visible',
  });
  class FakeObserver { constructor(cb) { this.cb = cb; } observe() {} disconnect() {} takeRecords() { return []; } }
  class FakeXHR extends EventTarget { open() {} send() {} setRequestHeader() {} getResponseHeader() { return null; } abort() {} }
  const sandbox = {
    console, URL, URLSearchParams, TextEncoder, TextDecoder, Event, EventTarget, CustomEvent,
    AbortController, Blob, Response, Request, Headers, fetch: async () => new Response('{}'),
    crypto: globalThis.crypto, performance, structuredClone, queueMicrotask,
    setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: (cb) => setTimeout(cb, 16), cancelAnimationFrame: clearTimeout,
    requestIdleCallback: (cb) => setTimeout(cb, 1), cancelIdleCallback: clearTimeout,
    MutationObserver: FakeObserver, IntersectionObserver: FakeObserver, ResizeObserver: FakeObserver,
    PerformanceObserver: FakeObserver,
    XMLHttpRequest: FakeXHR, WebSocket: class {}, Worker: class {}, Image: FakeNode,
    Node: FakeNode, Element: FakeNode, HTMLElement: FakeNode, HTMLIFrameElement: FakeNode,
    HTMLScriptElement: FakeNode, HTMLStyleElement: FakeNode, HTMLAnchorElement: FakeNode,
    HTMLImageElement: FakeNode, HTMLMediaElement: FakeNode, HTMLVideoElement: FakeNode,
    HTMLCanvasElement: FakeNode, ShadowRoot: FakeNode, Document: FakeNode, DocumentFragment: FakeNode,
    CSSStyleSheet: class { replaceSync() {} insertRule() {} }, CSS: { supports: () => true, escape: (s) => String(s) },
    DOMParser: class { parseFromString() { return document; } },
    NodeFilter: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 },
    getComputedStyle: () => ({ getPropertyValue: () => '', display: 'block' }),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    navigator: { userAgent: 'Mozilla/5.0 Chrome/140.0.0.0', language: 'en-US', languages: ['en-US'], hardwareConcurrency: 8, clipboard: {}, userAgentData: { brands: [] } },
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24 },
    location: { hostname, host: hostname, href: `https://${hostname}/`, origin: `https://${hostname}`, protocol: 'https:', pathname: '/', search: '', hash: '', reload() {} },
    history: { pushState() {}, replaceState() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document,
    innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1,
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener() {}, dispatchEvent() { return true; }, postMessage() {},
  };
  const sent = [];
  if (chrome) {
    // Never answers: the cost measured is the load, up to the first await.
    const never = () => new Promise(() => {});
    sandbox.chrome = {
      runtime: {
        id: 'x', getURL: (p) => `chrome-extension://x/${p}`,
        sendMessage: (msg) => { sent.push(msg); return never(); },
        onMessage: { addListener() {} },
        // The popup and the options page, which load in this stand-in too.
        getManifest: () => ({ version: '0.0.0' }),
      },
      tabs: { query: never },
      storage: { local: { get: never } },
    };
  }
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox; sandbox.top = sandbox; sandbox.parent = sandbox;
  if (bootKey) Object.defineProperty(sandbox, '__nullifyBootKey', { value: bootKey, enumerable: false });
  const context = vm.createContext(sandbox);
  return { context, sandbox, sent, document };
}
