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
const currents = [5, 5, -4, 10, 10, -1, 7, 10, 3, 0, 10, -1, 2, 4, 8, 1];

function loadWorker() {
  const messages = [];
  const mockContext = new Proxy({ measureText: (s) => ({ width: String(s).length * 6 }) }, {
    get(target, key) { return key in target ? target[key] : () => {}; },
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
    performance: { now: () => 0 },
    setTimeout: () => 0,
  };
  const context = vm.createContext(sandbox);
  sandbox.importScripts = () => vm.runInContext(coreSource, context, { filename: 'core.js' });
  vm.runInContext(workerSource, context, { filename: 'worker.js' });
  vm.runInContext(`
    cfg = { ...cfg, timeUs: 50000, pairsPerSecond: 10 };
    calib = { k_bus_mv_per_code: 2, k_shunt_ma_per_code: 0.5 };
    resetStore(128);
    for (let k = 0; k < ${currents.length}; k++) {
      store.append(100 + k * 10, ${JSON.stringify(currents)}[k], k & 1);
    }
    vp = { from: 2.2, to: 10.2, autoAll: false, follow: false };
  `, context);
  return { context, messages };
}

function close(actual, expected, tolerance = 1e-12) {
  assert.ok(Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)),
    `${actual} != ${expected}`);
}

test('measurement summarizes inclusive cursor interval, signed deltas and trapezoid charge', () => {
  const { context, messages } = loadWorker();
  context.self.onmessage({ data: { type: 'measure', id: 21, a: 6, b: 3 } });
  const result = messages.at(-1);
  assert.equal(result.type, 'measurement');
  assert.equal(result.id, 21);
  assert.equal(result.a.pair, 6);
  assert.equal(result.a.timeSeconds, 0.6);
  assert.equal(result.a.i, 7);
  assert.equal(result.a.i_mA, 3.5);
  assert.equal(result.b.pair, 3);
  assert.equal(result.range.pairs, 4);
  assert.equal(result.range.dtSeconds, 0.3);
  assert.equal(result.range.deltaU_mV, -60);
  assert.equal(result.range.deltaI_mA, 1.5);

  const first = 3, last = 6;
  const u = Array.from({ length: last - first + 1 }, (_, j) => (100 + (first + j) * 10) * 2);
  const i = currents.slice(first, last + 1).map((v) => v * 0.5);
  const products = currents.slice(first, last + 1)
    .map((v, j) => (100 + (first + j) * 10) * v / 1000);
  assert.equal(result.range.minU_mV, Math.min(...u));
  assert.equal(result.range.maxU_mV, Math.max(...u));
  close(result.range.avgU_mV, u.reduce((sum, v) => sum + v, 0) / u.length);
  assert.equal(result.range.minI_mA, Math.min(...i));
  assert.equal(result.range.maxI_mA, Math.max(...i));
  close(result.range.avgI_mA, i.reduce((sum, v) => sum + v, 0) / i.length);
  close(result.range.avgPower_mW, products.reduce((sum, v) => sum + v, 0) / products.length);
  close(result.range.charge_mAh,
    (currents.slice(first, last + 1).reduce((sum, v) => sum + v, 0)
      - (currents[first] + currents[last]) / 2) * 0.5 / (10 * 3600));
  assert.equal(result.range.dioChanges, 3);
});

