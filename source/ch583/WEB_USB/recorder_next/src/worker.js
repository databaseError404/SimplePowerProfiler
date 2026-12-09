/* global PPCore, importScripts */
/*
 * Capture, storage, decimation and rendering worker.
 *
 * The page only reads Web Serial (a SerialPort cannot be moved into a worker)
 * and transfers USB ArrayBuffers here. Everything that scales with recording
 * length lives in this thread: incremental parser, bounded 7-byte ring,
 * exact multiresolution summaries and the UART byte log.
 */
'use strict';

importScripts('./core.js');

const C = PPCore;
const CMD = C.CMD;

let store = null;
let uart = new C.UartLog(16 * 1024 * 1024, 100000);
let parser = null;
let cfg = { timeUs: 84, clkKhz: 1300, pktcnt: 20, shuntOhm: 0.33, shuntRangeMv: 163.84, uartCmd: 0x3C, uartFormat: 'raw' };
let calib = C.defaultCalibration();
let recording = false;
let acceptPairs = false;
let startedAt = 0;
let stoppedAt = 0;
let lastDio = null;
let latestAbs = -1;
let seqLast = null;
let seqGaps = 0;
let seqLost = 0;
let statusSnapshots = [];
let device = {};

let vp = { from: 0, to: 64, autoAll: true, follow: false };
let view = { width: 1000, height: 520, dpr: 1, showDio: true, showPoints: true, showRange: true, showGrid: true, overlay: false };
let canvas = null;
let ctx = null;
let canvasW = 0;
let canvasH = 0;
let renderQueued = false;
let lastRenderAt = 0;
let lastStatsAt = 0;
let lastUartFlushAt = 0;
let pendingUart = [];
let frameSeq = 0;
let avgRequested = false;

function post(msg, transfer) {
  self.postMessage(msg, transfer || []);
}

function pps() {
  const explicit = Number(cfg.pairsPerSecond);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  return 1e6 / (2 * (cfg.timeUs || 84));
}

function currentRange() {
  const start = store ? store.startAbs : 0;
  const end = store ? store.endAbs : 0;
  if (vp.autoAll) return { from: start, to: Math.max(start + 1, end) };
  let from = Math.max(start, vp.from);
  let to = Math.min(Math.max(start + 1, end), vp.to);
  if (to <= from) { from = start; to = Math.max(start + 1, end); }
  return { from, to };
}

function clampViewport() {
  if (!store) return;
  const start = store.startAbs;
  const end = Math.max(start + 1, store.endAbs);
  const total = end - start;
  if (vp.autoAll) {
    vp.from = start;
    vp.to = end;
    return;
  }
  let span = Math.min(total, Math.max(8, vp.to - vp.from));
  let from = vp.from;
  if (vp.follow) {
    from = end - span;
  } else if (from + span > end) {
    from = end - span;
  }
  if (from < start) from = start;
  if (from + span > end) span = end - from;
  vp.from = from;
  vp.to = from + span;
}

function noteSeq(seq) {
  if (seqLast !== null) {
    const gap = (seq - seqLast) & 0xFFFF;
    if (gap > 1) {
      seqGaps++;
      seqLost += gap - 1;
    }
  }
  seqLast = seq;
}

function configureParser() {
  parser = new C.StreamParser({
    uartCommands: [Number(cfg.uartCmd) || CMD.UART],
    onPair(u, i, dio) {
      if (!acceptPairs) return;
      const abs = store.totalReceived;
      store.append(u, i, dio);
      latestAbs = abs;
      lastDio = dio;
    },
    onUart(payload, cmd) {
      receiveUart(payload, cmd);
    },
    onSeq: noteSeq,
    onStatus(counters) {
      statusSnapshots.push({ counters, at: C.now(), pairs: store.totalReceived });
      if (statusSnapshots.length > 32) statusSnapshots.shift();
    },
    onMisalign(size, cmd) {
      addEvent('misalign', { size, cmd });
    },
    onDeviceError(cmd) {
      addEvent('device_error', { cmd });
    },
    onFrame(cmd, payload) {
      if (cmd === CMD.CFG && payload.length >= 6) {
        device.cfgEcho = {
          pktcnt: payload[0],
          multiplier: payload[1],
          time_us: payload[2] | (payload[3] << 8),
          clk_khz: payload[4] | (payload[5] << 8),
        };
      } else if (cmd === CMD.VER && payload.length >= 4) {
        device.dev_id = payload[0] | (payload[1] << 8);
        device.ver = payload[2] | (payload[3] << 8);
      }
      post({ type: 'frame-cmd', cmd, payload });
    },
  });
}

function resetStore(capacity) {
  const safe = Math.max(64, Math.floor(capacity || 1));
  store = new C.RingStore(safe);
  acceptPairs = false;
  recording = false;
  startedAt = 0;
  stoppedAt = 0;
  uart = new C.UartLog(16 * 1024 * 1024, 100000);
  pendingUart = [];
  latestAbs = -1;
  lastDio = null;
  seqLast = null;
  seqGaps = 0;
  seqLost = 0;
  statusSnapshots = [];
  avgRequested = false;
  device = {};
  vp = { from: 0, to: Math.max(1, store.endAbs), autoAll: true, follow: false };
  configureParser();
}

function addEvent(type, data) {
  if (!store) return;
  post({ type: 'event', eventType: type, data, t: C.now() - startedAt });
}

function receiveUart(payload, cmd) {
  // Current firmware has no UART data command yet. The default adapter treats
  // the complete payload as bytes, so the web side is useful as soon as a
  // firmware ID is agreed; an indexed format can be selected without changing
  // either the ring or renderer.
  let abs = latestAbs;
  let data = payload;
  let flags = 0;
  const format = cfg.uartFormat || 'raw';
  if (format === 'u16seq+raw' && payload.length >= 2) {
    const seq = payload[0] | (payload[1] << 8);
    noteSeq(seq);
    data = payload.subarray(2);
  } else if (format === 'u32abs+raw' && payload.length >= 4) {
    abs = (payload[0] | (payload[1] << 8) | (payload[2] << 16) | (payload[3] << 24)) >>> 0;
    data = payload.subarray(4);
  } else if (format === 'u32seq+raw' && payload.length >= 4) {
    const seq = (payload[0] | (payload[1] << 8) | (payload[2] << 16) | (payload[3] << 24)) >>> 0;
    noteSeq(seq & 0xFFFF);
    data = payload.subarray(4);
  }
  if (abs < 0) abs = 0;
  const t = abs / pps();
  uart.append(abs, t, data, flags);
  pendingUart.push({ abs, t, data: new Uint8Array(data), flags });
}

