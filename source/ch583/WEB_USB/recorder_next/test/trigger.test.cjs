'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const C = require('../src/core.js');

const root = path.join(__dirname, '..');
const coreSource = fs.readFileSync(path.join(root, 'src/core.js'), 'utf8');
const workerSource = fs.readFileSync(path.join(root, 'src/worker.js'), 'utf8');

function loadWorker({ pps = 1000, capacity = 64, calib = {
  k_bus_mv_per_code: 0.1, k_shunt_ma_per_code: 0.5,
} } = {}) {
  const messages = [];
  const commands = [];
  let now = 100;
  const mockContext = new Proxy({
    measureText: (s) => ({ width: String(s).length * 6 }),
  }, {
    get(target, key) {
      if (key in target) return target[key];
      return (...args) => commands.push([key, ...args]);
    },
    set(target, key, value) { target[key] = value; return true; },
  });
  class MockOffscreenCanvas {
    constructor(width, height) { this.width = width; this.height = height; }
    getContext() { return mockContext; }
    transferToImageBitmap() { return {}; }
  }
  const sandbox = {
    self: { postMessage: (message) => messages.push(JSON.parse(JSON.stringify(message))) },
    OffscreenCanvas: MockOffscreenCanvas,
    TextDecoder, TextEncoder,
    performance: { now: () => now },
    setTimeout: () => 0,
  };
  const context = vm.createContext(sandbox);
  sandbox.importScripts = () => vm.runInContext(coreSource, context, { filename: 'core.js' });
  vm.runInContext(workerSource, context, { filename: 'worker.js' });
  context.self.onmessage({ data: {
    type: 'init', cfg: { pairsPerSecond: pps, timeUs: 50000 }, capacity, calib,
  } });
  return { context, messages, commands, elapse: (ms) => { now += ms; } };
}

function pair(u, i = 0, dio = 0) { return { u, i, dio }; }

function sendFrame(context, samples, seq = null) {
  const prefix = seq == null ? 0 : 2;
  const payload = new Uint8Array(prefix + samples.length * 7);
  if (seq != null) { payload[0] = seq & 255; payload[1] = (seq >>> 8) & 255; }
  samples.forEach((s, n) => {
    const p = prefix + n * 7;
    payload[p] = s.u & 255;
    payload[p + 1] = (s.u >>> 8) & 255;
    payload[p + 2] = (s.u >>> 16) & 255;
    const i = s.i & 0xFFFFFF;
    payload[p + 3] = i & 255;
    payload[p + 4] = (i >>> 8) & 255;
    payload[p + 5] = (i >>> 16) & 255;
    payload[p + 6] = s.dio & 255;
  });
  const bytes = new Uint8Array(2 + payload.length);
  bytes[0] = payload.length;
  bytes[1] = seq == null ? 0x3A : 0x3B;
  bytes.set(payload, 2);
  context.self.onmessage({ data: { type: 'bytes', buffer: bytes.buffer } });
}

function sendPairs(context, samples) {
  for (let at = 0; at < samples.length; at += 30) sendFrame(context, samples.slice(at, at + 30));
}

function post(context, message) { context.self.onmessage({ data: message }); }
function matching(messages, type) { return messages.filter((m) => m.type === type); }
function render(context) { vm.runInContext('renderQueued = false; renderFrame()', context); }

const captureSettings = {
  source: 'i', edge: 'rising', level: 2, windowMs: 10, prePercent: 40,
};

