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
let cfg = { timeUs: 84, clkKhz: 1300, pktcnt: 20, shuntOhm: 0.33, shuntRangeMv: 163.84, uartBaud: null };
let calib = C.defaultCalibration();
let recording = false;
let acceptPairs = false;
let uartArmed = false;
let startedAt = 0;
let stoppedAt = 0;
let recordingStartAbs = 0;
let lastDio = null;
let latestAbs = -1;
let seqLast = null;
let seqGaps = 0;
let seqLost = 0;
let statusSnapshots = [];
let device = {};

let vp = { from: 0, to: 64, autoAll: true, follow: false };
let view = { width: 1000, height: 520, dpr: 1, showDio: true, showPoints: true, showRange: true, showGrid: true,
  overlay: false, showUartLabels: true, selectedUartAbs: null };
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
let trigger = null;
let seqGapPending = false;
let contiguousStartAbs = 0;
const emptyTriggerStore = new C.RingStore(64);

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

// A time window [from,to) contains pair indices ceil(from)..ceil(to)-1.
function sampleBounds(from, to, source = store) {
  if (!source) return { from: 0, to: 0 };
  const a = Math.max(source.startAbs, Math.min(source.endAbs, Math.ceil(from)));
  const b = Math.max(a, Math.min(source.endAbs, Math.ceil(to)));
  return { from: a, to: b };
}

function windowMetrics(from, to, source = store) {
  const bounds = sampleBounds(from, to, source);
  return source.metrics(bounds.from, bounds.to);
}

function displayStore() {
  return trigger ? trigger.snapshot || trigger.preview || emptyTriggerStore : store;
}

function displayRange(source = displayStore()) {
  return trigger ? { from: source.startAbs, to: source.endAbs } : currentRange();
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

function postTriggerState(phase, id, tr = trigger, message = undefined) {
  const abs = tr?.abs ?? null;
  const out = {
    type: 'trigger-state',
    id,
    phase,
    count: tr?.snapshot?.length ?? 0,
    abs,
    timeSeconds: abs === null ? null : abs / pps(),
    windowMs: tr?.windowMs ?? null,
  };
  if (message) out.message = message;
  post(out);
}

function restoreAfterTrigger(tr) {
  if (!tr) return;
  const reference = tr.snapshot || tr.preview;
  if (reference) {
    vp.autoAll = false;
    vp.from = reference.startAbs >= store.startAbs
      ? reference.startAbs : store.endAbs - reference.length;
    vp.to = vp.from + reference.length;
  } else if (tr.savedViewport) {
    vp = { ...vp, ...tr.savedViewport };
  }
  vp.follow = false;
  clampViewport();
}

function copyWindow(source, from, count) {
  from = Math.ceil(from);
  if (!Number.isInteger(from) || !Number.isInteger(count) || count < 1
      || from < source.startAbs || from + count > source.endAbs) return null;
  const copy = new C.RingStore(count);
  copy.resetAbsolute(from);
  for (let abs = from; abs < from + count; abs++) {
    copy.append(source.u(abs), source.i(abs), source.dio(abs));
  }
  return copy;
}

function copyPreview(tr) {
  if (!Number.isFinite(tr.previewFrom) || store.length < tr.windowCount) return null;
  // Between drawing and arming, the left edge of the live ring may have advanced.
  const from = Math.max(store.startAbs, Math.min(tr.previewFrom, store.endAbs - tr.windowCount));
  return copyWindow(store, from, tr.windowCount);
}

function previewFirstCompleteWindow() {
  if (trigger.preview || trigger.snapshot || trigger.pending || !trigger.runActive) return;
  const from = store.endAbs - trigger.windowCount;
  if (from < Math.max(store.startAbs, trigger.runStartAbs)) return;
  // Arming before recording has no reference trace. Keep the first full window
  // as a reference to set the threshold, without marking it as a trigger hit.
  trigger.preview = copyWindow(store, from, trigger.windowCount);
  scheduleRender(false);
  visibleMetrics();
}

function makeTrigger(settings, id) {
  const { source, edge, level, windowMs, prePercent, previewFrom } = settings;
  const digital = /^d[0-7]$/.test(source);
  if (source !== 'i' && source !== 'u' && !digital) return { error: 'Неверный источник триггера' };
  if (edge !== 'rising' && edge !== 'falling') return { error: 'Неверный фронт триггера' };
  if (!digital && !Number.isFinite(level)) return { error: 'Уровень триггера должен быть числом' };
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    return { error: 'Длительность окна должна быть положительным числом' };
  }
  if (!Number.isFinite(prePercent) || prePercent < 0 || prePercent > 90) {
    return { error: 'Предыстория должна быть от 0 до 90 %' };
  }
  const rate = pps();
  const roundedCount = Math.round(windowMs * rate / 1000);
  const windowCount = Math.max(1, roundedCount);
  if (!Number.isSafeInteger(windowCount) || windowCount > C.MAX_TRIGGER_PAIRS || windowCount > store.capacity) {
    return { error: 'Приблизьте график: окно триггера слишком длинное для буфера' };
  }
  return {
    value: {
      id, source,
      mask: digital ? 1 << Number(source[1]) : 0,
      level: digital ? 0.5 : level,
      factor: source === 'i' ? calib.k_shunt_ma_per_code : calib.k_bus_mv_per_code,
      rising: edge === 'rising',
      phase: 'waiting',
      windowCount,
      preCount: Math.floor(windowCount * prePercent / 100),
      windowMs: windowCount * 1000 / rate,
      previewFrom,
      snapshot: null,
      preview: null,
      pending: null,
      abs: null,
      prev: null,
      lastCaptureAt: -Infinity,
      runActive: acceptPairs,
      runStartAbs: recordingStartAbs,
    },
  };
}

