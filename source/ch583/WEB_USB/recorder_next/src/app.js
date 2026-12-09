/* global PPCore, WORKER_SOURCE */
'use strict';

const $ = (id) => document.getElementById(id);
const C = PPCore;
const CMD = C.CMD;

const state = {
  port: null,
  reader: null,
  writer: null,
  reading: false,
  recording: false,
  starting: false,
  stopping: false,
  opening: false,
  hardwareStopUnconfirmed: false,
  stopAcknowledged: true,
  cfg: { timeUs: 84, clkKhz: 1300, pktcnt: 20, shuntOhm: 0.33, shuntRangeMv: 163.84, uartCmd: 0x3C, uartFormat: 'raw' },
  device: {},
  stats: null,
  lastFrame: null,
  follow: false,
  source: 'live',
  pending: new Map(),
  workerWaiters: new Map(),
  uartRecent: [],
  uartItems: [],
  uartQueryActive: false,
  uartNext: 0,
  uartQueryText: '',
  uartQueryMode: 'text',
  selectedUart: null,
  frameTimes: [],
  statusTimer: null,
  demoRunning: false,
};

const SPEEDS = [
  [50, '50 мкс · 10 000 пар/с (нужен clk ≥ 1400)'],
  [84, '84 мкс · 5 952 пары/с'],
  [150, '150 мкс'],
  [280, '280 мкс'],
  [540, '540 мкс'],
  [1052, '1052 мкс'],
  [2074, '2074 мкс'],
  [4120, '4120 мкс · ~121 пара/с'],
];

const worker = new Worker(URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' })));
const canvas = $('chart');
const ctx2d = canvas.getContext('2d');
const textDecoder = new TextDecoder('utf-8', { fatal: false });

function log(text, cls = '') {
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = new Date().toLocaleTimeString() + '  ' + text;
  $('log').appendChild(line);
  while ($('log').childElementCount > 300) $('log').firstChild.remove();
  $('log').scrollTop = $('log').scrollHeight;
}
const logErr = (t) => log(t, 'err');
const fmt = (v, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d));
const hex2 = (v) => (v & 255).toString(16).toUpperCase().padStart(2, '0');
const int = (v) => Math.round(v || 0).toLocaleString('ru-RU');
const mib = (v) => (v / 1048576).toFixed(2) + ' МиБ';

function waitForWorker(type, timeoutMs = 8000) {
  if (state.workerWaiters.has(type)) return Promise.reject(new Error('уже ожидается ' + type));
  return new Promise((resolve, reject) => {
    const waiter = { resolve, timer: setTimeout(() => {
      state.workerWaiters.delete(type);
      reject(new Error('таймаут Worker: ' + type));
    }, timeoutMs) };
    state.workerWaiters.set(type, waiter);
  });
}

function resolveWorker(m) {
  const waiter = state.workerWaiters.get(m.type);
  if (!waiter) return;
  clearTimeout(waiter.timer);
  state.workerWaiters.delete(m.type);
  waiter.resolve(m);
}

function rejectWorkerWaiters(error) {
  for (const [type, w] of state.workerWaiters) {
    clearTimeout(w.timer);
    w.reject(error);
    state.workerWaiters.delete(type);
  }
}

worker.onerror = (e) => {
  const error = new Error('Worker: ' + (e.message || e.type));
  logErr(error.message);
  rejectWorkerWaiters(error);
};

// ---------------------------------------------------------------- protocol
function buildCfgPacket() {
  const c = state.cfg;
  const idx = SPEEDS.findIndex((s) => s[0] === c.timeUs);
  const ct = idx < 0 ? 1 : idx;
  const adc = (0xB << 12) | (ct << 3) | (ct << 6) | (ct << 9);
  // INA228 CONFIG[4] = ADCRANGE: 0 -> �163.84 ��, 1 -> �40.96 ��.
  const config = c.shuntRangeMv === 40.96 ? 0x0010 : 0x0000;
  const init = [[0x80, 0x00, 0xC000], [0x80, 0x0B, 0x4000], [0x80, 0x00, config], [0x80, 0x01, adc]];
  const rd = [[0x80, 0x05], [0x80, 0x04], [0, 0], [0, 0]];
  const slp = [[0x80, 0x01, 0], [0, 0, 0]];
  const p = new Uint8Array(40);
  p[0] = 38;
  p[1] = CMD.CFG;
  p[2] = c.pktcnt;
  p[3] = 0;
  p[4] = c.timeUs & 255;
  p[5] = c.timeUs >> 8;
  p[6] = c.clkKhz & 255;
  p[7] = c.clkKhz >> 8;
  let off = 8;
  for (const [a, r, d] of init) { p[off++] = a; p[off++] = r; p[off++] = d & 255; p[off++] = d >> 8; }
  for (const [a, r] of rd) { p[off++] = a; p[off++] = r; }
  for (const [a, r, d] of slp) { p[off++] = a; p[off++] = r; p[off++] = d & 255; p[off++] = d >> 8; }
  return p;
}