test('trigger captures calibrated I edge with retained prehistory and complete post-window', () => {
  const { context, messages, commands } = loadWorker({ capacity: 64 });
  post(context, { type: 'trigger', id: 11, settings: captureSettings });
  assert.deepEqual(matching(messages, 'trigger-state').at(-1), {
    type: 'trigger-state', id: 11, phase: 'waiting', count: 0, abs: null,
    timeSeconds: null, windowMs: 10,
  });
  render(context);
  let frame = matching(messages, 'frame').at(-1);
  assert.deepEqual(frame.stats.trigger, { abs: null, count: 0 });
  assert.equal(frame.stats.windowAvg, null);
  assert.equal(frame.stats.from, 0);
  assert.equal(frame.stats.to, 0);

  post(context, { type: 'arm' });
  const currents = [0, 1, 1, 2, 2, 2, 3, 4, 5, 6, 7, 8, 9];
  sendPairs(context, currents.map((i, k) => pair(100 + k * 10, i, k & 1)));
  const phases = matching(messages, 'trigger-state').map((m) => m.phase);
  assert.deepEqual(phases.slice(-2), ['collecting', 'captured']);
  const captured = matching(messages, 'trigger-state').at(-1);
  assert.equal(captured.abs, 7);
  assert.equal(captured.timeSeconds, 0.007);
  assert.equal(captured.count, 10);

  render(context);
  frame = matching(messages, 'frame').at(-1);
  assert.deepEqual(frame.stats.trigger, { abs: 7, count: 10 });
  assert.equal(frame.stats.from, 3);
  assert.equal(frame.stats.to, 13);
  assert.equal(frame.stats.pps, 1000);
  assert.ok(frame.stats.windowAvg);
  assert.ok(commands.some(([name, text]) => name === 'fillText' && text === 'T'), 'T marker is drawn');

  post(context, { type: 'measure', id: 1, a: 3, b: 12 });
  const measurement = matching(messages, 'measurement').at(-1);
  assert.equal(measurement.a.pair, 3);
  assert.equal(measurement.b.pair, 12);
  assert.equal(measurement.range.pairs, 10);
  post(context, { type: 'measure-peaks', id: 2, from: frame.stats.from, to: frame.stats.to });
  assert.deepEqual(matching(messages, 'measurement-peaks').at(-1), {
    type: 'measurement-peaks', id: 2, a: 3, b: 12,
  });
  post(context, { type: 'sample', x: 0, width: 100 });
  assert.equal(matching(messages, 'sample').at(-1).sample.pair, 3);

  // Main ring wraps, but the independent trigger snapshot remains addressable.
  sendPairs(context, Array.from({ length: 100 }, (_, k) => pair(k, -k, 0)));
  post(context, { type: 'measure', id: 3, a: 3, b: 12 });
  assert.equal(matching(messages, 'measurement').at(-1).a.u, 130);
  assert.equal(matching(messages, 'measurement').at(-1).range.pairs, 10);
});

test('U/I calibrated thresholds and both DIO edges use previous/current transition', () => {
  const cases = [
    { source: 'u', edge: 'rising', level: 10, before: pair(99), at: pair(100) },
    { source: 'i', edge: 'falling', level: 1, before: pair(0, 3), at: pair(0, 2) },
    { source: 'd3', edge: 'rising', before: pair(0, 0, 0), at: pair(0, 0, 8) },
    { source: 'd3', edge: 'falling', before: pair(0, 0, 8), at: pair(0, 0, 0) },
  ];
  for (const [index, scenario] of cases.entries()) {
    const { context, messages } = loadWorker();
    const settings = { source: scenario.source, edge: scenario.edge, level: scenario.level,
      windowMs: 1.6, prePercent: 0 };
    post(context, { type: 'trigger', id: index, settings });
    post(context, { type: 'arm' });
    sendFrame(context, [scenario.before]);
    assert.equal(matching(messages, 'trigger-state').at(-1).phase, 'waiting',
      'first sample is not a trigger without a previous value');
    sendFrame(context, [scenario.at]);
    assert.equal(matching(messages, 'trigger-state').at(-1).phase, 'collecting');
    assert.equal(matching(messages, 'trigger-state').at(-1).abs, null);
    sendFrame(context, [scenario.at]);
    const captured = matching(messages, 'trigger-state').at(-1);
    assert.equal(captured.phase, 'captured');
    assert.equal(captured.abs, 1);
    assert.equal(captured.count, 2);
  }
});