function queueRecentUart(limit = 500) {
  const begin = Math.max(0, uart.count - limit);
  for (let logical = begin; logical < uart.count; logical++) {
    const idx = uart.metaIndex(logical);
    pendingUart.push({
      abs: uart.abs[idx],
      t: uart.time[idx],
      data: uart.read(logical, true),
      flags: uart.flags[idx],
    });
  }
}

function flushUart(force = false) {
  if (!pendingUart.length) return;
  const now = C.now();
  if (!force && now - lastUartFlushAt < 100) return;
  lastUartFlushAt = now;
  const items = pendingUart;
  pendingUart = [];
  let total = 0;
  for (const it of items) total += it.data.length;
  const joined = new Uint8Array(total);
  let at = 0;
  for (const it of items) {
    joined.set(it.data, at);
    it.offset = at;
    it.len = it.data.length;
    delete it.data;
    at += it.len;
  }
  post({ type: 'uart', buffer: joined.buffer, items, totalPackets: uart.totalPackets,
    droppedPackets: uart.droppedPackets, droppedBytes: uart.droppedBytes }, [joined.buffer]);
}

function stats() {
  if (!store) return null;
  const elapsed = startedAt ? ((stoppedAt || C.now()) - startedAt) / 1000 : 0;
  const rate = elapsed > 0 ? store.totalReceived / elapsed : 0;
  const st = {
    pairs: store.length,
    received: store.totalReceived,
    evicted: store.evicted,
    absoluteStart: store.startAbs,
    absoluteEnd: store.endAbs,
    storage: store.storageInfo(),
    elapsedSeconds: elapsed,
    pairsPerSecond: rate,
    lastDio,
    badFrames: parser ? parser.badFrames : 0,
    deviceErrors: parser ? parser.deviceErrors : 0,
    seqGaps,
    seqLost,
    uartPackets: uart.totalPackets,
    uartDroppedPackets: uart.droppedPackets,
    uartDroppedBytes: uart.droppedBytes,
    uartRetainedBytes: uart.bytesUsed,
    counters: statusSnapshots.length ? statusSnapshots[statusSnapshots.length - 1].counters : null,
  };
  if (statusSnapshots.length >= 2) {
    const a = statusSnapshots[0];
    const b = statusSnapshots[statusSnapshots.length - 1];
    const ca = a.counters;
    const cb = b.counters;
    if (ca.blocksWritten != null && cb.blocksWritten != null) {
      const produced = (cb.blocksWritten - ca.blocksWritten) * Math.floor(cfg.pktcnt / 2);
      const received = b.pairs - a.pairs;
      st.loss = {
        blocksWritten: cb.blocksWritten - ca.blocksWritten,
        blocksDropped: (cb.blocksDropped || 0) - (ca.blocksDropped || 0),
        missingPairsUpperBound: Math.max(0, produced - received),
      };
    }
  }
  return st;
}

function sendStats(force = false) {
  const t = C.now();
  if (!force && t - lastStatsAt < 250) return;
  lastStatsAt = t;
  post({ type: 'stats', stats: stats(), recording });
}

function computeScales(cols) {
  // Pixel-based quantiles would be wasteful. The extrema come from the same
  // exact summaries already prepared for the frame; padding keeps flat traces
  // visible. A single UI option can later switch to robust clipping.
  let uLo = Infinity, uHi = -Infinity, iLo = Infinity, iHi = -Infinity;
  for (let c = 0; c < cols.columns; c++) {
    if (!cols.count[c]) continue;
    if (cols.minU[c] < uLo) uLo = cols.minU[c];
    if (cols.maxU[c] > uHi) uHi = cols.maxU[c];
    if (cols.minI[c] < iLo) iLo = cols.minI[c];
    if (cols.maxI[c] > iHi) iHi = cols.maxI[c];
  }
  const ku = calib.k_bus_mv_per_code;
  const ki = calib.k_shunt_ma_per_code;
  const make = (lo, hi, k) => {
    if (!Number.isFinite(lo)) return { a: 0, b: 1 };
    let a = lo * k;
    let b = hi * k;
    const d = Math.max(Math.abs(b - a), Math.abs(b) * 1e-5, k * 4);
    return { a: a - d * 0.06, b: b + d * 0.06 };
  };
  return { u: make(uLo, uHi, ku), i: make(iLo, iHi, ki) };
}

function ymap(v, area, scale) {
  const y = area.bottom - ((v - scale.a) / Math.max(1e-12, scale.b - scale.a)) * (area.bottom - area.top);
  return Math.max(area.top, Math.min(area.bottom, y));
}

function drawGrid(area, scale, unit, digits) {
  ctx.font = '10px Consolas, monospace';
  ctx.textAlign = 'right';
  for (let k = 0; k <= 4; k++) {
    const v = scale.a + (scale.b - scale.a) * k / 4;
    const y = Math.round(ymap(v, area, scale)) + 0.5;
    if (view.showGrid) {
      ctx.fillStyle = 'rgba(255,255,255,.08)';
      for (let x = 2; x < view.width; x += 6) ctx.fillRect(x, y, 2, 1);
    }
    const label = v.toFixed(digits) + ' ' + unit;
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = 'rgba(16,18,21,.8)';
    ctx.fillRect(view.width - tw - 8, y - 11, tw + 6, 12);
    ctx.fillStyle = '#9aa7b3';
    ctx.fillText(label, view.width - 4, y - 2);
  }
  ctx.textAlign = 'left';
}