function applyTriggerMessage(m) {
  if (m.settings == null) {
    const previous = trigger;
    restoreAfterTrigger(previous);
    trigger = null;
    postTriggerState('off', m.id, null);
  } else {
    const previous = trigger;
    const savedViewport = previous?.savedViewport || {
      from: vp.from, to: vp.to, autoAll: vp.autoAll, follow: vp.follow,
    };
    const made = makeTrigger(m.settings, m.id);
    if (made.error) {
      restoreAfterTrigger(previous);
      trigger = null;
      postTriggerState('invalid', m.id, null, made.error);
    } else {
      const next = made.value;
      next.savedViewport = savedViewport;
      const sameWindow = previous && previous.windowCount === next.windowCount;
      if (sameWindow) {
        next.snapshot = previous.snapshot;
        next.preview = previous.preview;
        next.abs = previous.snapshot ? previous.abs : null;
        next.lastCaptureAt = previous.lastCaptureAt;
        next.runActive = previous.runActive;
        next.runStartAbs = previous.runStartAbs;
      }
      next.pending = null;
      next.prev = null;
      next.phase = previous?.phase === 'stopped' && !next.runActive ? 'stopped' : 'waiting';
      if (!sameWindow && next.runActive) next.preview = copyPreview(next);
      else if (sameWindow && !next.snapshot && !next.preview && next.runActive) next.preview = copyPreview(next);
      trigger = next;
      vp.follow = false;
      postTriggerState(next.phase, m.id, next);
    }
  }
  scheduleRender(true);
  visibleMetrics();
}

function beginTriggerRun() {
  recordingStartAbs = store.endAbs;
  if (!trigger) return;
  trigger.phase = 'waiting';
  trigger.snapshot = null;
  trigger.pending = null;
  trigger.abs = null;
  trigger.prev = null;
  trigger.lastCaptureAt = -Infinity;
  trigger.runActive = true;
  trigger.runStartAbs = recordingStartAbs;
  trigger.preview = copyPreview(trigger);
  postTriggerState('waiting', trigger.id);
  scheduleRender(true);
  visibleMetrics();
}

function finishTriggerSnapshot(tr) {
  const { abs, first } = tr.pending;
  const snapshot = copyWindow(store, first, tr.windowCount);
  if (!snapshot) {
    tr.pending = null;
    if (!tr.snapshot) tr.phase = 'waiting';
    return;
  }
  tr.snapshot = snapshot;
  tr.preview = null;
  tr.pending = null;
  tr.abs = abs;
  tr.phase = 'captured';
  tr.lastCaptureAt = C.now();
  postTriggerState('captured', tr.id);
  scheduleRender(false);
  visibleMetrics();
}

function applyTriggerLevelMessage(m) {
  if (!trigger || (trigger.source !== 'i' && trigger.source !== 'u') || !Number.isFinite(m.level)) {
    postTriggerState('invalid', m.id, null, 'Уровень можно менять только для аналогового триггера');
    return;
  }
  trigger.id = m.id;
  trigger.level = m.level;
  trigger.prev = null;
  trigger.pending = null;
  if (trigger.phase !== 'stopped') trigger.phase = 'waiting';
  postTriggerState(trigger.phase, m.id, trigger);
}

function processTriggerSample(abs, u, i, dio, skipEdge) {
  const tr = trigger;
  if (!tr?.runActive) return;
  const value = tr.mask ? Number(!!(dio & tr.mask)) : (tr.source === 'i' ? i : u) * tr.factor;
  const prev = tr.prev;
  tr.prev = value;
  if (skipEdge) {
    // Do not infer a crossing or complete a pending window across a known gap.
    if (tr.pending) {
      tr.pending = null;
      if (!tr.snapshot) {
        tr.phase = 'waiting';
        postTriggerState('waiting', tr.id);
      }
    }
    return;
  }
  if (!tr.pending && prev !== null) {
    const crossed = tr.rising ? prev < tr.level && value >= tr.level : prev > tr.level && value <= tr.level;
    const first = abs - tr.preCount;
    // Ignore edges during post-trigger acquisition or during the frame holdoff.
    if (crossed && first >= Math.max(store.startAbs, tr.runStartAbs, contiguousStartAbs)
        && C.now() - tr.lastCaptureAt >= 33) {
      tr.pending = { abs, first, end: first + tr.windowCount };
      if (!tr.snapshot) {
        tr.phase = 'collecting';
        postTriggerState('collecting', tr.id);
      }
    }
  }
  if (tr.pending && store.endAbs >= tr.pending.end) finishTriggerSnapshot(tr);
}

function noteSeq(seq) {
  if (seqLast !== null) {
    const gap = (seq - seqLast) & 0xFFFF;
    if (gap > 1) {
      seqGaps++;
      seqLost += gap - 1;
      seqGapPending = true;
    }
  }
  seqLast = seq;
}

