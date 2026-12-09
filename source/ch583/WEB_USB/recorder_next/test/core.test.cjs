'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const C = require('../src/core.js');

function dataAt(k) {
  return {
    u: (Math.imul(k, 7919) >>> 0) & 0xFFFFFF,
    i: ((Math.imul(k, 12345) >>> 0) & 0xFFFFFF) - 0x800000,
    d: (Math.imul(k, 37) >>> 0) & 255,
  };
}

function lcg(seed) {
  let x = seed >>> 0;
  return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 4294967296);
}

function brute(store, from, to) {
  const a = C.makeAcc();
  for (let k = from; k < to; k++) C.accAddSample(a, store.u(k), store.i(k), store.dio(k));
  return C.accResult(a);
}

function assertMetricsEqual(actual, expected, label) {
  const keys = ['pairs', 'minU', 'maxU', 'minI', 'maxI', 'avgU', 'avgI',
    'dioOr', 'dioAnd', 'dioChanges', 'dioChangedMask'];
  for (const key of keys) {
    assert.equal(actual[key], expected[key], `${label}: ${key}`);
  }
}

test('StreamParser: arbitrary fragmentation, signed I, command responses and UART', () => {
  const pairs = [];
  const frames = [];
  const uart = [];
  const statuses = [];
  const parser = new C.StreamParser({
    uartCommands: [0x3C],
    onPair: (u, i, dio) => pairs.push([u, i, dio]),
    onFrame: (cmd, payload) => frames.push([cmd, Array.from(payload)]),
    onUart: (payload) => uart.push(Array.from(payload)),
    onStatus: (s) => statuses.push(s),
  });

  const stream = [];
  // VER response payload (0x00): four bytes.
  stream.push(4, 0x00, 0x24, 0x10, 0x02, 0x01);
  // One 0x3A data frame with U=0xFFFFFF, I=-1, DIO=0xA5.
  stream.push(7, 0x3A, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xA5);
  // STA answer: blocks written=10, dropped=2.
  stream.push(8, 0x03, 10, 0, 0, 0, 2, 0, 0, 0);
  // Firmware UART frame 0x3C with raw payload.
  stream.push(3, 0x3C, 0x41, 0x42, 0x43);

  // One-byte fragmentation must not lose or join frames.
  for (const b of stream) parser.push(Uint8Array.of(b));
  // Same byte stream in one chunk.
  const p2 = new C.StreamParser({ uartCommands: [0x3C] });
  p2.push(Uint8Array.from(stream));
  assert.equal(p2.frames, 4);

  assert.deepEqual(pairs, [[0xFFFFFF, -1, 0xA5]]);
  assert.deepEqual(frames[0], [0x00, [0x24, 0x10, 0x02, 0x01]]);
  assert.equal(statuses[0].blocksWritten, 10);
  assert.equal(statuses[0].blocksDropped, 2);
  assert.deepEqual(uart, [[0x41, 0x42, 0x43]]);
  assert.equal(frames.length >= 3, true);
});