function drawSeries(cols, area, scale, which, color) {
  const minA = which === 'u' ? cols.minU : cols.minI;
  const maxA = which === 'u' ? cols.maxU : cols.maxI;
  const meanA = which === 'u' ? cols.meanU : cols.meanI;
  const k = which === 'u' ? calib.k_bus_mv_per_code : calib.k_shunt_ma_per_code;
  const n = cols.columns;

  if (view.showRange && cols.step > 1) {
    ctx.beginPath();
    let started = false;
    for (let c = 0; c < n; c++) {
      if (!cols.count[c]) continue;
      const y = ymap(minA[c] * k, area, scale);
      if (!started) { ctx.moveTo(c + 0.5, y); started = true; }
      else ctx.lineTo(c + 0.5, y);
    }
    for (let c = n - 1; c >= 0; c--) {
      if (!cols.count[c]) continue;
      ctx.lineTo(c + 0.5, ymap(maxA[c] * k, area, scale));
    }
    if (started) {
      ctx.closePath();
      ctx.globalAlpha = 0.16;
      ctx.fillStyle = color;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
  }

  ctx.strokeStyle = color;
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  let started = false;
  for (let c = 0; c < n; c++) {
    if (!cols.count[c]) continue;
    const y = ymap(meanA[c] * k, area, scale);
    if (!started) { ctx.moveTo(c + 0.5, y); started = true; }
    else ctx.lineTo(c + 0.5, y);
  }
  ctx.stroke();

  if (view.showPoints && cols.step <= 0.5) {
    const radius = cols.step <= 0.16 ? 2 : 1;
    ctx.fillStyle = color;
    for (let c = 0; c < n; c++) {
      if (!cols.count[c]) continue;
      const x = Math.round(c + 0.5);
      const y = Math.round(ymap(meanA[c] * k, area, scale));
      ctx.fillRect(x - radius, y - radius, radius * 2 + 1, radius * 2 + 1);
    }
  }
}

function drawDio(cols, area) {
  const laneH = (area.bottom - area.top) / 8;
  ctx.font = '9px Consolas, monospace';
  for (let bit = 0; bit < 8; bit++) {
    const mask = 1 << bit;
    const top = area.top + bit * laneH;
    const yHigh = top + laneH * 0.18;
    const yLow = top + laneH * 0.82;
    ctx.strokeStyle = '#252b33';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(top) + 0.5);
    ctx.lineTo(view.width, Math.round(top) + 0.5);
    ctx.stroke();
    ctx.fillStyle = '#81909e';
    ctx.fillText('D' + bit, 3, top + laneH - 2);

    ctx.strokeStyle = '#62d896';
    ctx.beginPath();
    let haveRun = false;
    let lastOn = false;
    let lastX = 0;
    for (let c = 0; c < cols.columns; c++) {
      if (!cols.count[c]) { haveRun = false; continue; }
      const exact = cols.step <= 1 && cols.dioExact && cols.dioExactValid[c];
      const changed = !exact && (cols.dioChangedMask[c] & mask);
      if (changed) {
        haveRun = false;
        ctx.fillStyle = (cols.dioAnd[c] & mask) ? '#62d896'
          : ((cols.dioOr[c] & mask) ? '#79dfff' : '#336348');
        ctx.fillRect(c, top + laneH * 0.35, 1, Math.max(2, laneH * 0.3));
        continue;
      }
      const on = exact ? ((cols.dioExact[c] & mask) !== 0) : ((cols.dioOr[c] & mask) !== 0);
      const y = on ? yHigh : yLow;
      if (!haveRun) {
        ctx.moveTo(c + 0.5, y);
        haveRun = true;
      } else {
        if (lastOn !== on) ctx.lineTo(c + 0.5, lastOn ? yHigh : yLow);
        ctx.lineTo(c + 1.5, y);
      }
      lastOn = on;
      lastX = c;
    }
    if (haveRun) ctx.lineTo(lastX + 1.5, lastOn ? yHigh : yLow);
    ctx.stroke();
  }
}

function drawTimeAxis(range, y) {
  const p = pps();
  const start = range.from / p;
  const end = range.to / p;
  const span = Math.max(1e-9, end - start);
  const targets = [0.0001, 0.0002, 0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05,
    0.1, 0.2, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600, 1800];
  let step = targets[targets.length - 1];
  for (const t of targets) if (span / t <= 9) { step = t; break; }
  ctx.font = '10px Consolas, monospace';
  ctx.textAlign = 'center';
  for (let t = Math.ceil(start / step) * step; t <= end + 1e-12; t += step) {
    const x = Math.round((t * p - range.from) / (range.to - range.from) * view.width) + 0.5;
    ctx.strokeStyle = 'rgba(255,255,255,.045)';
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, view.height * 0.68);
    ctx.stroke();
    const label = step < 1 ? t.toFixed(step < 0.01 ? 4 : 3) + ' с' : t.toFixed(step < 10 ? 1 : 0) + ' с';
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = 'rgba(16,18,21,.85)';
    ctx.fillRect(x - tw / 2 - 3, y - 9, tw + 6, 12);
    ctx.fillStyle = '#9aa7b3';
    ctx.fillText(label, x, y + 1);
  }
  ctx.textAlign = 'left';
}

function drawOverview(range, area) {
  ctx.fillStyle = '#0b0d10';
  ctx.fillRect(0, area.top, view.width, area.bottom - area.top);
  if (!store || !store.length) return;
  const cols = store.buildColumns(store.startAbs, store.endAbs, Math.max(2, Math.floor(view.width / 2)));
  let lo = Infinity, hi = -Infinity;
  const k = calib.k_bus_mv_per_code;
  for (let c = 0; c < cols.columns; c++) {
    if (!cols.count[c]) continue;
    lo = Math.min(lo, cols.minU[c] * k);
    hi = Math.max(hi, cols.maxU[c] * k);
  }
  if (Number.isFinite(lo)) {
    const span = Math.max(1e-9, hi - lo);
    ctx.strokeStyle = '#4fa3ff';
    ctx.lineWidth = 1;
    ctx.beginPath();
    const pw = view.width / cols.columns;
    for (let c = 0; c < cols.columns; c++) {
      if (!cols.count[c]) continue;
      const y0 = area.bottom - (cols.minU[c] * k - lo) / span * (area.bottom - area.top);
      const y1 = area.bottom - (cols.maxU[c] * k - lo) / span * (area.bottom - area.top);
      ctx.moveTo(c * pw + 0.5, y0);
      ctx.lineTo(c * pw + 0.5, y1);
    }
    ctx.stroke();
  }
  const total = Math.max(1, store.endAbs - store.startAbs);
  const x0 = (range.from - store.startAbs) / total * view.width;
  const x1 = (range.to - store.startAbs) / total * view.width;
  ctx.strokeStyle = '#4fa3ff';
  ctx.strokeRect(Math.max(0, x0) + 0.5, area.top + 0.5, Math.max(2, x1 - Math.max(0, x0) - 1), area.bottom - area.top - 1);
  ctx.fillStyle = '#778592';
  ctx.font = '10px Consolas, monospace';
  ctx.fillText('обзор', 4, area.bottom - 3);
}

