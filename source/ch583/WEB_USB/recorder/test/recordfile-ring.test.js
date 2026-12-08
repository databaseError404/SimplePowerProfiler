import test from 'node:test';
import assert from 'node:assert/strict';
import { RingPairStore } from '../ring.js';
import { PairStore } from '../store.js';
import { makeMeta, openRecord, serializeParts } from '../recordfile.js';
import { valueAt } from './synth.js';

async function roundTripRing(capacity, received, expectedParts) {
  const ring = new RingPairStore(capacity);
  for (let k = 0; k < received; k++) {
    const p = valueAt(k);
    ring.append(p.u, p.i, p.dio);
  }
  const meta = makeMeta({ cfg: { time_us: 84 }, loss: { pairs: ring.length } });
  meta.counts.pairs = ring.length;
  meta.retention = { received_total: ring.totalReceived, evicted_pairs: ring.evicted,
    absolute_start_index: ring.startAbs, absolute_start_seconds: ring.startAbs / (1e6 / 168) };
  const retained = Math.min(capacity, received);
  const offset = received - retained;
  const original = await openRecord(new Blob(serializeParts(ring, meta)));
  assert.equal(original.length, retained);
  assert.equal(original.header.counts.pairs, retained);
  assert.equal(original.header.retention.absolute_start_index, offset);
  assert.deepEqual(original.chunks.map((c) => c.count), expectedParts);

  // Exercise the chunk shape used by worker save-blob for an opened RecordFile.
  const openedParts = { length: original.length,
    parts: () => original.chunks.map(({ count, ud, iv }) => ({ count, ud, iv })) };
  const openedMeta = { ...original.header, counts: { ...original.header.counts, pairs: original.length } };
  const reOpened = await openRecord(new Blob(serializeParts(openedParts, openedMeta)));

  // Also verify the general RecordFile.toStore API rechunks uneven/oversized parts correctly.
  const normalized = original.toStore();
  assert.ok(normalized instanceof PairStore);
  assert.deepEqual(normalized.parts().map((p) => p.count), Array.from({ length: Math.ceil(retained / 65536) }, (_v, k) => Math.min(65536, retained - k * 65536)));
  const normalizedMeta = { ...original.header, counts: { ...original.header.counts, pairs: normalized.length } };
  const reOpenedFromStore = await openRecord(new Blob(serializeParts(normalized, normalizedMeta)));
  for (let k = 0; k < retained; k++) {
    const expected = valueAt(offset + k);
    assert.deepEqual(original.get(k), expected, `original chronological pair ${k}`);
    assert.deepEqual(reOpened.get(k), expected, `opened-file export pair ${k}`);
    assert.deepEqual(reOpenedFromStore.get(k), expected, `toStore export pair ${k}`);
  }
  for (const file of [reOpened, reOpenedFromStore]) {
    assert.equal(file.header.counts.pairs, retained);
    assert.equal(file.header.retention.absolute_start_index, offset);
  }
}

test('opened ring .pprec saves oversized contiguous and wrapped chunks completely', async () => {
  await roundTripRing(180_000, 150_000, [150_000]);
  await roundTripRing(180_000, 270_000, [90_000, 90_000]);
});
