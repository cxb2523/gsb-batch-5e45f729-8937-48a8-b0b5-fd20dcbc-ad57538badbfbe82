// performance.timing and performance.navigation (src/navigation-timing.js). Spector.js -- which Phaser 4's dev build
// bundles -- keeps its clock as `performance.timing.navigationStart + performance.now()`; the runtime's performance has
// no `timing`, and the clock threw on every frame it captured.

import assert from "node:assert/strict";

globalThis.migo = {
  getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  getSystemInfoSync: () => ({ platform: "android", system: "Android 14", language: "en", version: "1.0.0", screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  onWindowResize: () => {},
  createImage: () => ({}),
  createCanvas: () => ({ width: 0, height: 0, style: {}, getContext: () => ({}), toDataURL: () => "data:," }),
  onTouchStart: () => {}, onTouchMove: () => {}, onTouchEnd: () => {}, onTouchCancel: () => {},
};
await import("../src/index.js");
const { document, performance, PerformanceTiming, PerformanceNavigation } = globalThis;
const timing = performance.timing;

// What listeners see while the events are dispatched: an event's start has come and its end has not.
const seen = {};
document.addEventListener("DOMContentLoaded", () => { seen.dcl = [timing.domContentLoadedEventStart, timing.domContentLoadedEventEnd, timing.loadEventStart]; });
globalThis.addEventListener("load", () => { seen.load = [timing.loadEventStart, timing.loadEventEnd]; });

assert.ok(timing instanceof PerformanceTiming);
assert.equal(performance.timing, timing, "the same object every time");
assert.throws(() => new PerformanceTiming(), TypeError);
assert.throws(() => new PerformanceNavigation(), TypeError);

// Spector's clock: an epoch time that agrees with Date.now().
assert.equal(timing.navigationStart, Math.round(performance.timeOrigin));
assert.ok(Number.isInteger(timing.navigationStart));
assert.ok(Math.abs(timing.navigationStart + performance.now() - Date.now()) < 50);

// A local first navigation: nothing to unload, no redirect, no lookup or connection.
for (const field of ["unloadEventStart", "unloadEventEnd", "redirectStart", "redirectEnd"]) assert.equal(timing[field], 0, field);
for (const field of ["fetchStart", "domainLookupStart", "connectEnd", "requestStart", "responseEnd"]) assert.equal(timing[field], timing.navigationStart, field);

// The document is being made; it is not ready yet.
assert.ok(timing.domLoading >= timing.navigationStart);
assert.equal(timing.domInteractive, 0);
assert.equal(timing.loadEventEnd, 0);

await new Promise((resolve) => setTimeout(resolve, 5));
const order = ["navigationStart", "domLoading", "domInteractive", "domContentLoadedEventStart", "domContentLoadedEventEnd", "domComplete", "loadEventStart", "loadEventEnd"];
for (let i = 1; i < order.length; i++) {
  assert.ok(timing[order[i]] > 0, order[i]);
  assert.ok(timing[order[i]] >= timing[order[i - 1]], `${order[i]} after ${order[i - 1]}`);
}
assert.ok(seen.dcl[0] > 0 && seen.dcl[1] === 0 && seen.dcl[2] === 0, "DOMContentLoaded listeners run between its start and end");
assert.ok(seen.load[0] > 0 && seen.load[1] === 0, "load listeners run between its start and end");
assert.deepEqual(Object.keys(timing.toJSON()).length, 21);
assert.equal(JSON.parse(JSON.stringify(performance.timing)).loadEventEnd, timing.loadEventEnd);

assert.ok(performance.navigation instanceof PerformanceNavigation);
assert.equal(performance.navigation.type, PerformanceNavigation.TYPE_NAVIGATE);
assert.equal(performance.navigation.TYPE_RELOAD, 1);
assert.equal(performance.navigation.redirectCount, 0);

console.log("navigation-timing tests: all passed");
