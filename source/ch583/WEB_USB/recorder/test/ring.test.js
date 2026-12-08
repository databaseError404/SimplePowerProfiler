import test from 'node:test';
import assert from 'node:assert/strict';
import { Recorder } from '../recorder.js';
import { RingPairStore, RingLodPyramid, ringSource } from '../ring.js';
import { rawMetrics, windowExtrema } from '../metrics.js';
import { openRecord } from '../recordfile.js';
import { packRange, valueAt } from './synth.js';
import { Viewport } from '../viewport.js';

function ringRecorder(capacity) {
  const store = new RingPairStore(capacity);
  const pyramid = new RingLodPyramid(capacity);
  const rec = new Recorder({ store, pyramid, chunkPairs: 64, timeUs: 1000, pktcnt: 20 });
  return { rec, store, pyramid, source: ringSource(store) };
}

test('ring retains newest data in chronological order and .pprec records absolute offset', async () => {
  const { rec, store } = ringRecorder(128);
  rec.push(packRange(0, 900, { pktcnt: 20 }));
  assert.equal(store.length, 128);
  assert.equal(store.totalReceived, 900);
  assert.equal(store.evicted, 772);
  for (let k = 0; k < 128; k++) assert.deepEqual(store.get(k), valueAt(772 + k));
  const blob = new Blob(rec.fileParts());
  const file = await openRecord(blob);
  assert.equal(file.length, 128);
  assert.deepEqual(file.get(0), valueAt(772));
  assert.deepEqual(file.get(127), valueAt(899));
  assert.equal(file.header.counts.pairs, 128);
  assert.equal(file.header.retention.received_total, 900);
  assert.equal(file.header.retention.evicted_pairs, 772);
  assert.equal(file.header.retention.absolute_start_index, 772);
  assert.equal(store.parts().reduce((n, p) => n + p.count, 0), 128);
});

test('bounded ring LOD memory plateaus while metrics/extrema/DIO remain exact through many wraps', () => {
  const capacity = 1024;
  const { rec, store, pyramid, source } = ringRecorder(capacity);
  const allocated = { store: store.bytes, lod: pyramid.bytes };
  rec.push(packRange(0, 100_000, { pktcnt: 20 }));
  assert.equal(store.length, capacity);
  assert.equal(store.totalReceived, 100_000);
  assert.equal(store.evicted, 100_000 - capacity);
  assert.deepEqual({ store: store.bytes, lod: pyramid.bytes }, allocated);
  const raw = rawMetrics(source, source.start, source.length);
  const fast = windowExtrema(pyramid, source, source.start, source.length);
  assert.equal(fast.minU, raw.minU);
  assert.equal(fast.maxU, raw.maxU);
  assert.equal(fast.minI, raw.minI);
  assert.equal(fast.maxI, raw.maxI);
  assert.equal(fast.dioOr, raw.dioOr);
  assert.equal(fast.dioAnd, raw.dioAnd);
  assert.equal(fast.dioChanges, raw.dioChanges);
  assert.equal(pyramid.totalsFor(source).pairs, capacity);
});

test('DIO transition on an exactly aligned wrap boundary excludes the evicted predecessor', () => {
  const { rec, store, pyramid, source } = ringRecorder(64);
  rec.push(packRange(0, 256, { pktcnt: 20 }));
  assert.equal(source.start % 64, 0);
  const raw = rawMetrics(source, source.start, source.length);
  const fast = windowExtrema(pyramid, source, source.start, source.length);
  assert.equal(fast.dioChanges, raw.dioChanges);
});

test('absolute viewport auto-fit, manual window, follow-right, and eviction clamp', () => {
  const vp = new Viewport({ pairs: 150, startPair: 100, pairsPerSecond: 10 });
  vp.fit();
  assert.deepEqual([vp.from, vp.to, vp.startTime, vp.endTime], [100, 150, 10, 15]);
  vp.setRange(110, 130);
  const frozen = vp.setPairs(180, { startPair: 120 });
  assert.equal(frozen.evicted, true);
  assert.deepEqual([vp.from, vp.to], [120, 130], 'manual time-range clamps without following new data');
  vp.setFollowLatest(true);
  vp.setPairs(200, { startPair: 140 });
  assert.equal(vp.to, 200, 'follow-right tracks newest absolute sample');
  assert.equal(vp.from, 190, 'follow-right preserves zoom span');
  vp.fit();
  assert.deepEqual([vp.from, vp.to], [140, 200], 'auto-fit covers all currently retained samples');
});