function onDeviceFrame(cmd, payload) {
  const p = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (cmd === CMD.VER && p.length >= 4) {
    state.device.dev_id = p[0] | (p[1] << 8);
    state.device.ver = p[2] | (p[3] << 8);
    $('devInfo').textContent = 'DevID 0x' + state.device.dev_id.toString(16)
      + ', Ver 0x' + state.device.ver.toString(16);
  }
  const w = state.pending.get(cmd & 0x7F);
  if (w) {
    clearTimeout(w.timer);
    state.pending.delete(cmd & 0x7F);
    w.resolve({ cmd, payload: p });
  }
}

function sendCmd(bytes, expect, timeoutMs = 1500, retries = 2) {
  return new Promise((resolve) => {
    const key = expect & 0x7F;
    let attempt = 0;
    const once = () => {
      attempt++;
      const timer = setTimeout(() => {
        state.pending.delete(key);
        if (attempt <= retries) once();
        else resolve(null);
      }, timeoutMs);
      state.pending.set(key, { resolve, timer });
      state.writer.write(bytes).catch((e) => logErr('запись в порт: ' + e));
    };
    once();
  });
}

async function connect() {
  if (!('serial' in navigator)) {
    logErr('Web Serial недоступен. Нужен Chrome/Edge в Windows; страница работает и при file://.');
    return;
  }
  try {
    state.port = await navigator.serial.requestPort();
    await state.port.open({ baudRate: 115200 });
    state.writer = state.port.writable.getWriter();
    state.reader = state.port.readable.getReader();
    state.reading = true;
    $('butConnect').textContent = 'Отключить';
    $('butStart').disabled = state.hardwareStopUnconfirmed;
    log('порт открыт');
    readLoop();
    await sendCmd(new Uint8Array([0, CMD.VER]), CMD.VER);
    await sendCmd(new Uint8Array([2, CMD.GRG, 0x80, 0xFE]), CMD.GRG);
    await sendCmd(new Uint8Array([2, CMD.GRG, 0x80, 0xFF]), CMD.GRG);
    const pver = await sendCmd(new Uint8Array([0, CMD.PVER]), CMD.PVER, 700, 0);
    if (pver) log('PVER: версия ' + pver.payload[0] + ', flags 0x' + (pver.payload[1] || 0).toString(16));
    else log('прошивка не ответила на PVER (старая версия протокола)');
    if (state.hardwareStopUnconfirmed) {
      const stopped = await sendCmd(new Uint8Array([1, CMD.CFG, 0]), CMD.CFG, 1500, 1);
      if (stopped && !(stopped.cmd & CMD.ERR_FLAG)) {
        state.hardwareStopUnconfirmed = false;
        $('butStart').disabled = false;
        log('прибор подтвердил остановку после переподключения; можно начинать измерение');
      } else {
        logErr('прибор не подтвердил остановку; запуск измерения заблокирован');
      }
    }
  } catch (e) {
    logErr('не удалось открыть порт: ' + e);
  }
}

async function readLoop() {
  try {
    while (state.reading) {
      const { value, done } = await state.reader.read();
      if (done) break;
      if (!value || !value.length) continue;
      const buf = value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
        ? value.buffer : value.slice().buffer;
      worker.postMessage({ type: 'bytes', buffer: buf }, [buf]);
    }
  } catch (e) {
    if (state.reading) logErr('чтение порта: ' + e);
  }
}

async function disconnect() {
  if (state.starting || state.stopping) { logErr('дождитесь завершения операции'); return; }
  try {
    if (state.recording) await stopRecording(true);
    state.reading = false;
    if (state.reader) { await state.reader.cancel(); state.reader.releaseLock(); state.reader = null; }
    if (state.writer) { state.writer.releaseLock(); state.writer = null; }
    if (state.port) await state.port.close();
    state.port = null;
    $('butConnect').textContent = 'Подключить';
    $('butStart').disabled = true;
    log('порт закрыт');
  } catch (e) {
    logErr('закрытие: ' + e);
  }
}

// ---------------------------------------------------------------- capture
function readConfig() {
  const uartCmd = parseInt($('uartCmd').value, 16);
  state.cfg = {
    timeUs: Number($('speed').value),
    clkKhz: Number($('clk').value),
    pktcnt: Number($('pktcnt').value),
    shuntOhm: Number($('shunt').value),
    shuntRangeMv: Number($('adcRange').value),
    uartCmd: Number.isFinite(uartCmd) ? uartCmd : 0x3C,
    uartFormat: $('uartFormat').value,
  };
  return state.cfg;
}

function setConfigDisabled(disabled) {
  for (const id of ['speed', 'retention', 'clk', 'pktcnt', 'shunt', 'adcRange', 'uartCmd', 'uartFormat']) $(id).disabled = disabled;
}

function capacityForConfig() {
  return Math.max(64, Math.ceil(1e6 / (2 * state.cfg.timeUs) * Number($('retention').value)));
}