test('trigger skips sequence-gap transitions, locks the viewport, and clears the snapshot on restart', () => {
  const { context, messages } = loadWorker();
  post(context, { type: 'trigger', id: 5, settings: {
    source: 'u', edge: 'rising', level: 10, windowMs: 1, prePercent: 0,
  } });
  post(context, { type: 'arm' });
  sendFrame(context, [pair(90)], 100);
  sendFrame(context, [pair(100)], 102); // seq discontinuity: do not trigger across it
  assert.equal(matching(messages, 'trigger-state').at(-1).phase, 'waiting');
  sendFrame(context, [pair(90)], 103);
  sendFrame(context, [pair(100), pair(100)], 104);
  assert.equal(matching(messages, 'trigger-state').at(-1).phase, 'captured');
  assert.equal(matching(messages, 'trigger-state').at(-1).abs, 3);
  render(context);
  const snapshotFrame = matching(messages, 'frame').at(-1);

  post(context, { type: 'viewport', setRange: [0, 1], view: { overlay: true } });
  assert.equal(vm.runInContext('view.overlay', context), true, 'view settings still apply');
  render(context);
  const lockedFrame = matching(messages, 'frame').at(-1);
  assert.equal(lockedFrame.stats.from, snapshotFrame.stats.from);
  assert.equal(lockedFrame.stats.to, snapshotFrame.stats.to);

  post(context, { type: 'finish' });
  assert.equal(matching(messages, 'trigger-state').at(-1).phase, 'stopped');
  assert.equal(matching(messages, 'trigger-state').at(-1).abs, 3);
  post(context, { type: 'arm' });
  assert.equal(matching(messages, 'trigger-state').at(-1).phase, 'waiting');
  assert.equal(matching(messages, 'trigger-state').at(-1).abs, null);
});

test('incomplete trigger window is discarded at finish; disabling returns to ordinary ring view', () => {
  const { context, messages } = loadWorker();
  post(context, { type: 'trigger', id: 6, settings: {
    source: 'u', edge: 'rising', level: 10, windowMs: 10, prePercent: 0,
  } });
  post(context, { type: 'arm' });
  sendPairs(context, [pair(90), pair(100), pair(110)]);
  assert.equal(matching(messages, 'trigger-state').at(-1).phase, 'collecting');
  assert.equal(matching(messages, 'trigger-state').at(-1).abs, null);
  post(context, { type: 'finish' });
  const stopped = matching(messages, 'trigger-state').at(-1);
  assert.equal(stopped.phase, 'stopped');
  assert.equal(stopped.abs, null);
  assert.equal(stopped.timeSeconds, null);
  post(context, { type: 'measure', id: 7, a: 0, b: 2 });
  assert.equal(matching(messages, 'measurement').at(-1).range, null);

  post(context, { type: 'trigger', id: 8, settings: null });
  assert.equal(matching(messages, 'trigger-state').at(-1).phase, 'off');
  post(context, { type: 'viewport', setRange: [0, 3] });
  post(context, { type: 'sample', x: 0, width: 100 });
  assert.equal(matching(messages, 'sample').at(-1).sample.pair, 0,
    'normal mode samples the main ring');
  render(context);
  assert.equal(matching(messages, 'frame').at(-1).stats.trigger, null);
  assert.equal(matching(messages, 'metrics').at(-1).all.pairs, 3);
});

