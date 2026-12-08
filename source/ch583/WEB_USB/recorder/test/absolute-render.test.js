import test from 'node:test';
import assert from 'node:assert/strict';
import { RingPairStore, RingLodPyramid, ringSource } from '../ring.js';
import { buildColumns } from '../lod.js';
import { computeRendererScales, computeScales, dioLaneModel } from '../render.js';
import { makeMeta, openRecord, serializeParts } from '../recordfile.js';

function exactDioColumns(cols, source) {
  const expected = new Array(cols.columns).fill(null);
  const first = Math.max(source.start, Math.floor(cols.from));
  const end = Math.min(source.length, Math.ceil(cols.to));
  for (let k = first; k < end; k++) {
    const c0 = Math.min(cols.columns - 1, Math.max(0, Math.floor((k - cols.from) / cols.step)));
    const c1 = Math.min(cols.columns - 1, Math.max(c0, Math.floor((k + 1 - cols.from) / cols.step - 1e-9)));
    for (let c = c0; c <= c1; c++) expected[c] = source.dio(k);
  }
  return expected;
}

function assertExactLane(cols, source) {
  assert.equal(cols.raw, true);
  assert.ok(cols.dioExact);
  assert.ok(cols.dioExactValid);
  const expected = exactDioColumns(cols, source);
  for (let c = 0; c < cols.columns; c++) {
    assert.equal(!!cols.dioExactValid[c], expected[c] !== null, `valid flag col ${c}`);
    if (expected[c] !== null) assert.equal(cols.dioExact[c], expected[c], `DIO col ${c}`);
  }
  for (let bit = 0; bit < 8; bit++) {
    const model = dioLaneModel(cols, bit);
    assert.equal(model.activity.length, 0, 'fine zoom renders levels, not transition activity marks');
    const levels = new Array(cols.columns).fill(null);
    for (const run of model.levels) for (let c = run.x0; c <= run.x1; c++) levels[c] = run.on ? 1 : 0;
    for (let c = 0; c < cols.columns; c++) {
      const on = expected[c] === null ? null : (expected[c] & (1 << bit)) ? 1 : 0;
      assert.equal(levels[c], on, `level bit ${bit}, col ${c}`);
    }
  }
}

test('absolute fine-zoom DIO levels are exact for wrapped ring and offset-open source', async () => {
  const capacity = 256;
  const store = new RingPairStore(capacity);
  const pyramid = new RingLodPyramid(capacity);
  for (let k = 0; k < 512; k++) {
    const dio = ((k * 53) ^ (k >> 2)) & 255;
    store.append(100 + k, -k, dio);
    pyramid.addPair(100 + k, -k, dio, k);
  }
  const ring = ringSource(store);
  const ringCols = buildColumns(pyramid, ring, { from: ring.start + 2, to: ring.start + 10, columns: 16 });
  assertExactLane(ringCols, ring);
  assert.ok(ringCols.dioExactValid.every(Boolean));

  const retention = { absolute_start_index: ring.start, received_total: store.totalReceived,
    evicted_pairs: store.evicted, absolute_start_seconds: ring.start / 1000 };
  const meta = makeMeta({ cfg: { time_us: 500 }, loss: { pairs: store.length } });
  meta.retention = retention;
  const file = await openRecord(new Blob(serializeParts(store, meta)));
  const offset = file.header.retention.absolute_start_index;
  const openedSource = { start: offset, length: offset + file.length,
    u: (k) => file.u(k - offset), i: (k) => file.i(k - offset), dio: (k) => file.dio(k - offset) };
  const openedPyramid = new RingLodPyramid(file.length);
  for (let k = 0; k < file.length; k++) openedPyramid.addPair(file.u(k), file.i(k), file.dio(k), offset + k);
  const openedCols = buildColumns(openedPyramid, openedSource,
    { from: offset + 2, to: offset + 10, columns: 16 });
  assertExactLane(openedCols, openedSource);
});

test('absolute ring rendering scale includes an isolated peak; legacy scale helper keeps clipping default', () => {
  const capacity = 4096;
  const store = new RingPairStore(capacity);
  const pyramid = new RingLodPyramid(capacity);
  for (let k = 0; k < capacity; k++) {
    const u = k === 2048 ? 1_000_000 : 1000;
    store.append(u, 10, 0);
    pyramid.addPair(u, 10, 0, k);
  }
  const source = ringSource(store);
  const cols = buildColumns(pyramid, source, { from: 0, to: capacity, columns: 1024 });
  const calib = { k_bus_mv_per_code: 1, k_shunt_ma_per_code: 1 };
  const fitted = computeRendererScales(cols, calib);
  assert.ok(fitted.u.a <= 1000 && fitted.u.b >= 1_000_000);
  assert.equal(fitted.u.clipped, false);
  const legacy = computeScales({ ...cols, absolute: false }, calib);
  assert.equal(legacy.u.clipped, true, 'pure legacy helper retains its quantile-clipping default');
});