async function startRecording() {
  if (state.opening) { logErr('��������� �������� �����'); return; }
  if (!state.port || state.starting || state.recording || state.stopping) return;
  if (state.hardwareStopUnconfirmed) { logErr('сначала переподключите прибор и подтвердите остановку'); return; }
  readConfig();
  if (state.cfg.pktcnt < 2 || state.cfg.pktcnt > 34 || state.cfg.pktcnt % 2) {
    logErr('pktcnt: чётное число 2…34');
    return;
  }
  if (state.stats?.pairs && !confirm('Начать новое измерение? Текущий буфер будет заменён.')) return;
  state.starting = true;
  $('butStart').disabled = true;
  setConfigDisabled(true);
  const capacity = capacityForConfig();
  try {
    const ready = waitForWorker('ready');
    worker.postMessage({
      type: 'init',
      cfg: state.cfg,
      calib: C.defaultCalibration(state.cfg.shuntOhm, state.cfg.shuntRangeMv),
      capacity,
    });
    await ready;
    // Приём включаем до CFG: поток может начаться сразу после ответа прибора.
    worker.postMessage({ type: 'arm' });
    const frd = await sendCmd(new Uint8Array([1, CMD.FRD, 2]), CMD.FRD);
    if (!frd) throw new Error('нет подтверждения FRD');
    const resp = await sendCmd(buildCfgPacket(), CMD.CFG);
    if (!resp) throw new Error('нет подтверждения CFG');
    if (resp.cmd & CMD.ERR_FLAG) throw new Error('прибор отверг CFG (50 мкс требует clk ≥ 1400)');
    worker.postMessage({ type: 'start' });
    state.recording = true;
    state.source = 'live';
    state.follow = false;
    $('follow').checked = false;
    $('butStop').disabled = false;
    $('butSave').disabled = true;
    $('butSavePprec').disabled = true;
    $('stSource').textContent = 'живое измерение';
    state.statusTimer = setInterval(() => {
      if (state.recording) sendCmd(new Uint8Array([0, CMD.STA]), CMD.STA, 900, 0);
    }, 2000);
    log('измерение начато: ' + (1e6 / (2 * state.cfg.timeUs)).toFixed(1) + ' пар/с, ёмкость '
      + int(capacity) + ' пар');
  } catch (e) {
    logErr('старт: ' + e.message);
    worker.postMessage({ type: 'finish' });
    if (state.recording) await stopRecording(true);
    $('butStart').disabled = !state.port;
    setConfigDisabled(false);
  } finally {
    state.starting = false;
    if (!state.recording && !state.stopping) {
      $('butStart').disabled = !state.port || state.hardwareStopUnconfirmed;
      setConfigDisabled(false);
    }
  }
}

async function stopRecording(silent = false) {
  if (!state.recording || state.stopping || state.starting) return;
  state.stopping = true;
  state.stopAcknowledged = true;
  $('butStop').disabled = true;
  $('butStart').disabled = true;
  clearInterval(state.statusTimer);
  try {
    const reply = await sendCmd(new Uint8Array([1, CMD.CFG, 0]), CMD.CFG, 1500, 2);
    state.stopAcknowledged = !!reply && !(reply.cmd & CMD.ERR_FLAG);
    await new Promise((r) => setTimeout(r, 250));
    const finished = waitForWorker('finished');
    worker.postMessage({ type: 'finish' });
    await finished;
    state.recording = false;
    if (!state.stopAcknowledged) {
      state.hardwareStopUnconfirmed = true;
      logErr('буфер зафиксирован, но прибор не подтвердил остановку. Переподключите прибор.');
    } else if (!silent) log('измерение остановлено и зафиксировано');
    $('butSave').disabled = !(state.stats && state.stats.pairs);
    $('butSavePprec').disabled = !(state.stats && state.stats.pairs);
  } catch (e) {
    logErr('остановка: ' + e.message);
  } finally {
    state.stopping = false;
    $('butStart').disabled = !state.port || state.hardwareStopUnconfirmed;
    $('butStop').disabled = true;
    setConfigDisabled(false);
  }
}

// ---------------------------------------------------------------- stats/frames
function renderStats(s) {
  if (!s) return;
  state.stats = s;
  $('stPairs').textContent = int(s.pairs);
  $('stReceived').textContent = int(s.received) + ' / ' + int(s.evicted);
  $('stRate').textContent = int(s.pairsPerSecond);
  $('stTime').textContent = s.elapsedSeconds.toFixed(1) + ' с';
  $('stMem').textContent = mib(s.storage.totalBytes) + ' (raw ' + mib(s.storage.rawBytes)
    + ' + LOD ' + (s.storage.summaryBytes / 1024).toFixed(0) + ' КиБ)';
  $('stBad').textContent = s.badFrames + ' / ' + s.deviceErrors;
  $('stUart').textContent = int(s.uartPackets) + ' / ' + int(s.uartDroppedPackets);
  $('stDio').textContent = s.lastDio === null ? '—' : '0x' + hex2(s.lastDio)
    + '  ' + (s.lastDio & 255).toString(2).padStart(8, '0');
  if (s.loss) {
    $('stLoss').textContent = '≤ ' + int(s.loss.missingPairsUpperBound) + ' (FIFO ' + int(s.loss.blocksDropped) + ')';
  } else if (s.counters) {
    $('stLoss').textContent = 'кольцо ' + int(s.counters.readsLostRing) + ', I2C ' + int(s.counters.i2cErrors);
  } else $('stLoss').textContent = 'нет данных';
  if (state.source !== 'file') {
    $('butSave').disabled = s.pairs === 0;
    $('butSavePprec').disabled = s.pairs === 0;
    $('butUartJson').disabled = !s.uartPackets;
    $('butUartCsv').disabled = !s.uartPackets;
  }
}