test('repeating trigger preserves the last frame until the next complete window', () => {
  const { context, messages, elapse } = loadWorker();
  post(context, { type: 'trigger', id: 20, settings: {
    source: 'd1', edge: 'rising', windowMs: 8, prePercent: 50,
  } });
  post(context, { type: 'start' });
  const low = pair(90, 0, 0);
  const high = pair(110, 0, 2);
  const captures = () => matching(messages, 'trigger-state').filter((m) => m.phase === 'captured').map((m) => m.abs);
  // Index 1 is a front, but not enough history has been received yet.
  sendFrame(context, [low, high, low, low, low, high, high, high, high]);
  assert.deepEqual(captures(), [5]);
  render(context);
  assert.equal(matching(messages, 'frame').at(-1).stats.trigger.abs, 5);

  // A front during the frame holdoff does not schedule another paint.
  sendFrame(context, [low, high, high, high, high]);
  assert.equal(vm.runInContext('renderQueued', context), false);
  assert.deepEqual(captures(), [5]);

  elapse(34);
  sendFrame(context, [low, high, high]);
  assert.deepEqual(captures(), [5]);
  assert.equal(vm.runInContext('renderQueued', context), false);
  post(context, { type: 'metrics' });
  assert.equal(matching(messages, 'metrics').at(-1).from, 1, 'keep showing the first window during collection');
  sendFrame(context, [high, high]);
  assert.deepEqual(captures(), [5, 15]);
  render(context);
  assert.equal(matching(messages, 'frame').at(-1).stats.from, 11);
  assert.equal(matching(messages, 'frame').at(-1).stats.to, 19);

  post(context, { type: 'trigger', id: 21, settings: {
    source: 'd1', edge: 'rising', windowMs: 8, prePercent: 50,
  } });
  const reapplied = matching(messages, 'trigger-state').at(-1);
  assert.equal(reapplied.phase, 'waiting');
  assert.equal(reapplied.abs, 15);
  assert.equal(reapplied.count, 8);
  render(context);
  assert.equal(matching(messages, 'frame').at(-1).stats.from, 11,
    'same-size apply keeps the last completed frame as reference');

  elapse(34);
  sendFrame(context, [low, high]);
  post(context, { type: 'finish' });
  assert.equal(matching(messages, 'trigger-state').at(-1).abs, 15, 'incomplete third window does not replace the second');
  assert.deepEqual(captures(), [5, 15]);
});