function drawUartMarkers(range, area) {
  if (!uart.count || !store) return;
  const draw = [];
  const result = uart.forEachInRange(range.from, range.to, (abs, t, logical, idx, total) => {
    draw.push({ abs, t, logical });
  }, 250);
  if (!draw.length) return;
  ctx.strokeStyle = 'rgba(197,133,255,.55)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (const m of draw) {
    const x = Math.round((m.abs - range.from) / Math.max(1, range.to - range.from) * view.width) + 0.5;
    ctx.moveTo(x, area.top);
    ctx.lineTo(x, area.bottom);
  }
  ctx.stroke();
  if (result.total > result.visited) {
    ctx.fillStyle = '#c585ff';
    ctx.font = '10px Consolas, monospace';
    ctx.fillText('UART: ' + result.total + ' пакетов (показаны не все)', 6, area.top + 11);
  }
}

function ensureCanvas() {
  if (typeof OffscreenCanvas === 'undefined') return false;
  const w = Math.max(1, Math.round(view.width * view.dpr));
  const h = Math.max(1, Math.round(view.height * view.dpr));
  if (!canvas) canvas = new OffscreenCanvas(w, h);
  if (canvasW !== w || canvasH !== h) {
    canvas.width = w;
    canvas.height = h;
    canvasW = w;
    canvasH = h;
  }
  ctx = canvas.getContext('2d');
  ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
  return true;
}

function renderFrame(extra = {}) {
  if (!store) return;
  if (!ensureCanvas()) {
    post({ type: 'fatal', message: 'OffscreenCanvas недоступен. Нужен актуальный Chrome/Edge.' });
    return;
  }
  clampViewport();
  const range = currentRange();
  const t0 = C.now();
  const cols = range.to > range.from
    ? store.buildColumns(range.from, range.to, Math.max(2, Math.floor(view.width)))
    : null;
  const t1 = C.now();

  ctx.fillStyle = '#101215';
  ctx.fillRect(0, 0, view.width, view.height);
  const h = view.height;
  const panel = { top: 0, bottom: h * 0.66 };
  const uArea = view.overlay ? panel : { top: 0, bottom: h * 0.305 };
  const iArea = view.overlay ? null : { top: h * 0.345, bottom: h * 0.66 };
  const dioArea = { top: h * 0.68, bottom: h * 0.875 };
  const overviewArea = { top: h * 0.905, bottom: h };
  const divider = h * 0.325;

  ctx.strokeStyle = '#262c34';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0.5, panel.bottom - 0.5);
  ctx.lineTo(view.width - 0.5, panel.bottom - 0.5);
  if (iArea) {
    ctx.moveTo(0.5, Math.round(divider) + 0.5);
    ctx.lineTo(view.width - 0.5, Math.round(divider) + 0.5);
  }
  ctx.stroke();

  if (!cols || !cols.count.some((v) => v > 0)) {
    ctx.fillStyle = '#93a0ac';
    ctx.font = '13px "Segoe UI", sans-serif';
    ctx.fillText(store.length ? 'в окне нет данных' : 'нет данных — подключите прибор или откройте .ppv2/.pprec',
      12, 24);
  } else {
    const scales = computeScales(cols);
    if (view.overlay) {
      const scale = { a: Math.min(scales.u.a, scales.i.a), b: Math.max(scales.u.b, scales.i.b) };
      drawGrid(uArea, scale, '', 2);
      drawSeries(cols, uArea, scale, 'u', '#4fa3ff');
      drawSeries(cols, uArea, scale, 'i', '#ffb04f');
      ctx.fillStyle = '#9aa7b3';
      ctx.font = '11px Consolas, monospace';
      ctx.fillText('U (мВ) + I (мА), общая шкала', 8, 13);
    } else {
      drawGrid(uArea, scales.u, 'мВ', 1);
      drawGrid(iArea, scales.i, 'мА', 4);
      drawSeries(cols, uArea, scales.u, 'u', '#4fa3ff');
      drawSeries(cols, iArea, scales.i, 'i', '#ffb04f');
      ctx.font = '11px Consolas, monospace';
      ctx.fillStyle = '#4fa3ff';
      ctx.fillText('U ' + scales.u.a.toFixed(1) + '…' + scales.u.b.toFixed(1) + ' мВ', 8, 13);
      ctx.fillStyle = '#ffb04f';
      ctx.fillText('I ' + scales.i.a.toFixed(4) + '…' + scales.i.b.toFixed(4) + ' мА', 8, iArea.top + 13);
    }
    drawTimeAxis(range, divider);
    if (view.showDio) drawDio(cols, dioArea);
    drawUartMarkers(range, panel);
  }
  drawOverview(range, overviewArea);

  const t2 = C.now();
  const bitmap = canvas.transferToImageBitmap();
  frameSeq++;
  post({
    type: 'frame',
    bitmap,
    seq: frameSeq,
    stats: {
      buildMs: t1 - t0,
      drawMs: t2 - t1,
      totalMs: t2 - t0,
      columns: cols ? cols.columns : 0,
      step: cols ? cols.step : 0,
      level: cols ? cols.level : -1,
      raw: cols ? cols.raw : false,
      from: range.from,
      to: range.to,
      autoAll: vp.autoAll,
      follow: vp.follow,
      exact: !!cols && cols.step <= 1,
      dots: !!cols && view.showPoints && cols.step <= 0.5,
    },
  }, [bitmap]);
}