function drawFrame(m) {
  ctx2d.setTransform(1, 0, 0, 1, 0, 0);
  ctx2d.clearRect(0, 0, canvas.width, canvas.height);
  ctx2d.drawImage(m.bitmap, 0, 0, canvas.width, canvas.height);
  m.bitmap.close?.();
  state.lastFrame = m.stats;
  const s = m.stats;
  const now = performance.now();
  state.frameTimes.push(now);
  while (state.frameTimes.length && now - state.frameTimes[0] > 1000) state.frameTimes.shift();
  $('stFrame').textContent = s.totalMs.toFixed(2) + ' мс · '
    + (s.raw ? 'raw' : 'LOD ' + s.level) + ' · ' + s.step.toFixed(2) + ' пар/px';
  $('stWindow').textContent = (s.from / pps()).toFixed(3)
    + '…' + (s.to / pps()).toFixed(3) + ' с · ' + int(s.to - s.from) + ' пар' + (s.autoAll ? ' · весь буфер' : '');
  $('stView').textContent = s.dots ? 'точки отсчётов' : (s.exact ? 'точный уровень' : 'min/max envelope');
  if ($('follow').checked !== s.follow) $('follow').checked = s.follow;
}

function pps() {
  const explicit = Number(state.cfg.pairsPerSecond);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  return 1e6 / (2 * state.cfg.timeUs);
}

function renderMetrics(m) {
  const kU = state.calib?.k_bus_mv_per_code || 0.01220703125;
  const kI = state.calib?.k_shunt_ma_per_code
    || C.defaultCalibration(state.cfg.shuntOhm, state.cfg.shuntRangeMv).k_shunt_ma_per_code;
  const w = m.win;
  $('mwPairs').textContent = int(w.pairs);
  $('mwU').textContent = w.minU === null ? '—' : fmt(w.minU * kU, 1) + ' … ' + fmt(w.maxU * kU, 1) + ' мВ';
  $('mwI').textContent = w.minI === null ? '—' : fmt(w.minI * kI, 4) + ' … ' + fmt(w.maxI * kI, 4) + ' мА';
  $('mwAvg').textContent = w.avgU === null ? 'по кнопке' : fmt(w.avgU * kU, 1) + ' мВ / ' + fmt(w.avgI * kI, 4) + ' мА';
  $('mwDio').textContent = '0x' + hex2(w.dioOr) + ', смен ' + int(w.dioChanges);
  const a = m.all;
  $('maU').textContent = a.minU === null ? '—' : fmt(a.minU * kU, 1) + ' … ' + fmt(a.maxU * kU, 1) + ' мВ';
  $('maI').textContent = a.minI === null ? '—' : fmt(a.minI * kI, 4) + ' … ' + fmt(a.maxI * kI, 4) + ' мА';
}

// ---------------------------------------------------------------- UART UI
function appendUartBatch(m) {
  const all = new Uint8Array(m.buffer);
  for (const it of m.items) {
    const bytes = all.subarray(it.offset, it.offset + it.len);
    const fullText = textDecoder.decode(bytes);
    const printable = fullText.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '.');
    state.uartRecent.push({
      logical: -1,
      abs: it.abs,
      t: it.t,
      len: it.len,
      flags: it.flags,
      text: printable.slice(0, 240),
      hex: C.bytesToHex(bytes, 80),
      fullText,
      fullHex: C.bytesToHex(bytes),
    });
  }
  if (state.uartRecent.length > 10000) state.uartRecent.splice(0, state.uartRecent.length - 10000);
  if (!state.uartQueryActive) {
    state.uartItems = state.uartRecent;
    renderUartList($('uartAuto').checked);
  }
  $('uartInfo').textContent = 'пакетов ' + int(m.totalPackets)
    + (m.droppedPackets ? ', потеряно ' + int(m.droppedPackets) : '');
}