test('held preview is a measurement/display reference until capture; axes follow split and overlay layouts', () => {
  const { context, messages, commands } = loadWorker({ capacity: 128 });
  post(context, { type: 'start' });
  sendPairs(context, Array.from({ length: 20 }, (_, k) => pair(500 + k * 20, k - 10, k & 1)));
  post(context, { type: 'finish' });
  post(context, { type: 'viewport', setRange: [5, 13] });
  post(context, { type: 'trigger', id: 30, settings: {
    source: 'i', edge: 'rising', level: 2, windowMs: 7.6, prePercent: 25, previewFrom: 5,
  } });
  assert.equal(matching(messages, 'trigger-state').at(-1).windowMs, 8,
    'fractional milliseconds are rounded to the closest sample count');
  post(context, { type: 'arm' });
  post(context, { type: 'trigger', id: 31, settings: {
    source: 'i', edge: 'rising', level: 2, windowMs: 7.6, prePercent: 25, previewFrom: 6,
  } });
  assert.equal(matching(messages, 'trigger-state').at(-1).phase, 'waiting');
  post(context, { type: 'trigger-level', id: 32, level: 2 });
  assert.equal(matching(messages, 'trigger-state').at(-1).phase, 'waiting');
  commands.length = 0;
  render(context);
  let frame = matching(messages, 'frame').at(-1);
  assert.equal(frame.stats.from, 5);
  assert.equal(frame.stats.to, 13);
  assert.deepEqual(frame.stats.trigger, { abs: null, count: 0 });
  assert.ok(frame.stats.windowAvg);
  assert.ok(frame.stats.levelAxes);
  assert.ok(!commands.some(([name, text]) => name === 'fillText' && text === 'T'),
    'preview has no trigger marker');
  let expected = vm.runInContext(`(() => {
    const source = displayStore(), range = displayRange(source), layout = chartLayout(range);
    const cols = source.buildColumns(range.from, range.to, Math.max(2, Math.floor(layout.plotWidth)));
    const scales = computeScales(cols);
    return { axes: {
      i: { min: scales.i.a, max: scales.i.b, top: layout.iArea.top, bottom: layout.iArea.bottom },
      u: { min: scales.u.a, max: scales.u.b, top: layout.uArea.top, bottom: layout.uArea.bottom },
    } };
  })()`, context).axes;
  for (const axis of ['i', 'u']) for (const key of ['min', 'max', 'top', 'bottom']) {
    assert.equal(frame.stats.levelAxes[axis][key], expected[axis][key]);
  }

  post(context, { type: 'sample', x: 0, width: 100 });
  assert.equal(matching(messages, 'sample').at(-1).sample.pair, 5);
  post(context, { type: 'measure', id: 33, a: 5, b: 12 });
  assert.equal(matching(messages, 'measurement').at(-1).range.pairs, 8);
  post(context, { type: 'measure-peaks', id: 34, from: 5, to: 13 });
  assert.deepEqual(matching(messages, 'measurement-peaks').at(-1), {
    type: 'measurement-peaks', id: 34, a: 5, b: 12,
  });
  assert.equal(matching(messages, 'metrics').at(-1).all.pairs, 20,
    'reference copying does not alter acquisition statistics');

  post(context, { type: 'viewport', setRange: [0, 1], view: { overlay: true } });
  render(context);
  frame = matching(messages, 'frame').at(-1);
  assert.equal(frame.stats.from, 5, 'trigger mode locks range changes');
  expected = vm.runInContext(`(() => {
    const source = displayStore(), range = displayRange(source), layout = chartLayout(range);
    const cols = source.buildColumns(range.from, range.to, Math.max(2, Math.floor(layout.plotWidth)));
    const scales = computeScales(cols);
    return { axes: {
      i: { min: scales.i.a, max: scales.i.b, top: layout.overlayArea.top, bottom: layout.overlayArea.bottom },
      u: { min: scales.u.a, max: scales.u.b, top: layout.overlayArea.top, bottom: layout.overlayArea.bottom },
    } };
  })()`, context).axes;
  for (const axis of ['i', 'u']) for (const key of ['min', 'max', 'top', 'bottom']) {
    assert.equal(frame.stats.levelAxes[axis][key], expected[axis][key]);
  }

  // First trigger replaces the preview with a real captured frame.
  sendPairs(context, [pair(1000, 0), pair(1020, 3), pair(1040, 5), pair(1060, 6),
    pair(1080, 7), pair(1100, 8), pair(1120, 9), pair(1140, 10)]);
  const captured = matching(messages, 'trigger-state').at(-1);
  assert.equal(captured.phase, 'captured');
  assert.equal(captured.abs, 22);
  assert.equal(captured.count, 8);
  render(context);
  frame = matching(messages, 'frame').at(-1);
  assert.equal(frame.stats.from, 20);
  assert.equal(frame.stats.to, 28);
  assert.deepEqual(frame.stats.trigger, { abs: 22, count: 8 });
  assert.ok(commands.some(([name, text]) => name === 'fillText' && text === 'T'));

  post(context, { type: 'trigger', id: 34, settings: {
    source: 'i', edge: 'rising', level: 2, windowMs: 3.1, prePercent: 0,
  } });
  render(context);
  frame = matching(messages, 'frame').at(-1);
  assert.equal(frame.stats.from, 0);
  assert.equal(frame.stats.to, 0, 'a previous frame with another N is not shown');
  assert.deepEqual(frame.stats.trigger, { abs: null, count: 0 });
});