function scheduleRender(force = false) {
  if (renderQueued) return;
  const delay = force ? 0 : Math.max(0, 33 - (C.now() - lastRenderAt));
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    lastRenderAt = C.now();
    try {
      renderFrame();
    } catch (e) {
      post({ type: 'error', message: 'render: ' + (e && e.stack ? e.stack : e) });
    }
  }, delay);
}

function visibleMetrics(withAvg) {
  if (withAvg !== undefined) avgRequested = !!withAvg;
  if (!store) return;
  clampViewport();
  const range = currentRange();
  const win = store.metrics(range.from, range.to);
  // The summary stores exact sums, so averages are O(number of touched buckets)
  // rather than a raw O(N) pass.
  if (!avgRequested) { win.avgU = null; win.avgI = null; }
  const all = store.metrics(store.startAbs, store.endAbs);
  post({ type: 'metrics', win, all, from: range.from, to: range.to, pps: pps() });
}

function sampleAt(x, width) {
  if (!store || !store.length) return;
  const range = currentRange();
  const f = Math.max(0, Math.min(1, x / Math.max(1, width)));
  const abs = Math.max(store.startAbs,
    Math.min(store.endAbs - 1, Math.floor(range.from + f * (range.to - range.from))));
  const u = store.u(abs);
  const i = store.i(abs);
  const dio = store.dio(abs);
  post({
    type: 'sample',
    sample: {
      pair: abs,
      timeSeconds: abs / pps(),
      u,
      i,
      dio,
      u_mV: u * calib.k_bus_mv_per_code,
      i_mA: i * calib.k_shunt_ma_per_code,
    },
  });
}

function uartQuery(m) {
  const query = String(m.query || '');
  const mode = m.mode === 'hex' ? 'hex' : 'text';
  const lower = query.toLowerCase();
  const limit = Math.max(1, Math.min(1000, m.limit || 300));
  const items = [];
  let scanned = 0;
  let matched = 0;
  const decoder = new TextDecoder('utf-8', { fatal: false });
  if (query) {
    // Search is linear over retained bytes, but never blocks the capture path
    // permanently: cap one request and continue by logical offset.
    const start = Math.max(0, Math.min(uart.count - 1, m.fromLogical || 0));
    const end = uart.count;
    const cap = Math.max(limit * 10, 2000);
    for (let logical = start; logical < end && scanned < cap; logical++, scanned++) {
      const idx = uart.metaIndex(logical);
      const bytes = uart.read(logical, true);
      let text = '';
      if (mode === 'hex') text = C.bytesToHex(bytes);
      else {
        text = decoder.decode(bytes).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '.');
      }
      if (text.toLowerCase().includes(lower)) {
        items.push({
          logical,
          abs: uart.abs[idx],
          t: uart.time[idx],
          len: bytes.length,
          flags: uart.flags[idx],
          text: text.slice(0, 500),
          hex: C.bytesToHex(bytes, 80),
        });
        matched++;
        if (items.length >= limit) break;
      }
    }
  }
  post({
    type: 'uart-query-result',
    items,
    scanned,
    matched,
    total: uart.count,
    nextLogical: query ? Math.min(uart.count, (m.fromLogical || 0) + scanned) : 0,
    query,
    mode,
  });
}

function savePprec(headerBytes = 8192) {
  if (!store) return;
  const meta = {
    format: 'pprec',
    version: 1,
    created: new Date().toISOString(),
    app: { name: 'PowerProfiler viewer next', raw: 'u24-le + i24-le + dio8, 7 bytes/pair' },
    device,
    cfg: {
      time_us: cfg.timeUs,
      clk_khz: cfg.clkKhz,
      pktcnt: cfg.pktcnt,
      shunt_range_mv: cfg.shuntRangeMv,
      pairs_per_s: pps(),
      pairs_per_block: Math.floor(cfg.pktcnt / 2),
      group_bytes: 7,
    },
    calib,
    counts: { pairs: store.length, received: store.totalReceived, evicted: store.evicted },
    retention: {
      capacity_pairs: store.capacity,
      received_total: store.totalReceived,
      evicted_pairs: store.evicted,
      absolute_start_index: store.startAbs,
      absolute_start_seconds: store.startAbs / pps(),
    },
    uart: {
      retained_packets: uart.count,
      retained_bytes: uart.bytesUsed,
      dropped_packets: uart.droppedPackets,
      dropped_bytes: uart.droppedBytes,
      note: 'UART is not embedded in PPREC1; export it separately as JSON/CSV.',
    },
  };
  const json = new TextEncoder().encode(JSON.stringify(meta));
  if (json.length > headerBytes) {
    post({ type: 'error', message: 'метаданные не помещаются в заголовок PPREC' });
    return;
  }
  const header = new Uint8Array(8 + headerBytes);
  header.set([0x50, 0x50, 0x52, 0x45, 0x43, 0x31]); // PPREC1
  new DataView(header.buffer).setUint16(6, headerBytes, true);
  header.set(json, 8);
  const parts = [header];
  const chunkPairs = 65536;
  const raw = store.raw;
  let slot = store.startSlot;
  let remaining = store.count;
  while (remaining > 0) {
    const n = Math.min(chunkPairs, remaining);
    const ud = new Uint32Array(n);
    const iv = new Int32Array(n);
    for (let k = 0; k < n; k++) {
      const p = slot * C.RAW_BYTES_PER_PAIR;
      ud[k] = (raw[p] | (raw[p + 1] << 8) | (raw[p + 2] << 16))
        | (raw[p + 6] << 24);
      const u24 = raw[p + 3] | (raw[p + 4] << 8) | (raw[p + 5] << 16);
      iv[k] = C.signed24(u24);
      slot++;
      if (slot === store.capacity) slot = 0;
    }
    const cnt = new Uint8Array(4);
    new DataView(cnt.buffer).setUint32(0, n, true);
    parts.push(cnt, new Uint8Array(ud.buffer), new Uint8Array(iv.buffer));
    remaining -= n;
  }
  const blob = new Blob(parts, { type: 'application/octet-stream' });
  post({ type: 'blob', kind: 'pprec', blob, pairs: store.length });
}