function renderUartList(stickBottom = false) {
  const list = $('uartList');
  const spacer = $('uartSpacer');
  const rowH = 27;
  spacer.style.height = Math.max(1, state.uartItems.length * rowH) + 'px';
  if (stickBottom) list.scrollTop = list.scrollHeight;
  const visible = Math.ceil(list.clientHeight / rowH) + 2;
  const start = Math.max(0, Math.floor(list.scrollTop / rowH) - 1);
  const end = Math.min(state.uartItems.length, start + visible + 2);
  // Remove old rows, keep the spacer.
  for (const el of [...list.children]) if (el !== spacer) el.remove();
  spacer.textContent = '';
  for (let k = start; k < end; k++) {
    const it = state.uartItems[k];
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'uart-row' + (state.selectedUart === it ? ' selected' : '');
    row.style.top = (k * rowH) + 'px';
    row.dataset.index = String(k);
    const time = document.createElement('span');
    time.className = 'uart-time';
    time.textContent = it.t.toFixed(3) + ' с';
    const preview = document.createElement('span');
    preview.className = 'uart-preview';
    preview.textContent = $('uartMode').value === 'hex' ? it.hex : it.text;
    preview.title = it.len + ' байт, abs ' + it.abs;
    const len = document.createElement('span');
    len.className = 'uart-len';
    len.textContent = String(it.len);
    row.append(time, preview, len);
    spacer.appendChild(row);
  }
  if (!state.uartItems.length) {
    const empty = document.createElement('div');
    empty.className = 'uart-empty';
    empty.textContent = state.uartQueryActive ? 'ничего не найдено' : 'UART-пакетов пока нет';
    spacer.appendChild(empty);
  }
}

function selectUart(index) {
  const it = state.uartItems[index];
  if (!it) return;
  state.selectedUart = it;
  $('uartSelected').textContent = 't=' + it.t.toFixed(6) + ' с · abs=' + int(it.abs)
    + ' · ' + it.len + ' байт' + (it.flags ? ' · flags=0x' + hex2(it.flags) : '') + '\n'
    + it.fullText + '\nHEX: ' + it.fullHex;
  renderUartList(false);
  const p = pps();
  const st = state.stats;
  const min = st ? st.absoluteStart : 0;
  const max = st ? st.absoluteEnd : it.abs + p;
  const oldSpan = state.lastFrame && !state.lastFrame.autoAll
    ? state.lastFrame.to - state.lastFrame.from : Math.round(p * 0.5);
  const span = Math.max(8, Math.min(oldSpan, max - min || oldSpan));
  let from = it.abs - span / 2;
  from = Math.max(min, Math.min(from, max - span));
  state.follow = false;
  $('follow').checked = false;
  worker.postMessage({ type: 'viewport', follow: false, autoAll: false, setRange: [from, from + span] });
}

function runUartQuery(fromLogical = 0) {
  const query = $('uartSearch').value;
  state.uartQueryText = query;
  state.uartQueryMode = $('uartSearchMode').value;
  if (!query) {
    state.uartQueryActive = false;
    state.uartItems = state.uartRecent;
    $('uartQueryStatus').textContent = '';
    renderUartList(true);
    return;
  }
  state.uartQueryActive = true;
  worker.postMessage({
    type: 'uart-query',
    query,
    mode: state.uartQueryMode,
    fromLogical,
    limit: 300,
  });
}

function showUartQuery(m) {
  if (m.fromLogical === undefined) {
    // no-op; worker echoes via nextLogical below
  }
  const existing = m.query === state.uartQueryText && m.mode === state.uartQueryMode;
  if (!existing) return;
  const requestFrom = m.nextLogical - m.scanned;
  if (requestFrom > 0 && state.uartItems !== state.uartRecent) {
    // append next page
  } else {
    state.uartItems = [];
  }
  for (const it of m.items) {
    state.uartItems.push({
      logical: it.logical,
      abs: it.abs,
      t: it.t,
      len: it.len,
      flags: it.flags,
      text: it.text,
      hex: it.hex,
      fullText: it.text,
      fullHex: it.hex,
    });
  }
  state.uartNext = m.nextLogical;
  $('butUartMore').disabled = m.nextLogical >= m.total;
  $('uartQueryStatus').textContent = 'найдено в просмотренном: ' + m.matched + '; пакетов: '
    + m.scanned + '; следующий logical=' + m.nextLogical + ' / ' + m.total;
  renderUartList(false);
}

// ---------------------------------------------------------------- viewport
let viewportOps = [];
let viewportRaf = 0;
function queueViewport(msg) {
  // Сохраняем порядок операций внутри одного animation frame: быстрые
  // wheel/pan не должны терять часть смещения или кратности zoom.
  viewportOps.push(msg);
  if (viewportRaf) return;
  viewportRaf = requestAnimationFrame(() => {
    const ops = viewportOps;
    viewportOps = [];
    viewportRaf = 0;
    worker.postMessage({ type: 'viewport-batch', ops });
  });
}

function viewState() {
  return {
    width: Math.max(200, Math.round(canvas.clientWidth)),
    height: Math.max(180, Math.round(canvas.clientHeight)),
    dpr: window.devicePixelRatio || 1,
    showDio: $('showDio').checked,
    showPoints: $('showPoints').checked,
    showRange: $('showRange').checked,
    showGrid: $('showGrid').checked,
    overlay: $('overlay').checked,
  };
}

function pushView(extra = {}) {
  worker.postMessage({ type: 'viewport', view: viewState(), ...extra });
}

function fitView() {
  state.follow = false;
  $('follow').checked = false;
  queueViewport({ fit: true, follow: false });
}

