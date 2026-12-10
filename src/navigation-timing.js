// `performance.timing` and `performance.navigation`: Navigation Timing Level 1, which every browser still has.
//
// Spector.js -- which Phaser 4's dev build bundles -- keeps its clock as `performance.timing.navigationStart +
// performance.now()`, an epoch time. The runtime's `performance` has `timeOrigin` and no `timing`, so the clock threw
// "Cannot read properties of undefined (reading 'navigationStart')" on every frame it captured.
//
// The page is the game's package, read from local storage: there is no previous document to unload and no redirect
// (those moments are 0, as for a first navigation with neither), and no lookup or connection (those moments are the
// fetch's start, as for a resource served from a cache). The document's moments are the adapter's: `domLoading` when
// it makes the document, then its readyState walk (index.js) -- `domInteractive` and DOMContentLoaded's start and end,
// `domComplete` and the load event's start and end. A moment that has not come yet is 0, as in a browser. Times are
// whole milliseconds since the epoch; `navigationStart` is `performance.timeOrigin`, so the two clocks agree.

const ILLEGAL = Symbol("illegal constructor");

const moments = {
  domLoading: 0,
  domInteractive: 0,
  domContentLoadedEventStart: 0,
  domContentLoadedEventEnd: 0,
  domComplete: 0,
  loadEventStart: 0,
  loadEventEnd: 0,
};

const perf = () => (typeof globalThis.performance === "object" && globalThis.performance) || null;

function navigationStart() {
  const p = perf();
  const origin = p && typeof p.timeOrigin === "number" && p.timeOrigin > 0 ? p.timeOrigin : 0;
  return origin > 0 ? Math.round(origin) : Math.round(Date.now() - (p && typeof p.now === "function" ? p.now() : 0));
}

function epochNow() {
  const p = perf();
  if (p && typeof p.timeOrigin === "number" && p.timeOrigin > 0 && typeof p.now === "function") {
    return Math.round(p.timeOrigin + p.now());
  }
  return Date.now();
}

/// A document moment has come: `name` is one of `moments`' keys.
export function noteDocumentMoment(name) {
  if (name in moments && moments[name] === 0) moments[name] = Math.max(epochNow(), navigationStart());
}

const FIELDS = [
  "navigationStart", "unloadEventStart", "unloadEventEnd", "redirectStart", "redirectEnd", "fetchStart",
  "domainLookupStart", "domainLookupEnd", "connectStart", "connectEnd", "secureConnectionStart", "requestStart",
  "responseStart", "responseEnd", "domLoading", "domInteractive", "domContentLoadedEventStart",
  "domContentLoadedEventEnd", "domComplete", "loadEventStart", "loadEventEnd",
];

const AT_FETCH = new Set(["fetchStart", "domainLookupStart", "domainLookupEnd", "connectStart", "connectEnd",
  "secureConnectionStart", "requestStart", "responseStart", "responseEnd"]);

export class PerformanceTiming {
  constructor(key) {
    if (key !== ILLEGAL) throw new TypeError("Illegal constructor");
  }

  toJSON() {
    const out = {};
    for (const field of FIELDS) out[field] = this[field];
    return out;
  }

  get [Symbol.toStringTag]() { return "PerformanceTiming"; }
}
for (const field of FIELDS) {
  let get;
  if (field === "navigationStart" || AT_FETCH.has(field)) get = navigationStart;
  else if (field in moments) get = () => moments[field];
  else get = () => 0;   // unload and redirect: no previous document, no redirect
  Object.defineProperty(PerformanceTiming.prototype, field, { get, enumerable: true, configurable: true });
}

const NAVIGATION_TYPES = { TYPE_NAVIGATE: 0, TYPE_RELOAD: 1, TYPE_BACK_FORWARD: 2, TYPE_RESERVED: 255 };

export class PerformanceNavigation {
  constructor(key) {
    if (key !== ILLEGAL) throw new TypeError("Illegal constructor");
  }

  get type() { return NAVIGATION_TYPES.TYPE_NAVIGATE; }
  get redirectCount() { return 0; }
  toJSON() { return { type: this.type, redirectCount: this.redirectCount }; }
  get [Symbol.toStringTag]() { return "PerformanceNavigation"; }
}
for (const [name, value] of Object.entries(NAVIGATION_TYPES)) {
  Object.defineProperty(PerformanceNavigation, name, { value, enumerable: true });
  Object.defineProperty(PerformanceNavigation.prototype, name, { value, enumerable: true });
}

const timing = new PerformanceTiming(ILLEGAL);
const navigation = new PerformanceNavigation(ILLEGAL);

/// Give the window's `performance` its `timing` and `navigation` (the same objects every time), unless it has them,
/// and note that the document is being made.
export function installNavigationTiming() {
  const p = perf();
  if (!p) return;
  for (const [name, value] of [["timing", timing], ["navigation", navigation]]) {
    if (name in p) continue;
    try {
      Object.defineProperty(p, name, { get: () => value, enumerable: true, configurable: true });
    } catch (_) { /* a performance object that cannot be extended keeps what it has */ }
  }
  noteDocumentMoment("domLoading");
}