test('measurement nulls missing or evicted cursors; coincident cursor charge is zero', () => {
  const { context, messages } = loadWorker();
  context.self.onmessage({ data: { type: 'measure', id: 'same', a: 4, b: 4 } });
  const same = messages.at(-1);
  assert.equal(same.range.pairs, 1);
  assert.equal(same.range.dtSeconds, 0);
  assert.equal(same.range.charge_mAh, 0);
  assert.equal(same.range.deltaU_mV, 0);
  assert.equal(same.range.deltaI_mA, 0);

  context.self.onmessage({ data: { type: 'measure', id: 'bad', a: null, b: 4 } });
  const missing = messages.at(-1);
  assert.equal(missing.a, null);
  assert.equal(missing.b.pair, 4);
  assert.equal(missing.range, null);

  vm.runInContext(`resetStore(64); for (let k = 0; k < 70; k++) store.append(k, k - 30, 0);`, context);
  context.self.onmessage({ data: { type: 'measure', id: 'evicted', a: 5, b: 69 } });
  const evicted = messages.at(-1);
  assert.equal(evicted.a, null);
  assert.equal(evicted.b.pair, 69);
  assert.equal(evicted.range, null);
});

test('visible metrics and frame average use ceil(from)..ceil(to)-1 and always include calibration', () => {
  const { context, messages } = loadWorker();
  context.self.onmessage({ data: { type: 'viewport', setRange: [2.2, 10.2] } });
  context.self.onmessage({ data: { type: 'metrics', withAvg: false } });
  const msg = messages.filter((m) => m.type === 'metrics').at(-1);
  assert.ok(msg);
  assert.deepEqual(msg.calib, { k_bus_mv_per_code: 2, k_shunt_ma_per_code: 0.5 });
  // [2.2,10.2) -> samples 3..10 inclusive.
  const selectedI = currents.slice(3, 11);
  close(msg.win.avgI, selectedI.reduce((sum, v) => sum + v, 0) / selectedI.length);
  assert.notEqual(msg.win.avgI, null, 'withAvg:false must not suppress averages');

  vm.runInContext('renderFrame()', context);
  const frame = messages.filter((m) => m.type === 'frame').at(-1);
  assert.equal(frame.stats.pps, 10);
  close(frame.stats.windowAvg.u_mV, (100 + (3 + 10) / 2 * 10) * 2);
  close(frame.stats.windowAvg.i_mA, selectedI.reduce((sum, v) => sum + v, 0) / selectedI.length * 0.5);
});

test('measure-peaks returns first exact extrema indices in clipped time window', () => {
  const { context, messages } = loadWorker();
  context.self.onmessage({ data: { type: 'measure-peaks', id: 7, from: 2.2, to: 10.2 } });
  assert.deepEqual(messages.at(-1), { type: 'measurement-peaks', id: 7, a: 5, b: 3 });

  context.self.onmessage({ data: { type: 'measure-peaks', id: 8, from: -100, to: -10 } });
  assert.deepEqual(messages.at(-1), { type: 'measurement-peaks', id: 8, a: null, b: null });
});

test('summary sum of products and first-peak search are exact without scanning a large interval', () => {
  const store = new C.RingStore(100000);
  for (let k = 0; k < 100000; k++) {
    store.append(1000 + (k % 17), (k % 101) - 50, 0);
  }
  let expected = 0;
  for (let k = 1000; k < 2000; k++) expected += store.u(k) * store.i(k);
  const acc = store.summarizeExact(1000, 2000);
  assert.equal(acc.sumUI, expected);

  let rawPairs = 0;
  const addRawRange = store._addRawRange.bind(store);
  store._addRawRange = (out, from, to) => { rawPairs += to - from; addRawRange(out, from, to); };
  const peaks = store.currentExtremaIndices(0, 100000);
  assert.ok(peaks.minIndex >= 0 && peaks.minIndex < 100000);
  assert.ok(peaks.maxIndex >= 0 && peaks.maxIndex < 100000);
  assert.ok(rawPairs < 10000, `peak lookup visited ${rawPairs} raw pairs`);
});

test('memory estimate accounts for the product sum in every summary slot', () => {
  const estimate = C.estimateStorage(3000000);
  assert.equal(estimate.rawBytes, estimate.capacity * 7);
  assert.equal(estimate.summaryBytes % 53, 0);
  assert.equal(estimate.totalBytes, estimate.rawBytes + estimate.summaryBytes);
});