function initChart() {
  const resize = () => {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(canvas.clientWidth * dpr));
    canvas.height = Math.max(1, Math.round(canvas.clientHeight * dpr));
    pushView();
  };
  window.addEventListener('resize', resize);
  resize();

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const factor = e.deltaY < 0 ? 1.3 : 1 / 1.3;
    if (factor < 1 && $('follow').checked) { state.follow = false; $('follow').checked = false; }
    queueViewport({
      zoomAt: { x: e.clientX - rect.left, width: rect.width, factor },
      autoAll: false,
      follow: state.follow,
    });
  }, { passive: false });

  let drag = null;
  let lastSample = 0;
  canvas.addEventListener('pointerdown', (e) => {
    drag = { x: e.clientX, moved: 0 };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    const rect = canvas.getBoundingClientRect();
    if (drag) {
      const dx = e.clientX - drag.x;
      drag.x = e.clientX;
      drag.moved += Math.abs(dx);
      if (drag.moved > 3 && dx) {
        state.follow = false;
        $('follow').checked = false;
        queueViewport({ panByPixels: { dx, width: rect.width }, autoAll: false, follow: false });
      }
    }
    const now = performance.now();
    if (now - lastSample > 35) {
      lastSample = now;
      worker.postMessage({ type: 'sample', x: e.clientX - rect.left, width: rect.width });
    }
  });
  canvas.addEventListener('pointerup', (e) => {
    const moved = drag ? drag.moved : 0;
    const rect = canvas.getBoundingClientRect();
    drag = null;
    // Нижняя полоса — обзор: клик центрирует окно в выбранной точке всей записи.
    if (moved <= 3 && e.clientY - rect.top > rect.height * 0.89 && state.stats) {
      const f = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const start = state.stats.absoluteStart;
      const end = Math.max(start + 1, state.stats.absoluteEnd);
      const span = state.lastFrame && !state.lastFrame.autoAll
        ? state.lastFrame.to - state.lastFrame.from : Math.round(pps() * 0.5);
      let from = start + f * (end - start) - span / 2;
      from = Math.max(start, Math.min(from, end - span));
      state.follow = false;
      $('follow').checked = false;
      queueViewport({ autoAll: false, follow: false, setRange: [from, from + span] });
    } else if (moved <= 3) {
      worker.postMessage({ type: 'metrics', withAvg: $('withAvg').checked });
    }
  });
  canvas.addEventListener('dblclick', fitView);
  canvas.addEventListener('pointerleave', () => { $('curInfo').textContent = 'курсор вне графика'; });
}

// ---------------------------------------------------------------- files
function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-'
    + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

async function openFile(file) {
  if (state.opening) return;
  state.opening = true;
  try {
    $('progress').textContent = 'чтение ' + file.name + '…';
    const buf = await file.arrayBuffer();
    const opened = waitForWorker('opened', 30000);
    worker.postMessage({ type: 'open-pprec', buffer: buf }, [buf]);
    await opened;
  } catch (e) {
    logErr('открытие: ' + e.message);
    $('progress').textContent = '';
  } finally {
    state.opening = false;
  }
}