test('UART config packet, PVER support and strict reply validation', () => {
  const packet = C.encodeUartCfg(115200);
  assert.deepEqual(Array.from(packet), [4, 0x15, 0x00, 0xC2, 0x01, 0x00]);
  assert.deepEqual(Array.from(C.encodeUartCfg(0)), [4, 0x15, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(C.encodeUartCfg(300).slice(2)), [0x2C, 0x01, 0, 0]);
  assert.deepEqual(Array.from(C.encodeUartCfg(921600).slice(2)), [0x00, 0x10, 0x0E, 0x00]);
  assert.equal(C.validUartBaud(300), true);
  assert.equal(C.validUartBaud(921600), true);
  assert.equal(C.validUartBaud(0), false);
  assert.equal(C.validUartBaud(299), false);
  assert.equal(C.validUartBaud(115200.5), false);
  assert.throws(() => C.encodeUartCfg(299), RangeError);
  assert.throws(() => C.encodeUartCfg(921601), RangeError);
  assert.throws(() => C.encodeUartCfg(115200.5), RangeError);

  assert.equal(C.hasUartCapability(Uint8Array.of(3, 0, 0, 0)), false);
  assert.equal(C.hasUartCapability(Uint8Array.of(2, 0x02, 0, 0)), false);
  assert.equal(C.hasUartCapability(Uint8Array.of(3, 0x02, 0, 0)), true);
  assert.equal(C.hasUartCapability(Uint8Array.of(4, 0x02, 0, 0, 0)), true);
  assert.equal(C.hasUartCapability(Uint8Array.of(3, 0x02, 0)), false);
  assert.equal(C.hasUartCapability(null), false);
  const pverErrors = [];
  const oldParser = new C.StreamParser({ onFrame: (cmd, payload) => pverErrors.push([cmd, payload.length]) });
  oldParser.push(Uint8Array.of(0, 0x94));
  assert.deepEqual(pverErrors, [[0x94, 0]]);
  assert.equal(oldParser.deviceErrors, 0);

  const echoed = Uint8Array.of(0x00, 0xC2, 0x01, 0x00);
  assert.deepEqual(C.checkUartCfgReply({ cmd: 0x15, payload: echoed }, 115200), { ok: true, baud: 115200 });
  assert.equal(C.checkUartCfgReply({ cmd: 0x95, payload: new Uint8Array() }, 115200).ok, false);
  assert.equal(C.checkUartCfgReply({ cmd: 0x15, payload: echoed.subarray(1) }, 115200).ok, false);
  assert.equal(C.checkUartCfgReply({ cmd: 0x15, payload: Uint8Array.of(1, 0, 0, 0) }, 115200).ok, false);
  assert.equal(C.checkUartCfgReply(null, 115200).ok, false);
});

test('STA compatibility: 8/16-byte legacy and 28-byte UART counters', () => {
  const old8 = C.decodeStatus(Uint8Array.from({ length: 8 }, (_, i) => i + 1));
  assert.equal(old8.blocksWritten, 0x04030201);
  assert.equal(old8.blocksDropped, 0x08070605);
  assert.equal(old8.readsLostRing, null);
  assert.equal(old8.uartSwDroppedBytes, null);
  assert.equal(old8.uartHwOverruns, null);
  assert.equal(old8.uartLineErrors, null);

  const old16Payload = new Uint8Array(16);
  const old16View = new DataView(old16Payload.buffer);
  old16View.setUint32(0, 11, true);
  old16View.setUint32(4, 12, true);
  old16View.setUint32(8, 13, true);
  old16View.setUint32(12, 14, true);
  const old16 = C.decodeStatus(old16Payload);
  assert.equal(old16.i2cErrors, 14);
  assert.equal(old16.uartSwDroppedBytes, null);
  assert.equal(old16.uartHwOverruns, null);
  assert.equal(old16.uartLineErrors, null);

  const currentPayload = new Uint8Array(28);
  const currentView = new DataView(currentPayload.buffer);
  currentView.setUint32(16, 21, true);
  currentView.setUint32(20, 22, true);
  currentView.setUint32(24, 23, true);
  const current = C.decodeStatus(currentPayload);
  assert.equal(current.uartSwDroppedBytes, 21);
  assert.equal(current.uartHwOverruns, 22);
  assert.equal(current.uartLineErrors, 23);
});

test('StreamParser: mixed 0x3A samples and raw 0x3C UART payload', () => {
  const pairs = [];
  const uart = [];
  const parser = new C.StreamParser({
    onPair: (u, i, dio) => pairs.push([u, i, dio]),
    onUart: (bytes) => uart.push(Array.from(bytes)),
  });
  const mixed = Uint8Array.of(
    7, 0x3A, 0x34, 0x12, 0x00, 0xFF, 0xFF, 0xFF, 0xA5,
    4, 0x3C, 0xE2, 0x82, 0xAC, 0x00,
  );
  parser.push(mixed);
  assert.deepEqual(pairs, [[0x1234, -1, 0xA5]]);
  assert.deepEqual(uart, [[0xE2, 0x82, 0xAC, 0x00]]);
});

test('UTF-8 stream decoder carries a code point across UART packet boundaries', () => {
  const decoder = C.createUtf8StreamDecoder();
  assert.equal(decoder.decode(Uint8Array.of(0xE2)), '');
  assert.equal(decoder.decode(Uint8Array.of(0x82, 0xAC)), '€');
  assert.equal(decoder.flush(), '');
});

test('RingStore: 7-byte wrap keeps samples and exact metrics', () => {
  const cap = 1024;
  const store = new C.RingStore(cap);
  for (let k = 0; k < 5000; k++) {
    const { u, i, d } = dataAt(k);
    store.append(u, i, d);
  }
  assert.equal(store.capacity, cap);
  assert.equal(store.count, cap);
  assert.equal(store.startAbs, 5000 - cap);
  assert.equal(store.totalReceived, 5000);
  assert.equal(store.evicted, 5000 - cap);
  for (const k of [store.startAbs, store.startAbs + 1, 4000, 4999]) {
    const { u, i, d } = dataAt(k);
    assert.equal(store.u(k), u);
    assert.equal(store.i(k), i);
    assert.equal(store.dio(k), d);
  }

  const rnd = lcg(123);
  for (let n = 0; n < 60; n++) {
    const from = store.startAbs + Math.floor(rnd() * (store.count + 1));
    const to = from + Math.floor(rnd() * (store.endAbs - from + 1));
    const expected = brute(store, from, to);
    assertMetricsEqual(store.metrics(from, to), expected, `wrap range ${from}..${to}`);
  }
});

test('RingStore: resetAbsolute and partial first summary bucket stay exact', () => {
  for (const offset of [1, 63, 64, 65, 1000]) {
    const store = new C.RingStore(5000);
    store.resetAbsolute(offset);
    for (let k = 0; k < 4000; k++) {
      const { u, i, d } = dataAt(k + offset);
      store.append(u, i, d);
    }
    assert.equal(store.startAbs, offset);
    assert.equal(store.endAbs, offset + 4000);
    for (const span of [1, 63, 64, 65, 100, 1000, 3935]) {
      const from = Math.max(store.startAbs, store.endAbs - span);
      assertMetricsEqual(
        store.metrics(from, store.endAbs),
        brute(store, from, store.endAbs),
        `offset ${offset}, span ${span}`,
      );
    }
  }
});

test('buildColumns: aggregation preserves narrow DIO pulses and activity', () => {
  const store = new C.RingStore(200000);
  const pulseAt = 123456;
  for (let k = 0; k < 180000; k++) {
    const d = k === pulseAt ? 0x80 : ((k >> 6) & 1);
    store.append(1000 + (k & 127), (k & 255) - 128, d);
  }
  const cols = store.buildColumns(store.startAbs, store.endAbs, 1000);
  assert.equal(cols.raw, false);
  assert.ok(cols.step > C.BASE);
  let found = false;
  for (let c = 0; c < cols.columns; c++) {
    if ((cols.dioOr[c] & 0x80) && (cols.dioChangedMask[c] & 0x80)) {
      found = true;
      break;
    }
  }
  assert.equal(found, true, 'one-sample DIO7 pulse is visible in the overview');
});

test('UartLog: bounded circular payload and metadata', () => {
  const log = new C.UartLog(256, 16);
  const expected = [];
  for (let k = 0; k < 100; k++) {
    const bytes = Uint8Array.from({ length: 10 }, (_, j) => (k + j) & 255);
    log.append(k * 10, k / 1000, bytes, k & 3);
    expected.push(bytes);
    assert.ok(log.bytesUsed <= log.maxBytes);
    assert.ok(log.count <= log.maxPackets);
  }
  assert.equal(log.count, 16);
  for (let logical = 0; logical < log.count; logical++) {
    const got = log.read(logical, true);
    assert.deepEqual(Array.from(got), Array.from(expected[84 + logical]));
  }
  assert.equal(log.totalPackets, 100);
  assert.ok(log.droppedPackets >= 84);
});

test('standalone build is self-contained and debug-free', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.htm'), 'utf8');
  assert.ok(html.includes('new Worker'));
  assert.ok(html.includes('PPVIEW2'));
  assert.equal(/src="https?:\/\//.test(html), false);
  assert.equal(html.includes("type: 'debug'"), false);
  assert.equal(html.includes("importScripts('./core.js')"), false);
});

test('calibration: shunt 0.33 Ohm and INA228 VSHUNT ranges', () => {
  const normal = C.defaultCalibration();
  assert.equal(normal.shunt_ohm, 0.33);
  assert.equal(normal.shunt_range_mv, 163.84);
  assert.ok(Math.abs(normal.k_shunt_ma_per_code - 0.00001953125 / 0.33) < 1e-15);
  assert.ok(Math.abs(normal.shunt_full_scale_ma - 163.84 / 0.33) < 1e-9);

  const hi = C.defaultCalibration(0.33, 40.96);
  assert.equal(hi.shunt_range_mv, 40.96);
  assert.ok(Math.abs(hi.k_shunt_ma_per_code - normal.k_shunt_ma_per_code / 4) < 1e-15);
  assert.ok(Math.abs(hi.k_shunt_mv_per_code - normal.k_shunt_mv_per_code / 4) < 1e-15);
  assert.ok(Math.abs(hi.shunt_full_scale_ma - 40.96 / 0.33) < 1e-9);

  // Unknown values fall back to the safe ±163.84 mV range.
  assert.equal(C.defaultCalibration(0.33, 123).shunt_range_mv, 163.84);
});

test('CFG packet: ADCRANGE bit follows the VSHUNT range selector', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'app.js'), 'utf8');
  const speeds = app.slice(app.indexOf('const SPEEDS'), app.indexOf('const worker ='));
  const fn = app.slice(app.indexOf('function buildCfgPacket()'), app.indexOf('function onDeviceFrame'));
  const make = (rangeMv) => {
    const context = {};
    vm.createContext(context);
    const prefix = 'const state = { cfg: { timeUs: 84, clkKhz: 1300, pktcnt: 20, shuntOhm: 0.33, '
      + 'shuntRangeMv: ' + rangeMv + ' } }; const CMD = { CFG: 1 };\n';
    vm.runInContext(prefix + speeds + fn + '\nthis.packet = buildCfgPacket();', context);
    return context.packet;
  };
  const normal = make(163.84);
  const high = make(40.96);
  assert.equal(normal.length, 40);
  // init[2] starts at byte 8 + 2 * 4; data is the little-endian word.
  assert.equal(normal[16], 0x80);
  assert.equal(normal[17], 0x00);
  assert.equal(normal[18], 0x00);
  assert.equal(normal[19], 0x00);
  assert.equal(high[18], 0x10);
  assert.equal(high[19], 0x00);
});