function configureParser() {
  parser = new C.StreamParser({
    uartCommands: [CMD.UART],
    onPair(u, i, dio) {
      if (!acceptPairs) return;
      const skipEdge = seqGapPending;
      seqGapPending = false;
      const abs = store.totalReceived;
      if (skipEdge) contiguousStartAbs = abs;
      store.append(u, i, dio);
      latestAbs = abs;
      lastDio = dio;
      processTriggerSample(abs, u, i, dio, skipEdge);
    },
    onUart(payload) {
      if (acceptPairs && uartArmed && C.validUartBaud(cfg.uartBaud)) receiveUart(payload);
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
  trigger = null;
  seqGapPending = false;
  contiguousStartAbs = 0;
  recordingStartAbs = 0;
  emptyTriggerStore.clear();
  acceptPairs = false;
  uartArmed = false;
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
  device = {};
  view.selectedUartAbs = null;
  vp = { from: 0, to: Math.max(1, store.endAbs), autoAll: true, follow: false };
  configureParser();
}

function addEvent(type, data) {
  if (!store) return;
  post({ type: 'event', eventType: type, data, t: C.now() - startedAt });
}

function receiveUart(payload) {
  // Firmware 0x3C payload is an unmodified byte stream; associate it with the
  // latest parsed analog pair (the timestamp is approximate).
  const abs = Math.max(0, latestAbs);
  const t = abs / pps();
  uart.append(abs, t, payload, 0);
  pendingUart.push({ abs, t, data: new Uint8Array(payload), flags: 0 });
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

function chartLayout(range) {
  const width = Math.max(1, Number(view.width) || 1);
  const height = Math.max(1, Number(view.height) || 1);
  const plotLeft = Math.min(view.overlay ? 66 : 46, width * 0.18);
  const rightMargin = Math.min(70, width * 0.22);
  const plotWidth = Math.max(1, width - plotLeft - rightMargin);
  let uartLabelRows = 0;
  if (view.showUartLabels && range && uart.count && height >= 145 && plotWidth >= 72) {
    const first = uart.metaIndex(uart.lowerBoundAbs(range.from));
    if (first >= 0 && uart.abs[first] < range.to) uartLabelRows = height >= 240 ? 2 : 1;
  }
  const plotTop = uartLabelRows ? 5 + uartLabelRows * 15 : Math.min(21, Math.floor(height * 0.12));
  const overviewTop = height - Math.min(32, Math.floor(height * 0.18));
  const axisTop = overviewTop - Math.min(27, Math.floor(height * 0.17));
  const signalHeight = axisTop - plotTop;
  const dioHeight = view.showDio ? Math.min(96, Math.floor(signalHeight * 0.4)) : 0;
  const dioTop = axisTop - dioHeight;
  const analogBottom = dioTop - (dioHeight ? Math.min(5, signalHeight * 0.03) : 0);
  const analogHeight = analogBottom - plotTop;
  const gap = Math.min(9, analogHeight * 0.08);
  const iBottom = plotTop + (analogHeight - gap) * 0.53;
  return {
    width, height, plotLeft, plotWidth, plotRight: plotLeft + plotWidth,
    plotTop, axisTop, overviewTop, uartLabelRows,
    iArea: { top: plotTop, bottom: iBottom },
    uArea: { top: iBottom + gap, bottom: analogBottom },
    overlayArea: { top: plotTop, bottom: analogBottom },
    dioArea: dioHeight ? { top: dioTop, bottom: axisTop } : null,
    overviewArea: { top: overviewTop, bottom: height },
  };
}

function ymap(v, area, scale) {
  const y = area.bottom - ((v - scale.a) / Math.max(1e-12, scale.b - scale.a)) * (area.bottom - area.top);
  return Math.max(area.top, Math.min(area.bottom, y));
}

function drawScaleGuides(area, scale, layout, { left = false, grid = true, color }) {
  const h = area.bottom - area.top;
  const count = Math.min(6, Math.max(2, Math.floor(h / 34) + 1));
  const step = (scale.b - scale.a) / (count - 1);
  const digits = Math.max(0, Math.min(9, 1 - Math.floor(Math.log10(Math.max(1e-12, step)))));
  const x = left ? layout.plotLeft - 5 : layout.plotRight + 5;
  const maxWidth = left ? x - 3 : layout.width - x - 3;
  ctx.font = '11px Consolas, monospace';
  ctx.textAlign = left ? 'right' : 'left';
  for (let k = 0; k < count; k++) {
    const v = scale.a + step * k;
    const y = Math.round(ymap(v, area, scale)) + 0.5;
    if (grid && view.showGrid) {
      ctx.strokeStyle = 'rgba(190,210,230,.10)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(layout.plotLeft, y);
      ctx.lineTo(layout.plotRight, y);
      ctx.stroke();
    }
    if (maxWidth > 0 && h >= 22) {
      // Keep baselines inside their own track even for the outermost ticks.
      const labelY = Math.max(area.top + 10, Math.min(area.bottom - 2, y + 3));
      const exact = v.toFixed(digits);
      const label = ctx.measureText(exact).width <= maxWidth ? exact : v.toPrecision(4);
      ctx.fillStyle = color;
      ctx.fillText(label, x, labelY, maxWidth);
    }
  }
  ctx.textAlign = 'left';
}

function drawSeries(cols, area, scale, which, color, layout) {
  const minA = which === 'u' ? cols.minU : cols.minI;
  const maxA = which === 'u' ? cols.maxU : cols.maxI;
  const meanA = which === 'u' ? cols.meanU : cols.meanI;
  const k = which === 'u' ? calib.k_bus_mv_per_code : calib.k_shunt_ma_per_code;
  const n = cols.columns;
  const colWidth = layout.plotWidth / Math.max(1, n);
  const xAt = (c) => layout.plotLeft + (c + 0.5) * colWidth;

  if (view.showRange && cols.step > 1) {
    ctx.beginPath();
    let started = false;
    for (let c = 0; c < n; c++) {
      if (!cols.count[c]) continue;
      const y = ymap(minA[c] * k, area, scale);
      if (!started) { ctx.moveTo(xAt(c), y); started = true; }
      else ctx.lineTo(xAt(c), y);
    }
    for (let c = n - 1; c >= 0; c--) {
      if (!cols.count[c]) continue;
      ctx.lineTo(xAt(c), ymap(maxA[c] * k, area, scale));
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
    if (!started) { ctx.moveTo(xAt(c), y); started = true; }
    else ctx.lineTo(xAt(c), y);
  }
  ctx.stroke();

  if (view.showPoints && cols.step <= 0.5) {
    const radius = cols.step <= 0.16 ? 2 : 1;
    ctx.fillStyle = color;
    for (let c = 0; c < n; c++) {
      if (!cols.count[c]) continue;
      const x = Math.round(xAt(c));
      const y = Math.round(ymap(meanA[c] * k, area, scale));
      ctx.fillRect(x - radius, y - radius, radius * 2 + 1, radius * 2 + 1);
    }
  }
}

function drawDio(cols, area, layout) {
  if (!area) return;
  const laneH = (area.bottom - area.top) / 8;
  const colWidth = layout.plotWidth / Math.max(1, cols.columns);
  ctx.font = Math.min(10, Math.max(6, Math.floor(laneH))) + 'px Consolas, monospace';
  for (let bit = 0; bit < 8; bit++) {
    const mask = 1 << bit;
    const top = area.top + bit * laneH;
    const yHigh = top + laneH * 0.23;
    const yLow = top + laneH * 0.77;
    if (bit % 2 === 0) {
      ctx.fillStyle = 'rgba(190,210,230,.035)';
      ctx.fillRect(layout.plotLeft, top, layout.plotWidth, laneH);
    }
    ctx.strokeStyle = 'rgba(190,210,230,.12)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(layout.plotLeft, Math.round(top) + 0.5);
    ctx.lineTo(layout.plotRight, Math.round(top) + 0.5);
    ctx.stroke();
    ctx.fillStyle = '#94a4b2';
    if (laneH >= 5) ctx.fillText('D' + bit, 5, top + laneH * 0.78);

    ctx.strokeStyle = '#64d8ff';
    ctx.lineWidth = 1;
    ctx.beginPath();
    let haveRun = false;
    let lastOn = false;
    for (let c = 0; c < cols.columns; c++) {
      if (!cols.count[c]) { haveRun = false; continue; }
      const x = layout.plotLeft + c * colWidth;
      const exact = cols.step <= 1 && cols.dioExact && cols.dioExactValid[c];
      const changed = !exact && (cols.dioChangedMask[c] & mask);
      if (changed) {
        haveRun = false;
        ctx.fillStyle = '#64d8ff';
        ctx.fillRect(x, yHigh, Math.max(1, colWidth), Math.max(1, yLow - yHigh));
        continue;
      }
      const on = exact ? ((cols.dioExact[c] & mask) !== 0) : ((cols.dioOr[c] & mask) !== 0);
      const y = on ? yHigh : yLow;
      if (!haveRun) ctx.moveTo(x, y);
      else if (lastOn !== on) ctx.lineTo(x, y);
      ctx.lineTo(x + colWidth, y);
      haveRun = true;
      lastOn = on;
    }
    ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(190,210,230,.12)';
  ctx.beginPath();
  ctx.moveTo(layout.plotLeft, area.bottom - 0.5);
  ctx.lineTo(layout.plotRight, area.bottom - 0.5);
  ctx.stroke();
}

function timeStep(range, layout) {
  const span = Math.max(1e-9, (range.to - range.from) / pps());
  const targets = [0.0001, 0.0002, 0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05,
    0.1, 0.2, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600, 1800];
  const maxTicks = Math.max(2, Math.min(10, Math.floor(layout.plotWidth / 70)));
  for (const step of targets) if (span / step <= maxTicks) return step;
  return targets[targets.length - 1];
}

function forEachTimeTick(range, layout, fn) {
  const p = pps();
  const start = range.from / p;
  const end = range.to / p;
  const step = timeStep(range, layout);
  for (let t = Math.ceil(start / step) * step; t <= end + step * 1e-9; t += step) {
    const x = layout.plotLeft + (t * p - range.from) / Math.max(1, range.to - range.from) * layout.plotWidth;
    fn(t, x, step);
  }
}

function drawTimeGrid(range, layout) {
  if (!view.showGrid) return;
  ctx.strokeStyle = 'rgba(190,210,230,.07)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  forEachTimeTick(range, layout, (t, x) => {
    ctx.moveTo(Math.round(x) + 0.5, layout.plotTop);
    ctx.lineTo(Math.round(x) + 0.5, layout.axisTop);
  });
  ctx.stroke();
}

function drawTimeAxis(range, layout) {
  const y = layout.axisTop;
  ctx.fillStyle = '#0c1219';
  ctx.fillRect(0, y, layout.width, Math.max(0, layout.overviewTop - y));
  ctx.strokeStyle = '#35414d';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(layout.plotLeft, y + 8.5);
  ctx.lineTo(layout.plotRight, y + 8.5);
  ctx.stroke();
  if (layout.overviewTop - y < 24) return;
  ctx.font = '11px Consolas, monospace';
  ctx.textAlign = 'center';
  forEachTimeTick(range, layout, (t, x, step) => {
    ctx.strokeStyle = '#72808d';
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, y + 7);
    ctx.lineTo(Math.round(x) + 0.5, y + 11);
    ctx.stroke();
    const digits = Math.max(0, -Math.floor(Math.log10(step)));
    const label = t.toFixed(digits) + ' с';
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = '#0c1219';
    ctx.fillRect(x - tw / 2 - 3, y + 12, tw + 6, 12);
    ctx.fillStyle = '#bdc8d2';
    ctx.fillText(label, x, y + 22);
  });
  ctx.textAlign = 'left';
}

function drawOverview(range, layout, source = store) {
  const area = layout.overviewArea;
  ctx.fillStyle = '#101923';
  ctx.fillRect(0, area.top, layout.width, area.bottom - area.top);
  ctx.strokeStyle = '#26333f';
  ctx.beginPath();
  ctx.moveTo(0, area.top + 0.5);
  ctx.lineTo(layout.width, area.top + 0.5);
  ctx.stroke();
  if (source?.length) {
    const cols = source.buildColumns(source.startAbs, source.endAbs, Math.max(2, Math.floor(layout.plotWidth / 2)));
    let lo = Infinity, hi = -Infinity;
    const k = calib.k_shunt_ma_per_code;
    for (let c = 0; c < cols.columns; c++) {
      if (!cols.count[c]) continue;
      lo = Math.min(lo, cols.minI[c] * k);
      hi = Math.max(hi, cols.maxI[c] * k);
    }
    if (Number.isFinite(lo)) {
      const span = Math.max(1e-9, hi - lo);
      const pw = layout.plotWidth / cols.columns;
      const top = area.top + 4;
      const bottom = area.bottom - 3;
      ctx.strokeStyle = 'rgba(118,227,156,.72)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let c = 0; c < cols.columns; c++) {
        if (!cols.count[c]) continue;
        const y0 = bottom - (cols.minI[c] * k - lo) / span * (bottom - top);
        const y1 = bottom - (cols.maxI[c] * k - lo) / span * (bottom - top);
        const x = layout.plotLeft + c * pw + pw * 0.5;
        ctx.moveTo(x, y0);
        ctx.lineTo(x, Math.min(y1, y0 - 1));
      }
      ctx.stroke();
    }
  }
  const total = Math.max(1, source?.length ?? 0);
  const start = source?.startAbs ?? 0;
  const x0 = layout.plotLeft + (range.from - start) / total * layout.plotWidth;
  const x1 = layout.plotLeft + (range.to - start) / total * layout.plotWidth;
  const left = Math.max(layout.plotLeft, Math.min(layout.plotRight, x0));
  const right = Math.max(left, Math.min(layout.plotRight, x1));
  ctx.fillStyle = 'rgba(118,227,156,.08)';
  ctx.fillRect(left, area.top + 2, Math.max(0, right - left), Math.max(1, area.bottom - area.top - 4));
  ctx.strokeStyle = '#76e39c';
  ctx.lineWidth = 1;
  ctx.strokeRect(left + 0.5, area.top + 2.5, Math.max(1, right - left - 1), Math.max(1, area.bottom - area.top - 5));
  ctx.fillStyle = '#9aaab8';
  ctx.font = '10px Consolas, monospace';
  ctx.fillText('обзор', 4, area.top + (area.bottom - area.top) / 2 + 3);
}

function uartMarkerX(abs, range, layout) {
  return layout.plotLeft + (abs - range.from) / Math.max(1, range.to - range.from) * layout.plotWidth;
}

function selectedUartInRange(range) {
  const abs = view.selectedUartAbs;
  const source = displayStore();
  return Number.isFinite(abs) && abs >= range.from && abs < range.to
    && abs >= source.startAbs && abs < source.endAbs ? abs : null;
}

function uartCompactText(text) {
  return text.split(/[\r\n]+/)
    .map((line) => line.replace(/[\x00-\x1f\x7f-\x9f\ufffd]+/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean).join(' · ');
}

function uartLabelPreview(decoder, idx) {
  const offset = uart.offset[idx];
  const decode = (from, length) => {
    const at = from % uart.maxBytes;
    const first = Math.min(length, uart.maxBytes - at);
    const text = decoder.decode(uart.data.subarray(at, at + first), { stream: true });
    return first < length
      ? text + decoder.decode(uart.data.subarray(0, length - first), { stream: true }) : text;
  };
  // Up to three preceding bytes recover a UTF-8 character split across packets.
  const lead = Math.max(uart.offset[uart.head], offset - 3);
  if (lead < offset) decode(lead, offset - lead);
  const prefix = decode(offset, Math.min(uart.length[idx], 128));
  decoder.decode(); // Reset for the next preview; don't display a partially read character.
  return uartCompactText(prefix);
}

function fitUartLabel(text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  const chars = Array.from(text);
  let lo = 0, hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(chars.slice(0, mid).join('') + '…').width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo ? chars.slice(0, lo).join('').trimEnd() + '…' : '';
}

function drawUartLabels(range, layout) {
  if (!layout.uartLabelRows) return;
  const rows = Array.from({ length: layout.uartLabelRows }, () => []);
  const decoder = new TextDecoder('utf-8');
  ctx.font = '11px "Segoe UI", sans-serif';
  ctx.textAlign = 'left';
  const add = (abs, text, selected = false) => {
    if (!text) return;
    text = fitUartLabel(text, Math.min(220, layout.plotWidth - 10));
    if (!text) return;
    const x = uartMarkerX(abs, range, layout);
    const width = Math.ceil(ctx.measureText(text).width) + 8;
    const left = Math.max(layout.plotLeft, Math.min(layout.plotRight - width, x + 3));
    const row = rows.find((items) => items.every((it) => left + width + 5 <= it.left || it.left + it.width + 5 <= left));
    if (row) row.push({ x, left, width, text, selected });
  };
  const selected = selectedUartInRange(range);
  if (selected !== null) add(selected, 'UART · ' + (selected / pps()).toFixed(4) + ' с', true);
  // Sample visible packets before decoding so cost is bounded by the plot width.
  const limit = Math.max(1, Math.min(120, Math.floor(layout.plotWidth / 12)));
  uart.forEachInRange(range.from, Math.ceil(range.to) - 1, (abs, _t, _logical, idx) => {
    if (abs !== selected) add(abs, uartLabelPreview(decoder, idx));
  }, limit);

  ctx.strokeStyle = 'rgba(184,148,255,.32)';
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 5]);
  ctx.beginPath();
  for (const row of rows) for (const it of row) {
    if (it.selected) continue;
    const x = Math.round(it.x) + 0.5;
    ctx.moveTo(x, layout.plotTop);
    ctx.lineTo(x, layout.axisTop);
  }
  ctx.stroke();
  ctx.setLineDash([]);
  rows.forEach((items, row) => {
    const y = 2 + row * 15;
    for (const it of items) {
      ctx.fillStyle = it.selected ? '#44345d' : '#231c30';
      ctx.fillRect(it.left, y, it.width, 14);
      ctx.fillStyle = it.selected ? '#f2eaff' : '#d8c2f6';
      ctx.fillText(it.text, it.left + 4, y + 11);
    }
  });
}

function drawUartMarkers(range, layout) {
  if (!uart.count || !store) return;
  const y0 = layout.axisTop + 1;
  const y1 = layout.axisTop + 7;
  ctx.font = '10px Consolas, monospace';
  ctx.fillStyle = '#b894ff';
  ctx.fillText('UART', 5, y1 + 6);
  ctx.strokeStyle = '#b894ff';
  ctx.lineWidth = 1;
  ctx.beginPath();
  uart.forEachInRange(range.from, Math.ceil(range.to) - 1, (abs) => {
    const x = uartMarkerX(abs, range, layout);
    ctx.moveTo(Math.round(x) + 0.5, y0);
    ctx.lineTo(Math.round(x) + 0.5, y1);
  }, Math.max(1, Math.min(800, Math.floor(layout.plotWidth))));
  ctx.stroke();
}

function drawTriggerMarker(abs, range, layout) {
  if (!Number.isFinite(abs) || abs < range.from || abs >= range.to) return;
  const x = layout.plotLeft + (abs - range.from) / Math.max(1, range.to - range.from) * layout.plotWidth;
  ctx.strokeStyle = '#ff4f78';
  ctx.lineWidth = 2;
  ctx.setLineDash([5, 3]);
  ctx.beginPath();
  ctx.moveTo(Math.round(x) + 0.5, layout.plotTop);
  ctx.lineTo(Math.round(x) + 0.5, layout.axisTop);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#ff4f78';
  ctx.font = 'bold 12px Consolas, monospace';
  ctx.fillText('T', Math.min(layout.plotRight - 10, x + 3), layout.plotTop + 12);
}

function drawSelectedUart(range, layout) {
  const abs = selectedUartInRange(range);
  if (abs === null) return;
  const x = uartMarkerX(abs, range, layout);
  ctx.strokeStyle = 'rgba(7,12,18,.9)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(x, layout.plotTop);
  ctx.lineTo(x, layout.axisTop);
  ctx.stroke();
  ctx.strokeStyle = '#f2eaff';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(Math.round(x) + 0.5, layout.plotTop);
  ctx.lineTo(Math.round(x) + 0.5, layout.axisTop);
  ctx.stroke();

  if (layout.uartLabelRows || layout.plotTop < 17) return;
  const label = 'UART · ' + (abs / pps()).toFixed(4) + ' с';
  ctx.font = '10px Consolas, monospace';
  const w = ctx.measureText(label).width + 10;
  const left = Math.max(layout.plotLeft, Math.min(layout.plotRight - w, x - w / 2));
  ctx.fillStyle = '#201a2c';
  ctx.fillRect(left, 2, w, 15);
  ctx.strokeStyle = '#b894ff';
  ctx.lineWidth = 1;
  ctx.strokeRect(left + 0.5, 2.5, Math.max(1, w - 1), 14);
  ctx.fillStyle = '#f2eaff';
  ctx.textAlign = 'left';
  ctx.fillText(label, left + 5, 13);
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

function renderFrame() {
  if (!store) return;
  if (!ensureCanvas()) {
    post({ type: 'fatal', message: 'OffscreenCanvas недоступен. Нужен актуальный Chrome/Edge.' });
    return;
  }
  if (!trigger) clampViewport();
  const source = displayStore();
  const range = displayRange(source);
  const layout = chartLayout(range);
  const t0 = C.now();
  const frameMetrics = windowMetrics(range.from, range.to, source);
  const windowAvg = frameMetrics.pairs ? {
    u_mV: frameMetrics.avgU * calib.k_bus_mv_per_code,
    i_mA: frameMetrics.avgI * calib.k_shunt_ma_per_code,
  } : null;
  const cols = range.to > range.from
    ? source.buildColumns(range.from, range.to, Math.max(2, Math.floor(layout.plotWidth)))
    : null;
  const t1 = C.now();

  ctx.fillStyle = '#0c1219';
  ctx.fillRect(0, 0, layout.width, layout.height);
  ctx.fillStyle = '#0e1620';
  ctx.fillRect(layout.plotLeft, layout.plotTop, layout.plotWidth, Math.max(0, layout.axisTop - layout.plotTop));
  const hasData = !!cols && cols.count.some((v) => v > 0);
  let levelAxes = null;
  if (hasData) {
    const scales = computeScales(cols);
    const iArea = view.overlay ? layout.overlayArea : layout.iArea;
    const uArea = view.overlay ? layout.overlayArea : layout.uArea;
    levelAxes = {
      i: { min: scales.i.a, max: scales.i.b, top: iArea.top, bottom: iArea.bottom },
      u: { min: scales.u.a, max: scales.u.b, top: uArea.top, bottom: uArea.bottom },
    };
    drawTimeGrid(range, layout);
    if (view.overlay) {
      const area = layout.overlayArea;
      drawScaleGuides(area, scales.i, layout, { left: true, color: '#a2ddb6' });
      drawScaleGuides(area, scales.u, layout, { grid: false, color: '#dfcc95' });
      drawSeries(cols, area, scales.i, 'i', '#76e39c', layout);
      drawSeries(cols, area, scales.u, 'u', '#f6d365', layout);
      ctx.font = '11px Consolas, monospace';
      ctx.fillStyle = '#76e39c';
      ctx.fillText('I · мА', 4, 13);
      ctx.fillStyle = '#f6d365';
      ctx.textAlign = 'right';
      ctx.fillText('U · мВ', layout.width - 4, 13);
      ctx.textAlign = 'left';
    } else {
      drawScaleGuides(layout.iArea, scales.i, layout, { color: '#a2ddb6' });
      drawScaleGuides(layout.uArea, scales.u, layout, { color: '#dfcc95' });
      drawSeries(cols, layout.iArea, scales.i, 'i', '#76e39c', layout);
      drawSeries(cols, layout.uArea, scales.u, 'u', '#f6d365', layout);
      ctx.font = '11px Consolas, monospace';
      ctx.fillStyle = '#76e39c';
      ctx.fillText('I · мА', 4, layout.iArea.top + 12, Math.max(1, layout.plotLeft - 7));
      ctx.fillStyle = '#f6d365';
      ctx.fillText('U · мВ', 4, layout.uArea.top + 12, Math.max(1, layout.plotLeft - 7));
    }
  } else if (trigger && !trigger.snapshot) {
    ctx.fillStyle = '#aab8c5';
    ctx.font = '13px "Segoe UI", sans-serif';
    const text = trigger.phase === 'stopped' ? 'Нет срабатываний' : 'Ожидание триггера…';
    ctx.fillText(text, layout.plotLeft + 8, layout.plotTop + 20);
  } else if (source.length) {
    ctx.fillStyle = '#aab8c5';
    ctx.font = '13px "Segoe UI", sans-serif';
    ctx.fillText('В окне нет данных', layout.plotLeft + 8, layout.plotTop + 20);
  }

  if (layout.dioArea && cols) drawDio(cols, layout.dioArea, layout);
  if (range.from < range.to) {
    drawUartLabels(range, layout);
    drawSelectedUart(range, layout);
  }
  if (trigger?.snapshot) drawTriggerMarker(trigger.abs, range, layout);
  drawTimeAxis(range, layout);
  if (range.from < range.to) drawUartMarkers(range, layout);
  drawOverview(range, layout, source);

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
      pps: pps(),
      windowAvg,
      levelAxes,
      trigger: trigger ? { abs: trigger.snapshot ? trigger.abs : null, count: trigger.snapshot ? source.length : 0 } : null,
      autoAll: !trigger && vp.autoAll,
      follow: vp.follow,
      exact: !!cols && cols.step <= 1,
      dots: !!cols && view.showPoints && cols.step <= 0.5,
      layout: {
        width: layout.width,
        height: layout.height,
        plotLeft: layout.plotLeft,
        plotWidth: layout.plotWidth,
        plotTop: layout.plotTop,
        axisTop: layout.axisTop,
        overviewTop: layout.overviewTop,
      },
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

function visibleMetrics() {
  if (!store) return;
  if (!trigger) clampViewport();
  const source = displayStore();
  const range = displayRange(source);
  const win = windowMetrics(range.from, range.to, source);
  const all = store.metrics(store.startAbs, store.endAbs);
  post({ type: 'metrics', win, all, from: range.from, to: range.to, pps: pps(), calib });
}

function sampleObject(abs, source = store) {
  const u = source.u(abs);
  const i = source.i(abs);
  return {
    pair: abs,
    timeSeconds: abs / pps(),
    u,
    i,
    dio: source.dio(abs),
    u_mV: u * calib.k_bus_mv_per_code,
    i_mA: i * calib.k_shunt_ma_per_code,
  };
}

function sampleAt(x, width) {
  const source = displayStore();
  if (!source || !source.length) return;
  const range = displayRange(source);
  const f = Math.max(0, Math.min(1, x / Math.max(1, width)));
  const abs = Math.max(source.startAbs,
    Math.min(source.endAbs - 1, Math.floor(range.from + f * (range.to - range.from))));
  post({ type: 'sample', sample: sampleObject(abs, source) });
}

function measure(m) {
  const source = displayStore();
  if (!source) return;
  const sample = (abs) => Number.isInteger(abs) && abs >= source.startAbs && abs < source.endAbs
    ? sampleObject(abs, source) : null;
  const a = sample(m.a);
  const b = sample(m.b);
  let range = null;
  if (a && b) {
    const first = Math.min(a.pair, b.pair);
    const last = Math.max(a.pair, b.pair);
    const acc = source.summarizeExact(first, last + 1);
    const n = acc.pairs;
    const kU = calib.k_bus_mv_per_code;
    const kI = calib.k_shunt_ma_per_code;
    const endpointI = a.i + b.i;
    const rate = pps();
    range = {
      dtSeconds: (last - first) / rate,
      deltaU_mV: (b.u - a.u) * kU,
      deltaI_mA: (b.i - a.i) * kI,
      pairs: n,
      minU_mV: acc.minU * kU,
      maxU_mV: acc.maxU * kU,
      avgU_mV: (acc.sumU / n) * kU,
      minI_mA: acc.minI * kI,
      maxI_mA: acc.maxI * kI,
      avgI_mA: (acc.sumI / n) * kI,
      // Integrate over the time between the endpoint samples, not N full periods.
      charge_mAh: (acc.sumI - endpointI * 0.5) * kI / (rate * 3600),
      avgPower_mW: (acc.sumUI / n) * kU * kI / 1000,
      dioChanges: acc.dioChanges,
    };
  }
  post({ type: 'measurement', id: m.id, a, b, range });
}

function measurePeaks(m) {
  const source = displayStore();
  if (!source) return;
  const bounds = sampleBounds(m.from, m.to, source);
  const peaks = source.currentExtremaIndices(bounds.from, bounds.to);
  post({ type: 'measurement-peaks', id: m.id, a: peaks.minIndex, b: peaks.maxIndex });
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
      const searchable = mode === 'hex'
        ? C.bytesToHex(bytes)
        : decoder.decode(bytes).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '.');
      if (searchable.toLowerCase().includes(lower)) {
        // Bound each search result sent to the UI, including imported files with large packets.
        const detailLimit = 1024;
        const snippet = bytes.subarray(0, detailLimit);
        const detail = decoder.decode(snippet);
        const suffix = bytes.length > detailLimit ? '…' : '';
        items.push({
          logical,
          abs: uart.abs[idx],
          t: uart.time[idx],
          len: bytes.length,
          flags: uart.flags[idx],
          text: detail.slice(0, 240).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '.'),
          hex: C.bytesToHex(snippet, 80),
          fullText: detail + suffix,
          fullHex: C.bytesToHex(snippet) + suffix,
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
      ...(C.validUartBaud(cfg.uartBaud) ? { uart_baud: cfg.uartBaud } : {}),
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
    uartBaud: C.validUartBaud(header.cfg?.uart_baud) ? header.cfg.uart_baud : null,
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
  const decoder = C.createUtf8StreamDecoder();
  for (let logical = 0; logical < uart.count; logical++) {
    const idx = uart.metaIndex(logical);
    const bytes = uart.read(logical, true);
    let text = decoder.decode(bytes);
    if (logical + 1 === uart.count) text += decoder.flush();
    const abs = uart.abs[idx];
    const t = uart.time[idx];
    if (kind === 'csv') {
      rows.push(logical + ',' + abs + ',' + t.toFixed(9) + ',' + bytes.length + ',"'
        + C.bytesToHex(bytes) + '","' + text.replace(/"/g, '""') + '"\n');
    } else {
      let hex = '';
      for (let k = 0; k < bytes.length; k++) hex += bytes[k].toString(16).padStart(2, '0');
      rows.push('    {"logical":' + logical + ',"abs":' + abs + ',"t":' + t
        + ',"len":' + bytes.length + ',"hex":"' + hex + '","text":'
        + JSON.stringify(text) + '}' + (logical + 1 < uart.count ? ',' : '') + '\n');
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
    uartBaud: null,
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
  cfg = { ...cfg, timeUs: 50, clkKhz: 1500, pktcnt: 20, uartBaud: null, pairsPerSecond: rate };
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
  if (trigger) return;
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
        if (trigger && !trigger.runActive) beginTriggerRun();
        else if (!trigger) recordingStartAbs = store.endAbs;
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
        beginTriggerRun();
        acceptPairs = true;
        startedAt = C.now();
        stoppedAt = 0;
        latestAbs = store.totalReceived - 1;
        break;
      }
      case 'uart-configured': {
        uartArmed = acceptPairs && C.validUartBaud(cfg.uartBaud);
        break;
      }
      case 'bytes': {
        if (!store) break;
        const bytes = new Uint8Array(m.buffer);
        parser.push(bytes);
        if (recording) {
          if (!trigger) {
            if (vp.autoAll) { vp.from = store.startAbs; vp.to = store.endAbs; }
            clampViewport();
            scheduleRender(false);
          } else {
            previewFirstCompleteWindow();
          }
          sendStats(false);
        }
        flushUart(false);
        break;
      }
      case 'finish': {
        recording = false;
        acceptPairs = false;
        uartArmed = false;
        stoppedAt = C.now();
        flushUart(true);
        if (trigger) {
          trigger.runActive = false;
          trigger.pending = null;
          trigger.phase = 'stopped';
          postTriggerState('stopped', trigger.id, trigger);
        } else {
          clampViewport();
        }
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
        cfg = { ...cfg, ...m.cfg };
        cfg.pairsPerSecond = m.cfg.pairsPerSecond > 0 ? m.cfg.pairsPerSecond : null;
        if (m.calib) calib = m.calib;
        if (m.capacity && (!store || m.capacity !== store.capacity)) resetStore(m.capacity);
        break;
      }
      case 'viewport': {
        applyViewportMessage(m);
        if (!trigger) clampViewport();
        scheduleRender(false);
        visibleMetrics();
        break;
      }
      case 'viewport-batch': {
        for (const op of m.ops || []) applyViewportMessage(op);
        if (!trigger) clampViewport();
        scheduleRender(false);
        visibleMetrics();
        break;
      }
      case 'metrics':
        visibleMetrics();
        break;
      case 'trigger':
        applyTriggerMessage(m);
        break;
      case 'trigger-level':
        applyTriggerLevelMessage(m);
        break;
      case 'measure':
        measure(m);
        break;
      case 'measure-peaks':
        measurePeaks(m);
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
