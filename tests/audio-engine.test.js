import test from "node:test";
import assert from "node:assert/strict";
import { AudioEngine } from "../audio-engine.js";
import { DelayGraph } from "../audio-graph.js";
import {
  MAX_DELAY, STANDARD_MAX_DELAY, delayRangeMax, delayRangeStep,
  effectiveDelayRange, errorText, formatBadgeDelay, normalizeDelay, withTimeout,
} from "../shared.js";

class Param {
  constructor() { this.value = 0; this.calls = []; }
  setValueAtTime(value, time) { this.value = value; this.calls.push(["set", value, time]); }
  linearRampToValueAtTime(value, time) { this.calls.push(["ramp", value, time]); }
  cancelScheduledValues(time) { this.calls.push(["cancel", time]); }
  cancelAndHoldAtTime(time) { this.calls.push(["hold", time]); }
}
class Node {
  constructor(log, name) { this.log = log; this.name = name; this.connections = []; }
  connect(other) { this.connections.push(other); this.log.push(`${this.name}->${other.name}`); }
  disconnect() { this.log.push(`disconnect:${this.name}`); this.connections = []; }
}
class Track extends EventTarget {
  readyState = "live";
  muted = false;
  stops = 0;
  constructor(log) { super(); this.log = log; }
  stop() { this.stops++; this.readyState = "ended"; this.log.push("track:stop"); }
}
class Context extends EventTarget {
  currentTime = 0;
  state = "suspended";
  sampleRate = 48000;
  constructor(log) { super(); this.log = log; this.destination = new Node(log, "out"); }
  async resume() { this.state = "running"; }
  async close() { this.state = "closed"; this.log.push("context:close"); }
  createMediaStreamSource() { this.source = new Node(this.log, "source"); return this.source; }
  createDelay(max) { assert.equal(max, MAX_DELAY); const node = new Node(this.log, "delay"); node.delayTime = new Param(); return node; }
  createGain() { const node = new Node(this.log, "gain"); node.gain = new Param(); return node; }
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const request = { streamId: "single-use-test", tabId: 5, tabTitle: "Test", sessionId: "session1", delay: 30 };
function fixture(getStream) {
  const log = [];
  const track = new Track(log);
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const context = new Context(log);
  let captures = 0;
  const mediaDevices = new EventTarget();
  mediaDevices.getUserMedia = async constraints => {
    captures++;
    assert.equal(constraints.video, false);
    assert.equal(constraints.audio.mandatory.chromeMediaSource, "tab");
    return getStream ? getStream(stream) : stream;
  };
  const engine = new AudioEngine({ mediaDevices, createContext: () => context });
  return { engine, context, track, log, captures: () => captures };
}

test("0–150 seconds clamp, 0.1 precision, range helpers and invalid settings rejected", () => {
  assert.equal(normalizeDelay(-1), 0);
  assert.equal(normalizeDelay(151), 150);
  assert.equal(normalizeDelay(95.5), 95.5);
  assert.equal(normalizeDelay(30.14), 30.1);
  assert.equal(effectiveDelayRange("default", 30), "default");
  assert.equal(effectiveDelayRange("default", 60.1), "extended");
  assert.equal(effectiveDelayRange("extended", 30), "extended");
  assert.equal(delayRangeMax("default"), STANDARD_MAX_DELAY);
  assert.equal(delayRangeMax("extended"), MAX_DELAY);
  assert.equal(delayRangeStep("default"), 0.1);
  assert.equal(delayRangeStep("extended"), 0.5);
  assert.equal(formatBadgeDelay(30.5), "30.5s");
  assert.equal(formatBadgeDelay(120.4), "120s");
  assert.equal(formatBadgeDelay(120.6), "121s");
  for (const value of [NaN, Infinity, "30", null]) assert.throws(() => normalizeDelay(value));
});

test("initial 30 seconds is set before input; only one output; repeated start captures once", async () => {
  const f = fixture();
  try {
    const [first, second] = await Promise.all([f.engine.start(request), f.engine.start(request)]);
    assert.equal(first.phase, "running");
    assert.equal(second.active, true);
    assert.equal(f.captures(), 1);
    assert.deepEqual(f.log, ["source->delay", "delay->gain", "gain->out"]);
    assert.equal(f.engine.session.graph.delay.delayTime.value, 30);
    assert.equal(first.bufferRemaining, 30);
    f.context.currentTime = 30;
    assert.equal(f.engine.snapshot().bufferRemaining, 0);
  } finally { await f.engine.stop(); }
  assert.ok(f.log.indexOf("disconnect:gain") < f.log.indexOf("track:stop"));
  assert.equal(f.track.stops, 1);
  assert.equal(f.context.state, "closed");
});

test("increase pauses by the added delay while holding content; reset jumps and cancels the pause", () => {
  const log = [];
  const context = new Context(log);
  const graph = new DelayGraph(context, new Node(log, "source"), 30);
  context.currentTime = 100;
  graph.setDelay(35);
  assert.ok(Math.abs(graph.timing().pauseRemaining - 5.04) < 1e-8);
  const heldReadPosition = 100.02 - 30;
  for (const time of [100.1, 101, 103, 104.9]) {
    assert.ok(Math.abs(time - graph.tapAt(time) - heldReadPosition) < 1e-8);
  }
  assert.ok(graph.gain.gain.calls.some(call => call[0] === "set" && call[1] === 0 && Math.abs(call[2] - 105.04) < 1e-8));
  context.currentTime = 103;
  graph.setDelay(30.0);
  assert.ok(Math.abs(graph.transition.from - 32.98) < 1e-8);
  assert.equal(graph.timing().pauseRemaining, 0);
  context.currentTime = 103.1;
  assert.equal(graph.tapAt(context.currentTime), 30);
  assert.equal(graph.timing().transitionRemaining, 0);
  graph.setDelay(60);
  assert.ok(graph.gain.gain.calls.some(call => call[0] === "ramp" && call[1] === 0));
  assert.equal(graph.tapAt(134), 60);
  assert.equal(log.filter(line => line.endsWith("->out")).length, 1);
  graph.disconnect();
});

test("mute/unmute preserves stream and delay graph; ended releases resources", async () => {
  const f = fixture();
  await f.engine.start(request);
  const graph = f.engine.session.graph;
  f.track.muted = true; f.track.dispatchEvent(new Event("mute"));
  assert.equal(f.engine.snapshot().phase, "interrupted");
  assert.equal(f.engine.snapshot().active, true);
  f.track.muted = false; f.track.dispatchEvent(new Event("unmute"));
  assert.equal(f.engine.snapshot().phase, "running");
  assert.equal(f.engine.session.graph, graph);
  f.track.dispatchEvent(new Event("ended"));
  await tick();
  assert.equal(f.engine.snapshot().active, false);
  assert.equal(f.engine.snapshot().phase, "interrupted");
  assert.equal(f.track.stops, 1);
  assert.equal(f.captures(), 1);
});

test("stop during pending getUserMedia releases a late stream", async () => {
  let resolve;
  const f = fixture(stream => new Promise(done => { resolve = () => done(stream); }));
  const pending = f.engine.start(request);
  await f.engine.stop();
  resolve();
  await pending;
  assert.equal(f.track.stops, 1);
  assert.equal(f.engine.snapshot().active, false);
  assert.equal(f.context.state, "suspended");
});

test("getUserMedia rejection becomes readable terminal error", async () => {
  const f = fixture(() => { throw new DOMException("Denied", "NotAllowedError"); });
  const state = await f.engine.start(request);
  assert.equal(state.phase, "error");
  assert.equal(state.active, false);
  assert.match(state.error, /回到/);
  assert.match(state.error, /^\[AUD-010\].*\nNotAllowedError: Denied$/);
  assert.equal(errorText(new Error(state.error), "外层错误"), state.error);
});

test("context interruption resumes, failure makes exactly three attempts and releases", async () => {
  const f = fixture();
  await f.engine.start(request);
  f.context.state = "suspended";
  f.context.dispatchEvent(new Event("statechange"));
  await tick();
  assert.equal(f.context.state, "running");
  assert.equal(f.engine.snapshot().phase, "running");
  let attempts = 0;
  f.context.resume = async () => { attempts++; throw new Error("Device unavailable"); };
  f.context.state = "suspended";
  f.context.dispatchEvent(new Event("statechange"));
  await tick();
  assert.equal(attempts, 3);
  assert.equal(f.engine.snapshot().phase, "error");
  assert.match(f.engine.snapshot().error, /\[AUD-005\].*\nError: Device unavailable/);
  assert.equal(f.track.stops, 1);
});

test("timeout helper disposes a late resolved value", async () => {
  let disposed = false;
  await assert.rejects(withTimeout(new Promise(resolve => setTimeout(() => resolve("stream"), 20)), 2, () => { disposed = true; }), { name: "TimeoutError" });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(disposed, true);
});

test("adopt falls back to a fresh output when the pre-warmed context cannot start", async () => {
  const f = fixture();
  const broken = new Context(f.log);
  broken.resume = async () => { throw new Error("output device gone"); };
  const shadowStream = { getTracks: () => [f.track], getAudioTracks: () => [f.track] };
  const graph = new DelayGraph(broken, broken.createMediaStreamSource(shadowStream), 25, broken.destination, { muted: true });
  const videoTrack = new Track(f.log);
  videoTrack.enabled = false;
  const captureStream = { getTracks: () => [f.track, videoTrack], getAudioTracks: () => [f.track] };
  const adopted = await f.engine.adopt({
    stream: captureStream,
    context: broken,
    graph,
    tabId: 5,
    tabTitle: "Test",
    sessionId: "session1",
    delay: 25,
  });
  assert.equal(adopted.active, true);
  assert.equal(adopted.phase, "running");
  assert.equal(adopted.delay, 25);
  assert.equal(f.engine.session.context, f.context); // fresh context took over
  assert.notEqual(f.engine.session.graph, graph);
  assert.equal(broken.state, "closed"); // broken pre-warm released
  assert.equal(f.track.readyState, "live"); // capture kept
  await f.engine.stop();
  assert.equal(f.track.stops, 1);
  assert.equal(videoTrack.stops, 1);
  assert.equal(f.context.state, "closed");
});

test("muted shadow DelayGraph tracks delay silently and AudioEngine.adopt unmutes without recapturing", async () => {
  const f = fixture();
  await f.context.resume();
  const shadowStream = { getTracks: () => [f.track], getAudioTracks: () => [f.track] };
  const graph = new DelayGraph(f.context, f.context.createMediaStreamSource(shadowStream), 30, f.context.destination, { muted: true });
  assert.equal(graph.muted, true);
  assert.equal(graph.gain.gain.value, 0);
  f.context.currentTime = 35;
  graph.setDelay(25);
  assert.equal(graph.target, 25);
  assert.equal(graph.gain.gain.calls.some(call => call[0] === "ramp" && call[1] === 1), false);
  const videoTrack = new Track(f.log);
  videoTrack.enabled = false;
  const captureStream = { getTracks: () => [f.track, videoTrack], getAudioTracks: () => [f.track] };
  const adopted = await f.engine.adopt({
    stream: captureStream,
    context: f.context,
    graph,
    tabId: 5,
    tabTitle: "Test",
    sessionId: "session1",
    delay: 25,
  });
  assert.equal(f.captures(), 0);
  assert.equal(adopted.active, true);
  assert.equal(adopted.mode, "audio");
  assert.equal(adopted.phase, "running");
  assert.equal(adopted.delay, 25);
  assert.equal(adopted.bufferRemaining, 0);
  assert.equal(videoTrack.readyState, "live");
  assert.equal(graph.muted, false);
  assert.equal(graph.gain.gain.calls.some(call => call[0] === "ramp" && call[1] === 1), true);
  await f.engine.stop();
  assert.equal(f.track.stops, 1);
  assert.equal(videoTrack.stops, 1);
  assert.equal(f.context.state, "closed");
});