function saveCombined() {
  if (!store) return;
  const te = new TextEncoder();
  const packetDesc = [];
  let dataLen = 0;
  for (let logical = 0; logical < uart.count; logical++) {
    const idx = uart.metaIndex(logical);
    const len = uart.length[idx];
    packetDesc.push({ a: uart.abs[idx], t: uart.time[idx], o: dataLen, n: len, f: uart.flags[idx] });
    dataLen += len;
  }
  const uartData = new Uint8Array(dataLen);
  for (let logical = 0, at = 0; logical < uart.count; logical++) {
    const bytes = uart.read(logical, true);
    uartData.set(bytes, at);
    at += bytes.length;
  }
  const desc = te.encode(JSON.stringify({
    packets: packetDesc,
    note: 'offset/len are relative to the raw UART byte section; a is the associated analog absolute index',
  }));
  const meta = {
    format: 'ppview2',
    version: 1,
    created: new Date().toISOString(),
    app: { name: 'PowerProfiler viewer next' },
    device,
    cfg: {
      time_us: cfg.timeUs,
      clk_khz: cfg.clkKhz,
      pktcnt: cfg.pktcnt,
      shunt_range_mv: cfg.shuntRangeMv,
      pairs_per_s: pps(),
      pairs_per_block: Math.floor(cfg.pktcnt / 2),
      group_bytes: 7,
    },
    calib,
    counts: { pairs: store.length, received: store.totalReceived, evicted: store.evicted },
    retention: {
      capacity_pairs: store.capacity,
      received_total: store.totalReceived,
      evicted_pairs: store.evicted,
      absolute_start_index: store.startAbs,
      absolute_start_seconds: store.startAbs / pps(),
    },
    uart: {
      packets: uart.count,
      bytes: dataLen,
      dropped_packets: uart.droppedPackets,
      dropped_bytes: uart.droppedBytes,
    },
  };
  const header = te.encode(JSON.stringify(meta));
  const prefix = new Uint8Array(12);
  prefix.set([0x50, 0x50, 0x56, 0x49, 0x45, 0x57, 0x32, 0x0A]); // PPVIEW2\n
  new DataView(prefix.buffer).setUint32(8, header.length, true);
  const descLen = new Uint8Array(4);
  new DataView(descLen.buffer).setUint32(0, desc.length, true);
  const parts = [prefix, header, ...store.rawParts(), descLen, desc, uartData];
  post({
    type: 'blob',
    kind: 'ppview2',
    blob: new Blob(parts, { type: 'application/octet-stream' }),
    pairs: store.length,
    packets: uart.count,
  });
}

