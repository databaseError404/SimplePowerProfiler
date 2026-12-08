import test from 'node:test';
import assert from 'node:assert/strict';
import { Recorder } from '../recorder.js';
import { serializeToBlob, openRecord } from '../recordfile.js';
import { packFrames, cfgFrame, statusFrame } from './synth.js';

test('capture pair gate keeps parsing commands but freezes the RAM snapshot after stop', async () => {
  const rec = new Recorder({ pktcnt: 20, timeUs: 84, clkKhz: 1300 });
  const first = [{ u: 123, i: -4, dio: 3 }, { u: 456, i: 7, dio: 5 }];
  const later = [{ u: 999, i: -9, dio: 1 }];
  rec.push(cfgFrame({ pktcnt: 20, timeUs: 84, clkKhz: 1300 }));
  rec.push(packFrames(first));
  assert.equal(rec.store.length, 2);
  const liveSnapshot = serializeToBlob(rec.store, rec.meta());

  rec.acceptPairs = false;
  rec.push(cfgFrame({ pktcnt: 0, timeUs: 84, clkKhz: 1300 }));
  rec.push(statusFrame(1, 0));
  assert.equal(rec.cfgEcho.pktcnt, 0, 'command replies remain parsed after pair ingestion stops');
  rec.stop();
  rec.push(packFrames(later));
  assert.equal(rec.store.length, 2, 'later bytes cannot alter captured pairs');

  const liveFile = await openRecord(liveSnapshot);
  assert.equal(liveFile.length, 2, 'live save is a stable point-in-time snapshot');
  const file = await openRecord(serializeToBlob(rec.store, rec.meta()));
  assert.equal(file.length, 2, 'save snapshot has exactly the frozen pair count');
  assert.deepEqual(file.get(0), first[0]);
  assert.deepEqual(file.get(1), first[1]);
});