// ---------------------------------------------------------------- worker messages
worker.onmessage = (ev) => {
  const m = ev.data;
  resolveWorker(m);
  switch (m.type) {
    case 'boot':
      break;
    case 'ready': {
      state.calib = C.defaultCalibration(state.cfg.shuntOhm, state.cfg.shuntRangeMv);
      $('storageInfo').textContent = 'буфер ' + int(m.capacity) + ' пар · ' + mib(m.storage.totalBytes)
        + ' (raw ' + mib(m.storage.rawBytes) + ' + summaries ' + (m.storage.summaryBytes / 1024).toFixed(0) + ' КиБ)';
      break;
    }
    case 'started':
      state.recording = true;
      log('Worker начал приём');
      break;
    case 'stats':
      renderStats(m.stats);
      break;
    case 'frame':
      drawFrame(m);
      break;
    case 'metrics':
      renderMetrics(m);
      break;
    case 'sample':
      if (m.sample) {
        $('curInfo').textContent = 'пара ' + int(m.sample.pair) + ' · ' + m.sample.timeSeconds.toFixed(4)
          + ' с · U ' + fmt(m.sample.u_mV, 2) + ' мВ · I ' + fmt(m.sample.i_mA, 4)
          + ' мА · DIO 0x' + hex2(m.sample.dio);
      }
      break;
    case 'frame-cmd':
      onDeviceFrame(m.cmd, m.payload);
      break;
    case 'uart':
      appendUartBatch(m);
      break;
    case 'uart-query-result':
      showUartQuery(m);
      break;
    case 'blob': {
      const ext = m.kind === 'pprec' ? 'pprec'
        : (m.kind === 'ppview2' ? 'ppv2' : (m.kind === 'uart-json' ? 'json' : 'csv'));
      const uartKind = m.kind === 'uart-json' || m.kind === 'uart-csv';
      downloadBlob(m.blob, 'pp-' + stamp() + (uartKind ? '-uart' : '') + '.' + ext);
      log('сохранено: ' + (m.pairs !== undefined ? int(m.pairs) + ' пар' : '')
        + (m.packets !== undefined ? ', ' + int(m.packets) + ' UART-пакетов' : ''));
      break;
    }
    case 'opened': {
      state.source = 'file';
      state.calib = m.header.calib || state.calib;
      if (m.header.cfg && m.header.cfg.time_us) {
        state.cfg.timeUs = m.header.cfg.time_us;
        state.cfg.clkKhz = m.header.cfg.clk_khz || state.cfg.clkKhz;
        state.cfg.pktcnt = m.header.cfg.pktcnt || state.cfg.pktcnt;
        state.cfg.pairsPerSecond = m.header.cfg.pairs_per_s || null;
        state.cfg.shuntRangeMv = m.header.cfg.shunt_range_mv
          || m.header.calib?.shunt_range_mv || state.cfg.shuntRangeMv;
        if (m.header.calib && m.header.calib.shunt_ohm) state.cfg.shuntOhm = m.header.calib.shunt_ohm;
        $('speed').value = String(state.cfg.timeUs);
        $('clk').value = String(state.cfg.clkKhz);
        $('pktcnt').value = String(state.cfg.pktcnt);
        $('shunt').value = String(state.cfg.shuntOhm);
        $('adcRange').value = String(state.cfg.shuntRangeMv);
        updateCalibrationInfo();
      }
      $('stSource').textContent = 'файл';
      $('progress').textContent = '';
      $('butSave').disabled = m.length === 0;
      $('butSavePprec').disabled = m.length === 0;
      log('запись открыта: ' + int(m.length) + ' пар, ' + (m.header.cfg?.pairs_per_s || '?') + ' пар/с');
      break;
    }
    case 'progress':
      if (m.what === 'demo') {
        $('progress').textContent = 'демо ' + Math.round(m.done / m.total * 100) + '%';
      } else $('progress').textContent = m.what + ' ' + Math.round(m.done / m.total * 100) + '%';
      break;
    case 'demo-ready':
      state.demoRunning = false;
      state.source = 'file';
      state.cfg.timeUs = 50;
      state.cfg.clkKhz = 1500;
      state.cfg.pairsPerSecond = 10000;
      $('speed').value = '50';
      $('clk').value = '1500';
      $('stSource').textContent = 'демо';
      $('progress').textContent = '';
      $('butSave').disabled = false;
      $('butSavePprec').disabled = false;
      $('butDemo').disabled = false;
      log('демо готово: ' + int(m.length) + ' пар, UART ' + int(m.uartPackets));
      break;
    case 'finished':
      state.recording = false;
      log('запись зафиксирована: ' + int(m.stats.pairs) + ' пар');
      break;
    case 'reset-ok':
      state.stats = null;
      $('stPairs').textContent = '0';
      $('butSave').disabled = true;
      $('butSavePprec').disabled = true;
      $('storageInfo').textContent = 'буфер ' + int(m.capacity) + ' пар · ' + mib(m.storage.totalBytes);
      break;
    case 'event':
      if (m.eventType !== 'misalign') log('событие ' + m.eventType + ': ' + JSON.stringify(m.data));
      break;
    case 'fatal':
    case 'error':
      logErr(m.message);
      rejectWorkerWaiters(new Error(m.message || 'worker error'));
      if (state.demoRunning) {
        state.demoRunning = false;
        $('butDemo').disabled = false;
      }
      break;
    default:
      break;
  }
};

// ---------------------------------------------------------------- UI init
function updateCalibrationInfo() {
  const c = C.defaultCalibration(state.cfg.shuntOhm, state.cfg.shuntRangeMv);
  $('calInfo').textContent = 'Для записи: шунт ' + c.shunt_ohm + ' Ом, VSHUNT ±'
    + c.shunt_range_mv.toFixed(2).replace('.', ',') + ' мВ → предел ±'
    + c.shunt_full_scale_ma.toFixed(2) + ' мА; I[мА] = код × '
    + c.k_shunt_ma_per_code.toExponential(6) + '.';
}

function updateStorageEstimate() {
  readConfig();
  updateCalibrationInfo();
  const cap = capacityForConfig();
  const est = C.estimateStorage(cap);
  $('storageEstimate').textContent = '≈ ' + int(est.capacity) + ' пар = ' + mib(est.totalBytes)
    + ' (7 Б/пара; при 10k пар/с и 5 мин ≈ 21 МиБ)';
}