async function openCombined(buffer) {
  const u8 = new Uint8Array(buffer);
  if (u8.length < 20) throw new Error('файл PPVIEW2 слишком короткий');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const headerLen = dv.getUint32(8, true);
  const headerEnd = 12 + headerLen;
  if (headerEnd > u8.length) throw new Error('PPVIEW2: обрезан заголовок');
  const header = JSON.parse(new TextDecoder().decode(u8.subarray(12, headerEnd)));
  if (header.format !== 'ppview2') throw new Error('PPVIEW2: неизвестный формат');
  cfg = {
    ...cfg,
    timeUs: header.cfg?.time_us || cfg.timeUs,
    clkKhz: header.cfg?.clk_khz || cfg.clkKhz,
    pktcnt: header.cfg?.pktcnt || cfg.pktcnt,
    shuntRangeMv: header.cfg?.shunt_range_mv || header.calib?.shunt_range_mv || 163.84,
    pairsPerSecond: header.cfg?.pairs_per_s || null,
  };
  calib = header.calib || calib;
  const count = header.counts?.pairs || 0;
  const offset = header.retention?.absolute_start_index || 0;
  const analogBytes = count * C.RAW_BYTES_PER_PAIR;
  if (headerEnd + analogBytes + 4 > u8.length) throw new Error('PPVIEW2: обрезаны данные');
  resetStore(Math.max(64, count));
  store.resetAbsolute(offset);
  store.evicted = header.retention?.evicted_pairs || 0;
  let p = headerEnd;
  for (let k = 0; k < count; k++, p += C.RAW_BYTES_PER_PAIR) {
    const u = u8[p] | (u8[p + 1] << 8) | (u8[p + 2] << 16);
    const i = C.signed24(u8[p + 3] | (u8[p + 4] << 8) | (u8[p + 5] << 16));
    store.append(u, i, u8[p + 6]);
    if ((k % 500000) === 0 && k) {
      post({ type: 'progress', what: 'открытие', done: k, total: count });
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  const descLen = dv.getUint32(p, true);
  p += 4;
  if (p + descLen > u8.length) throw new Error('PPVIEW2: обрезан UART-индекс');
  const desc = JSON.parse(new TextDecoder().decode(u8.subarray(p, p + descLen)));
  p += descLen;
  const uartBytes = u8.subarray(p);
  if (Array.isArray(desc.packets)) {
    for (const d of desc.packets) {
      if (d.o < 0 || d.n < 0 || d.o + d.n > uartBytes.length) continue;
      uart.append(Number(d.a) || 0, d.t, uartBytes.subarray(d.o, d.o + d.n), d.f | 0);
    }
  }
  vp = { from: store.startAbs, to: store.endAbs, autoAll: true, follow: false };
  post({ type: 'opened', header, length: store.length, truncatedTail: 0, format: 'ppview2' });
  queueRecentUart(500);
  flushUart(true);
  scheduleRender(true);
  visibleMetrics();
  sendStats(true);
}

function openAny(buffer) {
  const u8 = new Uint8Array(buffer);
  let magic = '';
  for (let k = 0; k < Math.min(8, u8.length); k++) magic += String.fromCharCode(u8[k]);
  if (magic === 'PPVIEW2\n') return openCombined(buffer);
  return Promise.resolve().then(() => openPprec(buffer));
}

function exportUart(kind) {
  if (!uart.count) {
    post({ type: 'error', message: 'UART-журнал пуст' });
    return;
  }
  const rows = [];
  if (kind === 'json') {
    rows.push('{\n  "app": "PowerProfiler viewer next",\n  "created": ');
    rows.push(JSON.stringify(new Date().toISOString()));
    rows.push(',\n  "pairs_per_s": ' + pps());
    rows.push(',\n  "packets": [\n');
  }
  const decoder = new TextDecoder('utf-8', { fatal: false });
  for (let logical = 0; logical < uart.count; logical++) {
    const idx = uart.metaIndex(logical);
    const bytes = uart.read(logical, true);
    const abs = uart.abs[idx];
    const t = uart.time[idx];
    if (kind === 'csv') {
      rows.push(logical + ',' + abs + ',' + t.toFixed(9) + ',' + bytes.length + ',"'
        + C.bytesToHex(bytes) + '","' + decoder.decode(bytes).replace(/"/g, '""') + '"\n');
    } else {
      let hex = '';
      for (let k = 0; k < bytes.length; k++) hex += bytes[k].toString(16).padStart(2, '0');
      rows.push('    {"logical":' + logical + ',"abs":' + abs + ',"t":' + t
        + ',"len":' + bytes.length + ',"hex":"' + hex + '","text":'
        + JSON.stringify(decoder.decode(bytes)) + '}' + (logical + 1 < uart.count ? ',' : '') + '\n');
    }
  }
  if (kind === 'json') rows.push('  ]\n}\n');
  const blob = new Blob(rows, { type: kind === 'json' ? 'application/json' : 'text/csv' });
  post({ type: 'blob', kind: 'uart-' + kind, blob, packets: uart.count });
}

function openPprec(buffer) {
  // Reuse the established PPREC1 protocol so old recordings remain useful.
  const u8 = new Uint8Array(buffer);
  if (u8.length < 8) throw new Error('файл короче заголовка');
  let magic = '';
  for (let k = 0; k < 6; k++) magic += String.fromCharCode(u8[k]);
  if (magic !== 'PPREC1') throw new Error('ожидается PPREC1');
  const headerBytes = new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint16(6, true);
  let end = 8;
  while (end < 8 + headerBytes && u8[end] !== 0) end++;
  const header = JSON.parse(new TextDecoder().decode(u8.subarray(8, end)));
  const offset = header.retention?.absolute_start_index || 0;
  const filePps = header.cfg?.pairs_per_s || (header.cfg?.time_us ? 1e6 / (2 * header.cfg.time_us) : pps());
  cfg = { ...cfg, timeUs: header.cfg?.time_us || cfg.timeUs, clkKhz: header.cfg?.clk_khz || cfg.clkKhz,
    pktcnt: header.cfg?.pktcnt || cfg.pktcnt,
    shuntRangeMv: header.cfg?.shunt_range_mv || header.calib?.shunt_range_mv || 163.84,
    pairsPerSecond: filePps };
  calib = header.calib || calib;

  let count = 0;
  let off = 8 + headerBytes;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const chunks = [];
  while (off + 4 <= u8.length) {
    const n = dv.getUint32(off, true);
    const need = 4 + n * 8;
    if (off + need > u8.length) break;
    chunks.push({ count: n, ud: new Uint32Array(u8.buffer, u8.byteOffset + off + 4, n),
      iv: new Int32Array(u8.buffer, u8.byteOffset + off + 4 + n * 4, n) });
    count += n;
    off += need;
  }
  resetStore(Math.max(64, count));
  store.resetAbsolute(offset);
  store.evicted = header.retention?.evicted_pairs || 0;
  let abs = offset;
  for (const ch of chunks) {
    for (let k = 0; k < ch.count; k++, abs++) {
      store.append(ch.ud[k] & 0xFFFFFF, ch.iv[k], ch.ud[k] >>> 24);
    }
  }
  vp = { from: store.startAbs, to: store.endAbs, autoAll: true, follow: false };
  post({ type: 'opened', header, length: store.length, truncatedTail: 0 });
  scheduleRender(true);
  visibleMetrics();
}

async function runDemo(seconds, rate) {
  // Synthetic 5-minute-class recording: U/I steps + noise, 1-sample DIO
  // pulses, a 1 Hz square wave and UART text packets. Runs in chunks so the
  // worker can report progress and the UI stays responsive.
  const total = Math.max(1, Math.round(seconds * rate));
  cfg = { ...cfg, timeUs: 50, clkKhz: 1500, pktcnt: 20, pairsPerSecond: rate };
  resetStore(total + 2 * C.BASE);
  recording = false;
  acceptPairs = false;
  startedAt = C.now();
  stoppedAt = startedAt;
  let seed = 0x12345678;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const chunk = 250000;
  for (let base = 0; base < total; base += chunk) {
    const end = Math.min(total, base + chunk);
    for (let k = base; k < end; k++) {
      const t = k / rate;
      const r = rnd();
      const step = Math.floor(t / 0.4) % 7;
      const u = Math.max(0, Math.min(0xFFFFFF, Math.round(3300 / calib.k_bus_mv_per_code)
        + step * 35 + ((r & 63) - 32)));
      const i = step * 65 - 190 + (((r >>> 8) & 31) - 16);
      let dio = 0;
      if ((k % Math.round(rate)) === 0) dio |= 1;
      if ((k % Math.round(rate / 10)) < rate / 100) dio |= 2;
      if (k === Math.floor(total * 0.37)) dio = 0x80;
      if (k === Math.floor(total * 0.71)) dio = 0x7F;
      store.append(u, i, dio);
      latestAbs = store.totalReceived - 1;
      lastDio = dio;
      if (k % Math.max(1, Math.round(rate / 5)) === 0) {
        const text = 'tick ' + (k / rate).toFixed(3) + ' s U=' + (u * calib.k_bus_mv_per_code).toFixed(1)
          + 'mV I=' + (i * calib.k_shunt_ma_per_code).toFixed(3) + 'mA\r\n';
        uart.append(k, k / rate, new TextEncoder().encode(text), 0);
      }
    }
    post({ type: 'progress', what: 'demo', done: end, total });
    if (end < total) await new Promise((r) => setTimeout(r, 0));
  }
  vp = { from: store.startAbs, to: store.endAbs, autoAll: true, follow: false };
  stoppedAt = C.now();
  post({ type: 'demo-ready', length: store.length, uartPackets: uart.totalPackets });
  queueRecentUart(2000);
  flushUart(true);
  scheduleRender(true);
  visibleMetrics();
  sendStats(true);
}

function applyViewportMessage(m) {
  if (m.view) view = { ...view, ...m.view };
  if (m.autoAll !== undefined) vp.autoAll = !!m.autoAll;
  if (m.follow !== undefined) vp.follow = !!m.follow;
  if (m.fit) {
    vp.autoAll = true;
    vp.follow = false;
  } else if (m.zoomAt) {
    clampViewport();
    const range = currentRange();
    const span = range.to - range.from;
    const f = Math.max(0, Math.min(1, m.zoomAt.x / Math.max(1, m.zoomAt.width)));
    const anchor = range.from + span * f;
    const newSpan = Math.max(8, Math.min(store.endAbs - store.startAbs, span / m.zoomAt.factor));
    vp.autoAll = false;
    vp.from = anchor - (anchor - range.from) / span * newSpan;
    vp.to = vp.from + newSpan;
    if (vp.follow) {
      vp.to = store.endAbs;
      vp.from = vp.to - newSpan;
    }
  } else if (m.panByPixels) {
    clampViewport();
    const range = currentRange();
    const shift = -m.panByPixels.dx / Math.max(1, m.panByPixels.width) * (range.to - range.from);
    vp.autoAll = false;
    vp.from = range.from + shift;
    vp.to = range.to + shift;
    vp.follow = false;
  } else if (m.setRange) {
    vp.autoAll = false;
    vp.from = m.setRange[0];
    vp.to = m.setRange[1];
  }
}

self.onmessage = (ev) => {
  const m = ev.data;
  try {
    switch (m.type) {
      case 'init': {
        cfg = { ...cfg, ...m.cfg };
        cfg.pairsPerSecond = m.cfg && m.cfg.pairsPerSecond > 0 ? m.cfg.pairsPerSecond : null;
        calib = m.calib || C.defaultCalibration(cfg.shuntOhm, cfg.shuntRangeMv);
        const capacity = m.capacity || Math.ceil(pps() * 300);
        resetStore(capacity);
        post({ type: 'ready', caps: { offscreen: typeof OffscreenCanvas !== 'undefined', fileSystem: typeof FileSystemFileHandle !== 'undefined' },
          storage: store.storageInfo(), capacity: store.capacity });
        scheduleRender(true);
        sendStats(true);
        break;
      }
      case 'start': {
        acceptPairs = true;
        recording = true;
        startedAt = C.now();
        stoppedAt = 0;
        latestAbs = store.totalReceived - 1;
        post({ type: 'started' });
        sendStats(true);
        break;
      }
      case 'arm': {
        acceptPairs = true;
        startedAt = C.now();
        stoppedAt = 0;
        latestAbs = store.totalReceived - 1;
        break;
      }
      case 'bytes': {
        if (!store) break;
        const bytes = new Uint8Array(m.buffer);
        parser.push(bytes);
        if (recording) {
          if (vp.autoAll) { vp.from = store.startAbs; vp.to = store.endAbs; }
          clampViewport();
          scheduleRender(false);
          sendStats(false);
        }
        flushUart(false);
        break;
      }
      case 'finish': {
        recording = false;
        acceptPairs = false;
        stoppedAt = C.now();
        flushUart(true);
        clampViewport();
        scheduleRender(true);
        sendStats(true);
        post({ type: 'finished', stats: stats() });
        break;
      }
      case 'reset': {
        if (m.cfg) {
          cfg = { ...cfg, ...m.cfg };
          cfg.pairsPerSecond = m.cfg.pairsPerSecond > 0 ? m.cfg.pairsPerSecond : null;
        }
        if (m.calib) calib = m.calib;
        resetStore(m.capacity || store.capacity);
        recording = false;
        acceptPairs = false;
        startedAt = 0;
        stoppedAt = 0;
        post({ type: 'reset-ok', storage: store.storageInfo(), capacity: store.capacity });
        scheduleRender(true);
        sendStats(true);
        break;
      }
      case 'set-config': {
        const oldUart = cfg.uartCmd + '/' + cfg.uartFormat;
        cfg = { ...cfg, ...m.cfg };
        cfg.pairsPerSecond = m.cfg.pairsPerSecond > 0 ? m.cfg.pairsPerSecond : null;
        if (m.calib) calib = m.calib;
        if (m.capacity && (!store || m.capacity !== store.capacity)) resetStore(m.capacity);
        else if (oldUart !== cfg.uartCmd + '/' + cfg.uartFormat) configureParser();
        break;
      }
      case 'viewport': {
        applyViewportMessage(m);
        clampViewport();
        scheduleRender(false);
        visibleMetrics();
        break;
      }
      case 'viewport-batch': {
        for (const op of m.ops || []) applyViewportMessage(op);
        clampViewport();
        scheduleRender(false);
        visibleMetrics();
        break;
      }
      case 'metrics':
        visibleMetrics(!!m.withAvg);
        break;
      case 'sample':
        sampleAt(m.x, m.width);
        break;
      case 'uart-query':
        uartQuery(m);
        break;
      case 'save-pprec':
        savePprec(m.headerBytes || 8192);
        break;
      case 'save-combined':
        saveCombined();
        break;
      case 'export-uart':
        exportUart(m.kind || 'json');
        break;
      case 'open-pprec':
        openAny(m.buffer).catch((e) => post({ type: 'error', message: 'открытие: ' + e.message }));
        break;
      case 'demo': {
        runDemo(m.seconds || 300, m.rate || 10000).catch((e) =>
          post({ type: 'error', message: 'демо: ' + e.message }));
        break;
      }
      case 'poll':
        sendStats(true);
        flushUart(true);
        visibleMetrics();
        break;
      default:
        break;
    }
  } catch (e) {
    post({ type: 'error', message: String(e && e.stack ? e.stack : e) });
  }
};

resetStore(Math.ceil(1e6 / (2 * cfg.timeUs) * 300));
post({ type: 'boot' });