test('fractional window rounds to at least one pair, accepts >2000ms, and rejects oversized snapshots', () => {
  assert.equal(C.MAX_TRIGGER_PAIRS, 250000);
  const { context, messages } = loadWorker({ pps: 1000, capacity: 64 });
  post(context, { type: 'trigger', id: 40, settings: {
    source: 'd0', edge: 'rising', windowMs: 0.6, prePercent: 90,
  } });
  assert.equal(matching(messages, 'trigger-state').at(-1).phase, 'waiting');
  assert.equal(matching(messages, 'trigger-state').at(-1).windowMs, 1,
    'rounded count has a one-pair minimum');
  post(context, { type: 'trigger', id: 41, settings: {
    source: 'd0', edge: 'rising', windowMs: 2.4, prePercent: 0,
  } });
  assert.equal(matching(messages, 'trigger-state').at(-1).windowMs, 2,
    '2.4 samples rounds to 2, not ceil(2.4)');
  post(context, { type: 'trigger', id: 42, settings: {
    source: 'd0', edge: 'rising', windowMs: 65.5, prePercent: 0,
  } });
  const tooLarge = matching(messages, 'trigger-state').at(-1);
  assert.equal(tooLarge.phase, 'invalid');
  assert.match(tooLarge.message, /Приблизьте график/);

  const overMax = loadWorker({ pps: 1000, capacity: 64 });
  vm.runInContext('store.capacity = C.MAX_TRIGGER_PAIRS + 1', overMax.context);
  post(overMax.context, { type: 'trigger', id: 44, settings: {
    source: 'd0', edge: 'rising', windowMs: C.MAX_TRIGGER_PAIRS + 1, prePercent: 0,
  } });
  assert.equal(matching(overMax.messages, 'trigger-state').at(-1).phase, 'invalid');
  assert.match(matching(overMax.messages, 'trigger-state').at(-1).message, /Приблизьте график/);

  const slow = loadWorker({ pps: 1, capacity: 64 });
  post(slow.context, { type: 'trigger', id: 43, settings: {
    source: 'd0', edge: 'rising', windowMs: 2500.4, prePercent: 0,
  } });
  assert.equal(matching(slow.messages, 'trigger-state').at(-1).phase, 'waiting',
    'durations above two seconds are allowed when their pair count fits');
  assert.equal(matching(slow.messages, 'trigger-state').at(-1).windowMs, 3000);
});

test('live analog trigger-level resets edge history, keeps reference, and never rearms stopped recording', () => {
  const { context, messages } = loadWorker();
  post(context, { type: 'trigger', id: 50, settings: {
    source: 'u', edge: 'rising', level: 10, windowMs: 2, prePercent: 0,
  } });
  post(context, { type: 'arm' });
  sendFrame(context, [pair(70)]);
  post(context, { type: 'trigger-level', id: 51, level: 8 });
  let state = matching(messages, 'trigger-state').at(-1);
  assert.equal(state.id, 51);
  assert.equal(state.phase, 'waiting');
  sendFrame(context, [pair(80)]);
  assert.equal(matching(messages, 'trigger-state').at(-1).phase, 'waiting',
    'the first sample after changing level only establishes a baseline');
  sendFrame(context, [pair(70), pair(80), pair(80)]);
  state = matching(messages, 'trigger-state').at(-1);
  assert.equal(state.id, 51);
  assert.equal(state.phase, 'captured');
  assert.equal(state.abs, 3);
  post(context, { type: 'finish' });
  post(context, { type: 'trigger-level', id: 52, level: 7 });
  state = matching(messages, 'trigger-state').at(-1);
  assert.equal(state.id, 52);
  assert.equal(state.phase, 'stopped');
  assert.equal(state.abs, 3);
});

test('invalid settings report invalid and leave ordinary viewing enabled', () => {
  const { context, messages } = loadWorker();
  post(context, { type: 'trigger', id: 9, settings: {
    source: 'd8', edge: 'rising', windowMs: 50, prePercent: 20,
  } });
  const state = matching(messages, 'trigger-state').at(-1);
  assert.equal(state.phase, 'invalid');
  assert.ok(state.message);
  assert.equal(state.abs, null);
  render(context);
  assert.equal(matching(messages, 'frame').at(-1).stats.trigger, null);
});