function init() {
  for (const [us, label] of SPEEDS) {
    const o = document.createElement('option');
    o.value = String(us);
    o.textContent = label;
    $('speed').appendChild(o);
  }
  $('speed').value = '84';
  $('retention').value = '300';
  $('shunt').value = '0.33';
  $('adcRange').value = '163.84';
  $('uartCmd').value = '3C';
  $('uartFormat').value = 'raw';
  state.calib = C.defaultCalibration();

  $('butConnect').addEventListener('click', () => (state.port ? disconnect() : connect()));
  $('butStart').addEventListener('click', startRecording);
  $('butStop').addEventListener('click', () => stopRecording(false));
  $('butDemo').addEventListener('click', () => {
    if (state.recording || state.starting || state.stopping || state.demoRunning || state.opening) {
      logErr('сначала остановите измерение/дождитесь демо');
      return;
    }
    if (state.stats?.pairs && !confirm('Заменить текущий буфер синтетическим демо?')) return;
    state.demoRunning = true;
    $('butDemo').disabled = true;
    worker.postMessage({ type: 'demo', seconds: Number($('demoSeconds').value), rate: 10000 });
  });
  $('butClear').addEventListener('click', () => {
    if (state.recording || state.starting || state.stopping || state.opening) { logErr('сначала остановите измерение/дождитесь открытия'); return; }
    if (state.stats?.pairs && !confirm('Очистить буфер?')) return;
    readConfig();
    state.calib = C.defaultCalibration(state.cfg.shuntOhm, state.cfg.shuntRangeMv);
    worker.postMessage({ type: 'reset', capacity: capacityForConfig(), cfg: state.cfg,
      calib: state.calib });
    state.source = 'live';
    state.uartRecent = [];
    state.uartItems = [];
    state.uartQueryActive = false;
    renderUartList(false);
    $('stSource').textContent = 'живая запись';
  });
  $('butSave').addEventListener('click', () => worker.postMessage({ type: 'save-combined' }));
  $('butSavePprec').addEventListener('click', () => worker.postMessage({ type: 'save-pprec' }));
  $('butUartJson').addEventListener('click', () => worker.postMessage({ type: 'export-uart', kind: 'json' }));
  $('butUartCsv').addEventListener('click', () => worker.postMessage({ type: 'export-uart', kind: 'csv' }));
  $('fileOpen').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if ((state.recording || state.starting || state.stopping) && f) {
      logErr('сначала остановите измерение');
      e.target.value = '';
      return;
    }
    if (f) {
      state.uartRecent = [];
      state.uartItems = [];
      state.uartQueryActive = false;
      renderUartList(false);
      openFile(f);
    }
    e.target.value = '';
  });

  $('butFit').addEventListener('click', fitView);
  $('butZoomIn').addEventListener('click', () => {
    const r = canvas.getBoundingClientRect();
    queueViewport({ zoomAt: { x: r.width / 2, width: r.width, factor: 2 }, autoAll: false, follow: state.follow });
  });
  $('butZoomOut').addEventListener('click', () => {
    const r = canvas.getBoundingClientRect();
    queueViewport({ zoomAt: { x: r.width / 2, width: r.width, factor: 0.5 }, autoAll: false, follow: state.follow });
  });
  $('follow').addEventListener('change', () => {
    state.follow = $('follow').checked;
    if (state.follow && state.lastFrame) {
      queueViewport({
        follow: true,
        autoAll: false,
        setRange: [state.lastFrame.from, state.lastFrame.to],
      });
    } else queueViewport({ follow: false });
  });
  for (const id of ['showDio', 'showPoints', 'showRange', 'showGrid', 'overlay']) {
    $(id).addEventListener('change', () => pushView());
  }
  $('withAvg').addEventListener('change', () => {
    worker.postMessage({ type: 'metrics', withAvg: $('withAvg').checked });
  });
  for (const id of ['speed', 'retention', 'clk', 'pktcnt', 'shunt', 'adcRange']) {
    $(id).addEventListener('change', updateStorageEstimate);
  }
  $('uartCmd').addEventListener('change', () => {
    readConfig();
    worker.postMessage({ type: 'set-config', cfg: state.cfg });
  });
  $('uartFormat').addEventListener('change', () => {
    readConfig();
    worker.postMessage({ type: 'set-config', cfg: state.cfg });
  });

  $('uartList').addEventListener('scroll', () => renderUartList(false));
  $('uartList').addEventListener('click', (e) => {
    const row = e.target.closest('.uart-row');
    if (row) selectUart(Number(row.dataset.index));
  });
  $('uartAuto').addEventListener('change', () => renderUartList(true));
  $('uartMode').addEventListener('change', () => renderUartList(false));
  $('butUartSearch').addEventListener('click', () => runUartQuery(0));
  $('butUartMore').addEventListener('click', () => runUartQuery(state.uartNext));
  $('uartSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') runUartQuery(0); });
  $('butUartReset').addEventListener('click', () => {
    $('uartSearch').value = '';
    runUartQuery(0);
  });

  initChart();
  updateStorageEstimate();
  setInterval(() => worker.postMessage({ type: 'poll' }), 500);
  window.addEventListener('beforeunload', (e) => {
    if (state.recording || (state.stats && state.stats.pairs)) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  const query = new URLSearchParams(location.search);
  const autoDemo = query.has('demo') ? Math.max(0.1, Number(query.get('demo')) || 5) : 0;
  const initialReady = autoDemo ? waitForWorker('ready', 10000) : null;
  worker.postMessage({
    type: 'init',
    cfg: state.cfg,
    calib: C.defaultCalibration(),
    capacity: Math.ceil(1e6 / (2 * 84) * 300),
  });
  if (autoDemo) {
    initialReady.then(() => {
      state.demoRunning = true;
      $('butDemo').disabled = true;
      worker.postMessage({ type: 'demo', seconds: autoDemo, rate: 10000 });
    }).catch((e) => logErr(e.message));
  }
  log('готово. Откройте демо без прибора или подключите порт. Страница ничего не отправляет в сеть.');
}

init();
