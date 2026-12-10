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
  connecting: false,
  recording: false,
  starting: false,
  stopping: false,
  opening: false,
  hardwareStopUnconfirmed: false,
  stopAcknowledged: true,
  cfg: { timeUs: 84, clkKhz: 1300, pktcnt: 20, shuntOhm: 0.33, shuntRangeMv: 163.84, uartBaud: null },
  device: {},
  stats: null,
  lastFrame: null,
  lastError: '',
  pointerOnPlot: false,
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
  chartUartOpen: false,
  frameTimes: [],
  statusTimer: null,
  statusRequest: null,
  demoRunning: false,
};

const measurement = { active: false, a: null, b: null, result: null, revision: 0, raf: 0, peakId: 0, peakRevision: -1 };
const triggerMode = { settings: null, engaged: false, id: 0, pickSource: null, pickLevel: null };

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
let textDecoder = new TextDecoder('utf-8', { fatal: false });

function log(text, cls = '') {
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = new Date().toLocaleTimeString() + '  ' + text;
  $('log').appendChild(line);
  while ($('log').childElementCount > 300) $('log').firstChild.remove();
  $('log').scrollTop = $('log').scrollHeight;
}
function logErr(text) {
  log(text, 'err');
  state.lastError = text;
  updateWarnings();
}
const fmt = (v, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d));
const hex2 = (v) => (v & 255).toString(16).toUpperCase().padStart(2, '0');
const int = (v) => Math.round(v || 0).toLocaleString('ru-RU');
const mib = (v) => (v / 1048576).toFixed(2) + ' МиБ';

function waitForWorker(type, timeoutMs = 8000) {
  if (state.workerWaiters.has(type)) return Promise.reject(new Error('уже ожидается ' + type));
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, timer: setTimeout(() => {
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

function updateUartCapabilityUi() {
  const el = $('uartCapability');
  if (!el) return;
  if (!state.port) {
    el.textContent = 'Поддержка UART будет проверена после подключения.';
  } else if (!state.device.uartChecked) {
    el.textContent = 'Проверка поддержки UART…';
  } else if (state.device.uartAvailable) {
    el.textContent = 'Поддержка UART подтверждена прошивкой.';
  } else {
    el.textContent = 'UART не поддерживается: ' + (state.device.uartReason || 'прошивка не подтвердила поддержку')
      + '. Аналоговая запись доступна.';
  }
}

function onDeviceFrame(cmd, payload) {
  const p = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (cmd === CMD.VER && p.length >= 4) {
    state.device.dev_id = p[0] | (p[1] << 8);
    state.device.ver = p[2] | (p[3] << 8);
    const label = 'DevID 0x' + state.device.dev_id.toString(16) + ', Ver 0x' + state.device.ver.toString(16);
    $('devInfo').textContent = $('devInfo').title = label;
    $('butConnect').title = label;
  }
  const w = state.pending.get(cmd & 0x7F);
  if (w) {
    clearTimeout(w.timer);
    state.pending.delete(cmd & 0x7F);
    w.resolve({ cmd, payload: p });
  }
}

function requestStatus(timeoutMs = 900) {
  if (state.statusRequest) return state.statusRequest;
  const request = sendCmd(new Uint8Array([0, CMD.STA]), CMD.STA, timeoutMs, 0)
    .finally(() => { if (state.statusRequest === request) state.statusRequest = null; });
  state.statusRequest = request;
  return request;
}

async function setDeviceUartBaud(baud) {
  const reply = await sendCmd(C.encodeUartCfg(baud), CMD.UART_CFG, 1500, 0);
  const checked = C.checkUartCfgReply(reply, baud);
  if (!checked.ok) throw new Error('UART: ' + checked.reason);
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
  if (state.connecting) return;
  if (!('serial' in navigator)) {
    logErr('Web Serial недоступен. Нужен Chrome/Edge в Windows; страница работает и при file://.');
    return;
  }
  state.connecting = true;
  state.device.uartAvailable = false;
  state.device.uartChecked = false;
  updateCaptureControls();
  try {
    state.port = await navigator.serial.requestPort();
    await state.port.open({ baudRate: 115200 });
    if (typeof state.port.setSignals === 'function') {
      try { await state.port.setSignals({ dataTerminalReady: true }); }
      catch (e) { log('DTR не включён: ' + e.message); }
    }
    state.writer = state.port.writable.getWriter();
    state.reader = state.port.readable.getReader();
    updateUartCapabilityUi();
    state.reading = true;
    $('butConnect').textContent = 'Отключить';
    $('devInfo').textContent = $('devInfo').title = 'порт открыт';
    $('devInfo').hidden = false;
    state.lastError = '';
    updateCaptureControls();
    log('порт открыт');
    readLoop();
    await sendCmd(new Uint8Array([0, CMD.VER]), CMD.VER);
    await sendCmd(new Uint8Array([2, CMD.GRG, 0x80, 0xFE]), CMD.GRG);
    await sendCmd(new Uint8Array([2, CMD.GRG, 0x80, 0xFF]), CMD.GRG);
    const pver = await sendCmd(new Uint8Array([0, CMD.PVER]), CMD.PVER, 700, 0);
    if (!pver) {
      state.device.uartAvailable = false;
      state.device.uartReason = 'нет ответа на PVER (старая прошивка)';
      log('прошивка не ответила на PVER; аналоговая запись доступна, UART отключён');
    } else if (pver.cmd & CMD.ERR_FLAG) {
      state.device.uartAvailable = false;
      state.device.uartReason = 'PVER вернул ERR';
      log('PVER вернул ERR; аналоговая запись доступна, UART отключён');
    } else {
      state.device.uartAvailable = C.hasUartCapability(pver.payload);
      if (state.device.uartAvailable) {
        state.device.uartReason = '';
        log('PVER: версия ' + pver.payload[0] + ', flags 0x' + (pver.payload[1] || 0).toString(16));
      } else {
        state.device.uartReason = pver.payload.length < 4
          ? 'короткий ответ PVER'
          : 'нужны версия ≥3 и флаг 0x02';
        log(state.device.uartReason + '; аналоговая запись доступна, UART отключён');
      }
    }
    state.device.uartChecked = true;
    updateUartCapabilityUi();
    if (state.hardwareStopUnconfirmed) {
      const stopped = await sendCmd(new Uint8Array([1, CMD.CFG, 0]), CMD.CFG, 1500, 1);
      if (stopped && !(stopped.cmd & CMD.ERR_FLAG)) {
        state.hardwareStopUnconfirmed = false;
        state.lastError = '';
        updateCaptureControls();
        log('прибор подтвердил остановку после переподключения; можно начинать измерение');
      } else {
        logErr('прибор не подтвердил остановку; запуск измерения заблокирован');
      }
    }
  } catch (e) {
    if (!state.reading) {
      try {
        if (state.reader) { await state.reader.cancel(); state.reader.releaseLock(); }
        if (state.writer) state.writer.releaseLock();
        if (state.port) await state.port.close();
      } catch (_) { /* the port may already have disconnected */ }
      state.reader = state.writer = null;
      state.port = null;
      $('butConnect').textContent = 'Подключить';
      $('devInfo').hidden = true;
    }
    logErr('не удалось открыть порт: ' + e);
  } finally {
    state.connecting = false;
    updateCaptureControls();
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
    updateUartCapabilityUi();
    $('butConnect').textContent = 'Подключить';
    $('butConnect').title = '';
    $('devInfo').hidden = true;
    updateCaptureControls();
    log('порт закрыт');
  } catch (e) {
    logErr('закрытие: ' + e);
  }
}

// ---------------------------------------------------------------- capture
function readConfig() {
  state.cfg = {
    timeUs: Number($('speed').value),
    clkKhz: Number($('clk').value),
    pktcnt: Number($('pktcnt').value),
    shuntOhm: Number($('shunt').value),
    shuntRangeMv: Number($('adcRange').value),
    uartBaud: Number($('uartBaud').value),
  };
  return state.cfg;
}

function setConfigDisabled(disabled) {
  for (const id of ['speed', 'retention', 'clk', 'pktcnt', 'shunt', 'adcRange']) $(id).disabled = disabled;
  $('uartBaud').disabled = disabled || (!!state.port && state.device.uartChecked && !state.device.uartAvailable);
}

function capacityForConfig() {
  return Math.max(64, Math.ceil(1e6 / (2 * state.cfg.timeUs) * Number($('retention').value)));
}

async function startRecording() {
  if (state.opening || state.demoRunning) return;
  if (!state.port || state.connecting || state.starting || state.recording || state.stopping) return;
  if (state.hardwareStopUnconfirmed) { logErr('сначала переподключите прибор и подтвердите остановку'); return; }
  readConfig();
  const uartSupported = state.device.uartAvailable === true;
  if (uartSupported && !C.validUartBaud(state.cfg.uartBaud)) {
    logErr('Скорость UART должна быть целым числом 300…921600 бод');
    return;
  }
  state.cfg.uartBaud = uartSupported ? state.cfg.uartBaud : null;
  if (state.cfg.pktcnt < 2 || state.cfg.pktcnt > 34 || state.cfg.pktcnt % 2) {
    logErr('pktcnt: чётное число 2…34');
    return;
  }
  if ((state.stats?.pairs || state.stats?.uartPackets) && !confirm('Начать новое измерение? Текущий буфер будет заменён.')) return;
  state.starting = true;
  state.source = 'live';
  state.stats = null;
  state.lastError = '';
  $('stSource').textContent = 'живое измерение';
  resetUartView();
  clearSample();
  setTriggerPick(null);
  resetMeasurement();
  updateCaptureControls();
  const capacity = capacityForConfig();
  let uartCfgAttempted = false;
  let cfgTimedOut = false;
  try {
    const ready = waitForWorker('ready');
    worker.postMessage({
      type: 'init',
      cfg: state.cfg,
      calib: C.defaultCalibration(state.cfg.shuntOhm, state.cfg.shuntRangeMv),
      capacity,
    });
    await ready;
    if (triggerMode.settings?.windowMs) sendTriggerSettings(triggerMode.settings);
    else if (triggerMode.settings) $('triggerInfo').textContent = 'Триггер: ждём первый кадр записи';
    // Приём включаем до CFG: поток может начаться сразу после ответа прибора.
    worker.postMessage({ type: 'arm' });
    const frd = await sendCmd(new Uint8Array([1, CMD.FRD, 2]), CMD.FRD);
    if (!frd || frd.cmd & CMD.ERR_FLAG) throw new Error('прибор не подтвердил формат измерений FRD');
    if (state.device.uartAvailable) {
      uartCfgAttempted = true;
      await setDeviceUartBaud(state.cfg.uartBaud);
      worker.postMessage({ type: 'uart-configured' });
      log('UART RX настроен: ' + int(state.cfg.uartBaud) + ' бод · PB4 · 8N1');
    } else {
      log('UART отключён: ' + (state.device.uartReason || 'прошивка не подтвердила поддержку')
        + '; аналоговая запись продолжается без UART');
    }
    const resp = await sendCmd(buildCfgPacket(), CMD.CFG);
    if (!resp) {
      cfgTimedOut = true;
      throw new Error('нет подтверждения CFG');
    }
    if (resp.cmd & CMD.ERR_FLAG) throw new Error('прибор отверг CFG (50 мкс требует clk ≥ 1400)');
    worker.postMessage({ type: 'start' });
    state.recording = true;
    setFollow(false);
    state.statusTimer = setInterval(() => {
      if (state.recording) requestStatus(900);
    }, 2000);
    log('измерение начато: ' + (1e6 / (2 * state.cfg.timeUs)).toFixed(1) + ' пар/с, ёмкость '
      + int(capacity) + ' пар');
  } catch (e) {
    let message = e.message;
    if (cfgTimedOut) {
      const stopReply = await sendCmd(new Uint8Array([1, CMD.CFG, 0]), CMD.CFG, 1500, 1);
      state.stopAcknowledged = !!stopReply && !(stopReply.cmd & CMD.ERR_FLAG);
      if (!state.stopAcknowledged) {
        state.hardwareStopUnconfirmed = true;
        message += '; прибор не подтвердил остановку';
      }
      await new Promise((r) => setTimeout(r, 250));
    } else if (uartCfgAttempted && !state.recording) {
      try { await setDeviceUartBaud(0); }
      catch (disarmError) { message += '; не удалось подтвердить UART disarm: ' + disarmError.message; }
    }
    logErr('старт: ' + message);
    worker.postMessage({ type: 'finish' });
    if (state.recording) await stopRecording(true);
  } finally {
    state.starting = false;
    updateCaptureControls();
  }
}

async function stopRecording(silent = false) {
  if (!state.recording || state.stopping || state.starting) return;
  state.stopping = true;
  setTriggerPick(null);
  state.stopAcknowledged = true;
  updateCaptureControls();
  clearInterval(state.statusTimer);
  try {
    const reply = await sendCmd(new Uint8Array([1, CMD.CFG, 0]), CMD.CFG, 1500, 2);
    state.stopAcknowledged = !!reply && !(reply.cmd & CMD.ERR_FLAG);
    await new Promise((r) => setTimeout(r, 250));
    // Drain the UART tail first. Settle a periodic STA, then request one final
    // post-shutdown snapshot only from UART-capable firmware.
    if (state.statusRequest) await state.statusRequest;
    if (state.device.uartAvailable && state.stopAcknowledged) await requestStatus(900);
    const finished = waitForWorker('finished');
    worker.postMessage({ type: 'finish' });
    await finished;
    state.recording = false;
    if (!state.stopAcknowledged) {
      state.hardwareStopUnconfirmed = true;
      logErr('буфер зафиксирован, но прибор не подтвердил остановку. Переподключите прибор.');
    } else if (!silent) log('измерение остановлено и зафиксировано');
  } catch (e) {
    logErr('остановка: ' + e.message);
  } finally {
    state.stopping = false;
    updateCaptureControls();
  }
}

// ---------------------------------------------------------------- stats/frames
function updateWarnings() {
  const s = state.stats;
  const messages = [];
  if (state.lastError) messages.push(state.lastError);
  else if (state.hardwareStopUnconfirmed) messages.push('Прибор не подтвердил остановку');
  if (s?.badFrames || s?.deviceErrors || s?.counters?.i2cErrors || s?.counters?.uartHwOverruns
    || s?.counters?.uartLineErrors) messages.push('Ошибки кадров / прибора / UART');
  if (s?.seqLost || s?.uartDroppedPackets || s?.counters?.blocksDropped || s?.counters?.readsLostRing
    || s?.counters?.uartSwDroppedBytes) {
    messages.push('Потери данных');
  } else if (s?.loss?.missingPairsUpperBound) messages.push('Возможны пропуски');
  const text = messages.join(' · ');
  const alert = $('statusAlert');
  if (alert.textContent !== text) alert.textContent = alert.title = text;
  alert.hidden = !text;
}

function updateUartNote() {
  $('uartNote').textContent = state.source === 'demo'
    ? 'Демо: синтетические UART-пакеты, не данные RX прибора.'
    : state.source === 'file'
      ? 'UART-журнал загружен из файла; привязка времени к аналогу приблизительная.'
      : 'Привязка времени UART к аналоговому отсчёту приблизительная.';
}

function updateCaptureControls() {
  const { port, stats, recording, starting, stopping, opening, demoRunning, connecting, hardwareStopUnconfirmed, source } = state;
  updateUartNote();
  const replacing = starting || opening || demoRunning;
  const locked = replacing || recording || stopping;
  $('butConnect').disabled = connecting;
  $('butStart').hidden = recording || stopping;
  $('butStart').disabled = !port || locked || connecting || hardwareStopUnconfirmed;
  $('butStop').hidden = !recording && !stopping;
  $('butStop').disabled = starting || stopping;
  $('butOpen').disabled = $('butDemo').disabled = $('butClear').disabled = locked;
  $('butSave').disabled = $('butSavePprec').disabled = replacing || stopping || !stats?.pairs;
  $('butUartJson').disabled = $('butUartCsv').disabled = replacing || stopping || !stats?.uartPackets;
  $('emptyChart').hidden = locked || !!stats?.pairs;
  updateMeasureAvailability();
  updateTriggerControls();
  setConfigDisabled(locked);

  const status = $('runStatus');
  const [mode, text] = stopping ? ['busy', 'Остановка']
    : recording ? ['active', 'Запись']
    : starting ? ['busy', 'Запуск']
    : connecting ? ['busy', 'Подключение']
    : opening ? ['busy', 'Открытие']
    : demoRunning ? ['busy', 'Подготовка демо']
    : source === 'demo' ? ['ready', 'Демо']
    : source === 'file' ? ['ready', 'Файл']
    : stats?.pairs ? ['ready', 'Записано']
    : port ? ['ready', 'Готов'] : ['idle', 'Ожидание'];
  if (status.textContent !== text) {
    status.dataset.state = mode;
    status.textContent = text;
  }
  $('captureInfo').textContent = stats?.pairs && !replacing
    ? int(captureRate(stats)) + ' пар/с · ' + fmt(captureDuration(stats), 1).replace('.', ',') + ' с'
    : 'Нет данных';
  updateWarnings();
}

function captureRate(s) {
  return state.source === 'live' ? s.pairsPerSecond : s.pairs ? pps() : 0;
}

function captureDuration(s) {
  return state.source === 'live' ? s.elapsedSeconds : s.pairs / pps();
}

function renderStats(s) {
  if (!s) return;
  const previous = state.stats;
  state.stats = s;
  if (previous && !state.lastFrame?.trigger && ['a', 'b'].some((key) => {
    const abs = measurement[key];
    return abs !== null && abs >= previous.absoluteStart && abs < s.absoluteStart;
  })) {
    // Do not display a partial interval after the ring overwrites one end.
    requestMeasurement();
  }
  $('stPairs').textContent = int(s.pairs);
  $('stReceived').textContent = int(s.received) + ' / ' + int(s.evicted);
  $('stRate').textContent = int(captureRate(s));
  $('stTime').textContent = fmt(captureDuration(s), 1) + ' с';
  $('stMem').textContent = mib(s.storage.totalBytes) + ' (raw ' + mib(s.storage.rawBytes)
    + ' + LOD ' + (s.storage.summaryBytes / 1024).toFixed(0) + ' КиБ)';
  $('stBad').textContent = s.badFrames + ' / ' + s.deviceErrors;
  $('stUart').textContent = int(s.uartPackets) + ' / ' + int(s.uartDroppedPackets)
    + ' пак. · ' + int(s.uartDroppedBytes) + ' Б';
  const counters = s.counters;
  $('stUartSw').textContent = counters?.uartSwDroppedBytes == null ? 'нет данных'
    : int(counters.uartSwDroppedBytes) + ' Б';
  $('stUartHw').textContent = counters?.uartHwOverruns == null && counters?.uartLineErrors == null
    ? 'нет данных'
    : int(counters.uartHwOverruns || 0) + ' / ' + int(counters.uartLineErrors || 0);
  $('stDio').textContent = s.lastDio === null ? '—' : '0x' + hex2(s.lastDio)
    + '  ' + (s.lastDio & 255).toString(2).padStart(8, '0');
  const losses = [];
  if (s.loss) losses.push('оценка ≤ ' + int(s.loss.missingPairsUpperBound) + ' пар');
  if (s.counters?.blocksDropped != null) losses.push('FIFO ' + int(s.counters.blocksDropped));
  if (s.counters?.readsLostRing != null) losses.push('кольцо ' + int(s.counters.readsLostRing));
  if (s.counters?.i2cErrors != null) losses.push('I2C ' + int(s.counters.i2cErrors));
  if (s.seqLost) losses.push('seq ' + int(s.seqLost));
  $('stLoss').textContent = losses.join(' · ') || 'нет данных';
  updateUartCount(s.uartPackets, s.uartDroppedPackets);
  updateCaptureControls();
}

function drawFrame(m) {
  ctx2d.setTransform(1, 0, 0, 1, 0, 0);
  ctx2d.clearRect(0, 0, canvas.width, canvas.height);
  ctx2d.drawImage(m.bitmap, 0, 0, canvas.width, canvas.height);
  m.bitmap.close?.();
  const previousTrigger = state.lastFrame?.trigger;
  state.lastFrame = m.stats;
  const shownTrigger = m.stats.trigger;
  if (!!shownTrigger !== !!previousTrigger || shownTrigger?.abs !== previousTrigger?.abs) {
    // A/B belongs to one displayed window, not to the next trigger capture.
    clearSample();
    setMeasureCursors(null, null);
    measurement.peakRevision = -1;
  }
  updateChartUartDetail();
  const s = m.stats;
  renderWindowAverage(s.windowAvg);
  updateMeasureAvailability();
  drawMeasureOverlay();
  armTriggerFromFirstFrame(s);
  updateTriggerControls();
  drawTriggerGuide();
  const now = performance.now();
  state.frameTimes.push(now);
  while (state.frameTimes.length && now - state.frameTimes[0] > 1000) state.frameTimes.shift();
  $('stFrame').textContent = s.totalMs.toFixed(2) + ' мс · '
    + (s.raw ? 'raw' : 'LOD ' + s.level) + ' · ' + s.step.toFixed(2) + ' пар/px';
  $('stWindow').textContent = (s.from / s.pps).toFixed(3)
    + '…' + (s.to / s.pps).toFixed(3) + ' с · ' + int(s.to - s.from) + ' пар'
    + (s.trigger ? ' · триггер' : s.autoAll ? ' · весь буфер' : '');
  $('stView').textContent = s.dots ? 'точки отсчётов' : (s.exact ? 'точный уровень' : 'min/max');
}

function displaySample(sample) {
  $('curT').textContent = 't ' + (sample ? fmt(sample.timeSeconds, 4) + ' с' : '—');
  $('curI').textContent = 'I ' + (sample ? fmt(sample.i_mA, 4) + ' мА' : '—');
  $('curU').textContent = 'U ' + (sample ? fmt(sample.u_mV, 2) + ' мВ' : '—');
  $('curDio').textContent = 'DIO ' + (sample ? '0x' + hex2(sample.dio) : '—');
  $('curT').title = sample ? 'Пара ' + int(sample.pair) : '';
}

function clearSample() {
  state.pointerOnPlot = false;
  displaySample(null);
}

function pps() {
  const explicit = Number(state.cfg.pairsPerSecond);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  return 1e6 / (2 * state.cfg.timeUs);
}

function renderMetrics(m) {
  const { k_bus_mv_per_code: kU, k_shunt_ma_per_code: kI } = m.calib;
  const w = m.win;
  $('mwPairs').textContent = int(w.pairs);
  $('mwU').textContent = w.minU === null ? '—' : fmt(w.minU * kU, 1) + ' … ' + fmt(w.maxU * kU, 1) + ' мВ';
  $('mwI').textContent = w.minI === null ? '—' : fmt(w.minI * kI, 4) + ' … ' + fmt(w.maxI * kI, 4) + ' мА';
  $('mwAvg').textContent = w.avgU === null ? '—'
    : 'I ' + measureValue(w.avgI * kI, 'мА') + ' · U ' + measureValue(w.avgU * kU, 'мВ');
  $('mwDio').textContent = '0x' + hex2(w.dioOr) + ', смен ' + int(w.dioChanges);
  const a = m.all;
  $('maU').textContent = a.minU === null ? '—' : fmt(a.minU * kU, 1) + ' … ' + fmt(a.maxU * kU, 1) + ' мВ';
  $('maI').textContent = a.minI === null ? '—' : fmt(a.minI * kI, 4) + ' … ' + fmt(a.maxI * kI, 4) + ' мА';
}

// ---------------------------------------------------------------- UART UI
function setUartOpen(open) {
  $('uartPanel').hidden = !open;
  const toggle = $('butUartToggle');
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute('aria-label', open ? 'Скрыть панель UART' : 'Показать панель UART');
  if (open) renderUartList($('uartAuto').checked && !state.uartQueryActive && !state.selectedUart);
}

function updateUartCount(packets, dropped) {
  const count = $('uartCount');
  count.textContent = int(packets);
  count.hidden = !packets;
  $('uartInfo').textContent = 'пакетов ' + int(packets) + (dropped ? ', веб-журнал вытеснил ' + int(dropped) : '');
}

function resetUartView() {
  state.uartRecent = [];
  textDecoder = new TextDecoder('utf-8', { fatal: false });
  state.uartItems = state.uartRecent;
  state.uartQueryActive = false;
  state.uartQueryText = '';
  state.uartNext = 0;
  state.selectedUart = null;
  state.chartUartOpen = false;
  $('chartUartDetail').hidden = true;
  $('chartUartText').textContent = '';
  $('uartSearch').value = '';
  $('uartSelected').hidden = true;
  $('uartSelected').textContent = $('uartQueryStatus').textContent = '';
  $('butUartMore').disabled = $('butUartMore').hidden = true;
  $('uartList').scrollTop = 0;
  updateUartCount(0, 0);
  renderUartList(false);
}

function appendUartBatch(m) {
  const all = new Uint8Array(m.buffer);
  for (const it of m.items) {
    const bytes = all.subarray(it.offset, it.offset + it.len);
    const fullText = textDecoder.decode(bytes, { stream: true });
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
  updateUartCount(m.totalPackets, m.droppedPackets);
}

function renderUartList(stickBottom = false) {
  if ($('uartPanel').hidden) return;
  const list = $('uartList');
  const spacer = $('uartSpacer');
  const active = document.activeElement;
  const focusIndex = spacer.contains(active) ? active.dataset.index : null;
  const rowH = 27;
  spacer.style.height = Math.max(1, state.uartItems.length * rowH) + 'px';
  if (stickBottom) list.scrollTop = list.scrollHeight;
  const visible = Math.ceil(list.clientHeight / rowH) + 2;
  const start = Math.max(0, Math.floor(list.scrollTop / rowH) - 1);
  const end = Math.min(state.uartItems.length, start + visible + 2);
  spacer.textContent = '';
  for (let k = start; k < end; k++) {
    const it = state.uartItems[k];
    const row = document.createElement('button');
    row.type = 'button';
    const selected = state.selectedUart === it;
    row.className = 'uart-row' + (selected ? ' selected' : '');
    row.setAttribute('aria-pressed', String(selected));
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
    if (row.dataset.index === focusIndex) row.focus({ preventScroll: true });
  }
  if (!state.uartItems.length) {
    const empty = document.createElement('div');
    empty.className = 'uart-empty';
    empty.textContent = state.uartQueryActive ? 'ничего не найдено' : 'UART-пакетов пока нет';
    spacer.appendChild(empty);
  }
}

function updateChartUartDetail() {
  const detail = $('chartUartDetail');
  const frame = state.lastFrame;
  const stats = state.stats;
  const abs = state.selectedUart?.abs;
  if (!state.chartUartOpen || !$('showUartLabels').checked || !frame?.layout || !stats?.pairs
    || !Number.isFinite(abs) || abs < frame.from || abs >= frame.to
    || (!frame.trigger && (abs < stats.absoluteStart || abs >= stats.absoluteEnd))) {
    detail.hidden = true;
    return;
  }
  const { width, plotLeft, plotWidth, plotTop, axisTop } = frame.layout;
  const top = plotTop + 6;
  const maxHeight = Math.min(190, axisTop - top - 8);
  if (width < 150 || maxHeight < 48) {
    detail.hidden = true;
    return;
  }
  const x = plotLeft + (abs - frame.from) / Math.max(1, frame.to - frame.from) * plotWidth;
  const maxWidth = Math.min(390, width - 16);
  const placeLeft = x + 8 + maxWidth > width - 8 && x - 8 - maxWidth >= 8;
  detail.dataset.side = placeLeft ? 'left' : 'right';
  detail.style.left = (placeLeft ? x - 8 : Math.min(x + 8, width - 8 - maxWidth)) + 'px';
  detail.style.top = top + 'px';
  detail.style.maxHeight = maxHeight + 'px';
  detail.hidden = false;
}

function selectUart(index) {
  const it = state.uartItems[index];
  if (!it) return;
  state.selectedUart = it;
  const s = state.stats;
  const range = s && it.abs >= s.absoluteStart && it.abs < s.absoluteEnd ? rangeCenteredAt(it.abs) : null;
  const detail = $('uartSelected');
  detail.textContent = 't=' + it.t.toFixed(6) + ' с · отсчёт ' + int(it.abs) + ' · ' + it.len + ' Б'
    + (it.flags ? ' · flags=0x' + hex2(it.flags) : '')
    + (s && !range ? '\nАналоговый отсчёт вне буфера' : '')
    + '\n' + it.fullText.trimEnd() + '\nHEX: ' + it.fullHex.replace(/([0-9a-f]{2})(?=[0-9a-f])/gi, '$1 ');
  detail.hidden = false;
  detail.scrollTop = 0;
  $('chartUartTitle').textContent = 'UART · ' + it.t.toFixed(6) + ' с';
  const chartText = $('chartUartText');
  chartText.textContent = it.fullText.replace(/\r\n?/g, '\n') || 'Нет текста';
  state.chartUartOpen = true;
  updateChartUartDetail();
  chartText.scrollTop = 0;
  renderUartList(false);
  if (range) setFollow(false);
  queueViewport({ view: { selectedUartAbs: it.abs }, ...(range ? { follow: false, setRange: range } : {}) });
}

function runUartQuery(fromLogical = 0) {
  const query = $('uartSearch').value;
  const mode = $('uartSearchMode').value;
  if (query !== state.uartQueryText || mode !== state.uartQueryMode) fromLogical = 0;
  state.uartQueryText = query;
  state.uartQueryMode = mode;
  $('butUartMore').disabled = $('butUartMore').hidden = true;
  if (!query) {
    state.uartQueryActive = false;
    state.uartItems = state.uartRecent;
    state.uartNext = 0;
    $('uartQueryStatus').textContent = '';
    renderUartList($('uartAuto').checked);
    return;
  }
  if (!fromLogical) {
    state.uartItems = [];
    $('uartList').scrollTop = 0;
  }
  state.uartQueryActive = true;
  $('uartQueryStatus').textContent = 'Поиск…';
  worker.postMessage({
    type: 'uart-query',
    query,
    mode: state.uartQueryMode,
    fromLogical,
    limit: 300,
  });
}

function showUartQuery(m) {
  if (!state.uartQueryActive || m.query !== state.uartQueryText || m.mode !== state.uartQueryMode) return;
  for (const it of m.items) {
    state.uartItems.push({
      logical: it.logical,
      abs: it.abs,
      t: it.t,
      len: it.len,
      flags: it.flags,
      text: it.text,
      hex: it.hex,
      fullText: it.fullText,
      fullHex: it.fullHex,
    });
  }
  state.uartNext = m.nextLogical;
  $('butUartMore').disabled = $('butUartMore').hidden = m.nextLogical >= m.total;
  $('uartQueryStatus').textContent = 'Найдено: ' + int(state.uartItems.length)
    + ' · просмотрено ' + int(m.nextLogical) + ' из ' + int(m.total);
  renderUartList(false);
}

// ---------------------------------------------------------------- measurements
const measureFormat = new Intl.NumberFormat('ru-RU', { maximumSignificantDigits: 7 });
function measureValue(value, unit) {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  return (abs > 0 && abs < 1e-4 ? value.toExponential(3).replace('.', ',') : measureFormat.format(value)) + ' ' + unit;
}

function renderWindowAverage(avg) {
  const i = 'I ' + measureValue(avg?.i_mA, 'мА');
  const u = 'U ' + measureValue(avg?.u_mV, 'мВ');
  if ($('avgI').textContent !== i) $('avgI').textContent = i;
  if ($('avgU').textContent !== u) $('avgU').textContent = u;
}

function updateMeasureAvailability() {
  const disabled = !state.stats?.pairs || !state.lastFrame?.windowAvg
    || state.starting || state.opening || state.demoRunning;
  $('butMeasure').disabled = $('butMeasurePeaks').disabled = disabled;
}

function isMeasureEvicted(key) {
  const abs = measurement[key];
  const frame = state.lastFrame;
  if (abs === null) return false;
  const outside = frame?.trigger ? abs < frame.from || abs >= frame.to : abs < (state.stats?.absoluteStart ?? 0);
  return outside || (measurement.result !== null && !measurement.result[key]);
}

const measureTimestamp = (seconds) => fmt(seconds, 6).replace('.', ',') + ' с';

function measureDuration(seconds) {
  return seconds === 0 || seconds >= 1 ? measureValue(seconds, 'с')
    : seconds >= 0.001 ? measureValue(seconds * 1000, 'мс') : measureValue(seconds * 1e6, 'мкс');
}

function renderMeasurement() {
  const { active, a, b, result } = measurement;
  const haveCursors = a !== null || b !== null;
  $('butMeasure').setAttribute('aria-pressed', String(active));
  $('chartWrap').classList.toggle('measuring', active);
  if (!active && canvas.style.cursor) canvas.style.cursor = '';
  $('measureBar').hidden = !active;
  $('measureStatsTitle').hidden = $('measureStats').hidden = !active && !haveCursors;
  $('butMeasureClear').disabled = !haveCursors;
  const endpoint = (key) => {
    if (measurement[key] === null) return '—';
    if (isMeasureEvicted(key)) return 'Вне буфера';
    const sample = result?.[key];
    return sample ? [measureTimestamp(sample.timeSeconds), measureValue(sample.i_mA, 'мА'),
      measureValue(sample.u_mV, 'мВ')].join(' · ') : '…';
  };
  const range = isMeasureEvicted('a') || isMeasureEvicted('b') ? null : result?.range;
  const time = range ? 'Δt ' + measureDuration(range.dtSeconds) + ' · 1/Δt '
    + (range.dtSeconds > 0 ? measureValue(1 / range.dtSeconds, 'Гц') : '—') : '—';
  const delta = range ? 'ΔI ' + measureValue(range.deltaI_mA, 'мА')
    + ' · ΔU ' + measureValue(range.deltaU_mV, 'мВ') : '—';
  const analog = (min, max, mean, unit) => measureValue(min, unit) + ' … '
    + measureValue(max, unit) + ' · ср. ' + measureValue(mean, unit);
  const charge = range ? measureValue(range.charge_mAh * 1000, 'мкА·ч') : '—';
  const readouts = {
    abA: endpoint('a'), abB: endpoint('b'), abTime: time, abDelta: delta,
    abI: range ? analog(range.minI_mA, range.maxI_mA, range.avgI_mA, 'мА') : '—',
    abU: range ? analog(range.minU_mV, range.maxU_mV, range.avgU_mV, 'мВ') : '—',
    abCharge: range ? charge + ' (' + measureValue(range.charge_mAh, 'мА·ч') + ')' : '—',
    abPower: range ? measureValue(range.avgPower_mW, 'мВт') : '—',
    abPairs: range ? int(range.pairs) : '—',
    abDio: range ? int(range.dioChanges) : '—',
  };
  for (const [id, text] of Object.entries(readouts)) $(id).textContent = text;
  if (range) {
    $('measureResultTime').textContent = time;
    $('measureResultDelta').textContent = delta;
    $('measureResultI').textContent = 'I: ' + readouts.abI;
    $('measureResultU').textContent = 'U: ' + readouts.abU;
    $('measureResultEnergy').textContent = 'Q ' + charge + ' · P̄ ' + readouts.abPower;
    $('measureResultCounts').textContent = 'Пар ' + readouts.abPairs + ' · Смен DIO ' + readouts.abDio;
  }
  const expired = ['a', 'b'].filter(isMeasureEvicted).map((key) => key.toUpperCase());
  $('measureSummary').textContent = range ? ''
    : expired.length ? 'Вне буфера: ' + expired.join('/')
    : a === null ? 'Щёлкните по графику, чтобы поставить A'
    : b === null ? 'Щёлкните, чтобы поставить B' : 'Расчёт…';
  $('butMeasureCopy').disabled = !(result?.a || result?.b);
  drawMeasureOverlay();
}

function drawMeasureOverlay() {
  const frame = state.lastFrame;
  const overlay = $('measureOverlay');
  const { active, a, b, result } = measurement;
  overlay.hidden = !active || !frame?.windowAvg || (a === null && b === null);
  if (overlay.hidden) return;
  const { width, height, plotLeft, plotWidth, plotTop, axisTop } = frame.layout;
  const span = frame.to - frame.from;
  const x = (abs) => plotLeft + (abs - frame.from) / span * plotWidth;
  const pctX = (px) => px / width * 100 + '%';
  const place = (el, left) => {
    el.style.left = pctX(left);
    el.style.top = plotTop / height * 100 + '%';
    el.style.height = (axisTop - plotTop) / height * 100 + '%';
  };
  for (const key of ['a', 'b']) {
    const marker = $(key === 'a' ? 'measureA' : 'measureB');
    const abs = measurement[key];
    marker.hidden = abs === null || isMeasureEvicted(key) || abs < frame.from || abs >= frame.to;
    if (marker.hidden) continue;
    const left = x(abs);
    place(marker, left);
    marker.dataset.side = left > width * 0.56 ? 'left' : 'right';
    const tag = marker.firstElementChild;
    const label = key.toUpperCase() + ' ' + measureTimestamp(abs / frame.pps);
    if (tag.textContent !== label) tag.textContent = label;
  }
  const band = $('measureBand');
  const card = $('measureResult');
  const from = Math.max(frame.from, Math.min(a, b));
  const to = Math.min(frame.to, Math.max(a, b));
  const inView = a !== null && b !== null && to >= from && from < frame.to
    && !isMeasureEvicted('a') && !isMeasureEvicted('b');
  band.hidden = !inView || to === from;
  if (!band.hidden) {
    place(band, x(from));
    band.style.width = pctX(x(to) - x(from));
  }

  const plotHeight = axisTop - plotTop;
  card.hidden = !inView || !result?.range || plotHeight < 54 || plotWidth < 120;
  if (card.hidden) return;
  // Use the visible part of the selection. Coincident cursors still have a result.
  const offset = Math.min(42, Math.max(6, plotHeight - 60));
  card.toggleAttribute('data-compact', plotHeight < 220 || plotWidth < 225);
  card.style.setProperty('--ab-center', pctX(x(from + (to - from) / 2)));
  card.style.setProperty('--ab-width', pctX(x(to) - x(from)));
  card.style.setProperty('--plot-left', pctX(plotLeft));
  card.style.setProperty('--plot-width', pctX(plotWidth));
  card.style.top = 'calc(' + plotTop / height * 100 + '% + ' + offset + 'px)';
  card.style.maxHeight = 'calc(' + plotHeight / height * 100 + '% - ' + offset + 'px)';
}

function requestMeasurement() {
  measurement.revision++;
  measurement.result = null;
  $('measureStatus').textContent = '';
  renderMeasurement();
  if (measurement.raf || (measurement.a === null && measurement.b === null)) return;
  measurement.raf = requestAnimationFrame(() => {
    measurement.raf = 0;
    const { revision, a, b } = measurement;
    if (a !== null || b !== null) worker.postMessage({ type: 'measure', id: revision, a, b });
  });
}

function setMeasureCursors(a, b) {
  if (measurement.a === a && measurement.b === b) return;
  measurement.a = a;
  measurement.b = b;
  requestMeasurement();
}

function setMeasureMode(active) {
  measurement.active = active;
  renderMeasurement();
}

function resetMeasurement() {
  measurement.active = false;
  measurement.a = measurement.b = null;
  requestMeasurement();
}

function placeMeasureCursor(point, key, offset = 0) {
  const frame = state.lastFrame;
  if (!measurement.active || $('butMeasure').disabled || !frame) return;
  const lo = Math.max(frame.trigger ? frame.from : state.stats.absoluteStart, Math.ceil(frame.from));
  const hi = Math.ceil(frame.to) - 1;
  if (lo > hi) return;
  const f = point.x / point.width + offset;
  const abs = Math.max(lo, Math.min(hi, Math.round(frame.from + f * (frame.to - frame.from))));
  if (key === 'a') setMeasureCursors(abs, measurement.b);
  else if (key === 'b' || (measurement.a !== null && measurement.b === null && !isMeasureEvicted('a'))) {
    setMeasureCursors(measurement.a, abs);
  } else setMeasureCursors(abs, null);
}

function legacyCopy(text) {
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true;
  area.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0';
  document.body.appendChild(area);
  const focused = document.activeElement;
  area.select();
  try { return document.execCommand('copy'); }
  finally { area.remove(); focused?.focus({ preventScroll: true }); }
}

async function copyMeasurement() {
  const fields = [
    ['A: t · I · U', 'abA'], ['B: t · I · U', 'abB'], ['Время', 'abTime'], ['Разности B − A', 'abDelta'],
    ['I: min … max · среднее', 'abI'], ['U: min … max · среднее', 'abU'], ['Заряд', 'abCharge'],
    ['Средняя мощность', 'abPower'], ['Пар', 'abPairs'], ['DIO: смены маски', 'abDio'],
  ];
  const text = 'PowerProfiler — измерение A/B\n' + fields.map(([label, id]) => label + ': ' + $(id).textContent).join('\n');
  const revision = measurement.revision;
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch (_) {
    // Local file or browser policy may deny the asynchronous Clipboard API.
    try { copied = legacyCopy(text); } catch (_) { /* reported below */ }
  }
  if (revision === measurement.revision) {
    $('measureStatus').textContent = copied ? 'Скопировано' : 'Не удалось скопировать';
  }
}

function initMeasurement() {
  const toggle = $('butMeasure');
  toggle.addEventListener('click', () => setMeasureMode(!measurement.active));
  $('butMeasureClear').addEventListener('click', () => setMeasureCursors(null, null));
  $('butMeasureCopy').addEventListener('click', copyMeasurement);
  $('butMeasurePeaks').addEventListener('click', () => {
    const { from, to } = state.lastFrame;
    $('measureStatus').textContent = '';
    measurement.peakRevision = measurement.revision;
    worker.postMessage({ type: 'measure-peaks', id: ++measurement.peakId, from, to });
  });
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'KeyM' || e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey
      || toggle.disabled || document.querySelector('dialog[open], details[open]')
      || e.target.closest?.('input, textarea, select, [contenteditable]')) return;
    e.preventDefault();
    setMeasureMode(!measurement.active);
  });
}

// ---------------------------------------------------------------- trigger
function visibleTriggerWindow(frame = state.lastFrame) {
  if (!frame?.windowAvg || !(frame.pps > 0) || frame.to <= frame.from) return null;
  const span = frame.to - frame.from;
  return { windowMs: span * 1000 / frame.pps, pairs: Math.round(span), previewFrom: Math.round(frame.from) };
}

function updateTriggerControls() {
  const enabled = !!triggerMode.settings;
  const busy = state.starting || state.stopping || state.opening || state.demoRunning;
  const window = visibleTriggerWindow();
  const tooWide = window && window.pairs > C.MAX_TRIGGER_PAIRS;
  const windowMs = window?.windowMs ?? triggerMode.settings?.windowMs;
  const readout = windowMs ? measureValue(windowMs, 'мс') : 'По первому кадру';
  if ($('triggerWindowReadout').textContent !== readout) $('triggerWindowReadout').textContent = readout;
  $('triggerWindowHint').hidden = !tooWide;
  $('triggerMenu').dataset.enabled = String(enabled);
  $('butTriggerApply').disabled = busy || !!tooWide;
  $('butTriggerApply').textContent = enabled ? 'Применить' : 'Включить';
  $('butTriggerOff').disabled = busy || !enabled;
  $('butTriggerPick').disabled = busy || !state.lastFrame?.levelAxes?.[$('triggerSource').value];
  $('triggerGuideLabel').disabled = busy;
}

function sendTriggerSettings(settings, previewFrom) {
  triggerMode.engaged = !!settings;
  worker.postMessage({ type: 'trigger', id: ++triggerMode.id,
    settings: settings && { ...settings, previewFrom } });
}

function armTriggerFromFirstFrame(frame) {
  if (!state.recording || state.starting || state.stopping || frame.trigger
    || !triggerMode.settings || triggerMode.engaged) return;
  const range = visibleTriggerWindow(frame);
  if (!range) return;
  triggerMode.settings.windowMs = range.windowMs;
  sendTriggerSettings(triggerMode.settings, range.previewFrom);
}

function setTriggerSettings(settings) {
  setTriggerPick(null);
  if (!settings && !triggerMode.settings && !triggerMode.engaged) return;
  const range = visibleTriggerWindow();
  if (settings) {
    settings.windowMs = range?.windowMs ?? (triggerMode.engaged ? triggerMode.settings?.windowMs : null);
    setFollow(false);
  }
  triggerMode.settings = settings;
  if (settings?.windowMs && state.recording) sendTriggerSettings(settings, range?.previewFrom);
  else if (triggerMode.engaged) sendTriggerSettings(null);
  $('triggerInfo').textContent = !settings ? '' : !state.recording ? 'Триггер: при следующем старте'
    : settings.windowMs ? 'Триггер: ожидание фронта' : 'Триггер: ждём первый кадр записи';
  updateTriggerControls();
  drawTriggerGuide();
}

function renderTriggerState(m) {
  if (m.id !== triggerMode.id || m.phase === 'off') return;
  if (m.phase === 'invalid') {
    setTriggerSettings(null);
    logErr(m.message || 'Неверные настройки триггера');
    return;
  }
  const stopped = m.phase === 'stopped';
  const message = (m.phase === 'captured' || stopped) && m.abs !== null
    ? 'T ' + measureTimestamp(m.timeSeconds) + (stopped ? ' · стоп' : '')
    : stopped ? 'нет срабатываний'
    : m.phase === 'collecting' ? 'сбор окна' : 'ожидание фронта';
  $('triggerInfo').textContent = 'Триггер: ' + message + ' · окно ' + measureValue(m.windowMs, 'мс');
}

function drawTriggerGuide() {
  const frame = state.lastFrame;
  const { pickSource, pickLevel, settings } = triggerMode;
  const source = pickSource ?? settings?.source;
  const level = pickSource ? pickLevel : settings?.level;
  const axis = frame?.levelAxes?.[source];
  const guide = $('triggerGuide');
  guide.hidden = !axis || !Number.isFinite(level) || level < axis.min || level > axis.max || axis.max <= axis.min;
  if (guide.hidden) return;
  const { plotLeft, plotWidth, width, height } = frame.layout;
  const y = axis.bottom - (level - axis.min) / (axis.max - axis.min) * (axis.bottom - axis.top);
  guide.style.left = plotLeft / width * 100 + '%';
  guide.style.width = plotWidth / width * 100 + '%';
  guide.style.top = y / height * 100 + '%';
  $('triggerGuideLabel').hidden = !!pickSource;
  $('triggerGuidePreview').hidden = !pickSource;
  const label = $(pickSource ? 'triggerGuidePreview' : 'triggerGuideLabel');
  const text = 'T ' + source.toUpperCase() + ' ' + measureValue(level, source === 'i' ? 'мА' : 'мВ');
  if (label.textContent !== text) label.textContent = text;
}

function setTriggerPick(source) {
  if (source === triggerMode.pickSource) return;
  triggerMode.pickSource = source;
  triggerMode.pickLevel = null;
  $('triggerPickHint').textContent = source ? 'Укажите высоту на дорожке ' + source.toUpperCase() + ' · Esc — отмена' : '';
  if (source) {
    canvas.style.cursor = '';
    clearSample();
  }
  drawTriggerGuide();
}

function triggerLevelAt(point) {
  const axis = state.lastFrame?.levelAxes?.[triggerMode.pickSource];
  if (!point.signal || !axis || point.y < axis.top || point.y > axis.bottom || axis.bottom <= axis.top) return null;
  const f = (axis.bottom - point.y) / (axis.bottom - axis.top);
  const level = Number((axis.min + f * (axis.max - axis.min)).toPrecision(12));
  return Math.max(axis.min, Math.min(axis.max, level));
}

function commitTriggerLevel(level) {
  const source = triggerMode.pickSource;
  setTriggerPick(null);
  $('triggerLevel').value = String(level);
  if (triggerMode.settings?.source === source) {
    triggerMode.settings.level = level;
    if (triggerMode.engaged) worker.postMessage({ type: 'trigger-level', id: ++triggerMode.id, level });
    drawTriggerGuide();
  } else {
    // Reopen after the chart's pointerdown, which dismisses outside menus.
    requestAnimationFrame(() => {
      $('triggerMenu').open = true;
      $('triggerLevel').focus({ preventScroll: true });
    });
  }
}

function initTrigger() {
  const menu = $('triggerMenu');
  const source = $('triggerSource');
  const syncLevel = () => {
    const digital = source.value[0] === 'd';
    $('butTriggerPick').hidden = $('triggerLevel').disabled = $('triggerLevel').hidden = $('triggerLevelLabel').hidden = digital;
    $('triggerLevelLabel').textContent = source.value === 'i' ? 'Порог, мА' : 'Порог, мВ';
    updateTriggerControls();
  };
  source.addEventListener('change', syncLevel);
  syncLevel();
  $('triggerForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if ($('butTriggerApply').disabled) return;
    setTriggerSettings({
      source: source.value,
      edge: $('triggerEdge').value,
      level: source.value[0] === 'd' ? null : $('triggerLevel').valueAsNumber,
      prePercent: $('triggerPre').valueAsNumber,
    });
    closeMenu(menu);
  });
  $('butTriggerOff').addEventListener('click', () => {
    setTriggerSettings(null);
    closeMenu(menu);
  });
  $('butTriggerPick').addEventListener('click', () => {
    closeMenu(menu);
    setTriggerPick(source.value);
  });
  $('triggerGuideLabel').addEventListener('click', () => {
    const active = triggerMode.settings?.source;
    if (!active) return;
    // The form may contain an unapplied draft for a different source.
    source.value = active;
    syncLevel();
    setTriggerPick(active);
  });
}

// ---------------------------------------------------------------- viewport
let viewportOps = [];
let viewportRaf = 0;
function queueViewport(msg) {
  // Сохраняем порядок операций внутри одного animation frame: быстрые
  // wheel/pan не должны терять часть смещения или кратности zoom.
  const navigate = msg.fit || msg.zoomAt || msg.panByPixels || msg.setRange;
  if (msg.follow === true || (triggerMode.engaged && navigate)) setTriggerSettings(null);
  else if (navigate) setTriggerPick(null);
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
    width: Math.max(1, canvas.clientWidth),
    height: Math.max(1, canvas.clientHeight),
    dpr: window.devicePixelRatio || 1,
    showDio: $('showDio').checked,
    showPoints: $('showPoints').checked,
    showRange: $('showRange').checked,
    showGrid: $('showGrid').checked,
    showUartLabels: $('showUartLabels').checked,
    overlay: $('overlay').checked,
    selectedUartAbs: state.selectedUart?.abs ?? null,
  };
}

function pushView(extra = {}) {
  worker.postMessage({ type: 'viewport', view: viewState(), ...extra });
}

function setFollow(follow) {
  state.follow = follow;
  $('follow').checked = follow;
}

function fitView() {
  setFollow(false);
  queueViewport({ fit: true });
}

function zoomView(factor, x, width) {
  if (!state.stats?.pairs) return;
  queueViewport({ zoomAt: { x, width, factor }, autoAll: false, follow: state.follow });
}

function rangeCenteredAt(abs) {
  const s = state.stats;
  if (!s?.pairs) return null;
  const { absoluteStart: start, absoluteEnd: end } = s;
  const f = state.lastFrame;
  const oldSpan = f && !f.autoAll && f.to > f.from ? f.to - f.from : Math.round(pps() * 0.5);
  const span = Math.min(end - start, Math.max(8, oldSpan));
  const from = Math.max(start, Math.min(abs - span / 2, end - span));
  return [from, from + span];
}

function requestMetrics() {
  worker.postMessage({ type: 'metrics' });
}

function initChart() {
  const resize = () => {
    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const height = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    pushView();
  };
  new ResizeObserver(resize).observe($('chartWrap'));
  window.addEventListener('resize', resize);
  resize();

  // Use the area of the frame actually displayed, including when a dock resize
  // has scaled the last bitmap and the new worker frame is still in flight.
  const pointAt = (e) => {
    const rect = canvas.getBoundingClientRect();
    const layout = state.lastFrame?.layout;
    const scaleX = (layout?.width ?? rect.width) / Math.max(1, rect.width);
    const scaleY = (layout?.height ?? rect.height) / Math.max(1, rect.height);
    const x = (e.clientX - rect.left) * scaleX - (layout?.plotLeft ?? 0);
    const y = (e.clientY - rect.top) * scaleY;
    const width = layout?.plotWidth ?? rect.width;
    const inPlotX = x >= 0 && x <= width;
    return {
      x, y, width, scaleX,
      signal: inPlotX && y >= 0 && y < (layout?.axisTop ?? rect.height),
      overview: inPlotX && y >= (layout?.overviewTop ?? Infinity) && y < (layout?.height ?? rect.height),
    };
  };
  const chartWrap = $('chartWrap');
  const chartTarget = (e) => e.target === canvas || e.target.classList.contains('measure-tag');
  const cursorAt = (e, point) => {
    if (!measurement.active || $('butMeasure').disabled) return null;
    if (e.target.dataset.cursor) return e.target.dataset.cursor;
    const f = state.lastFrame;
    if (!point.signal || point.y < f.layout.plotTop) return null;
    let best = 7; // CSS pixels, not device pixels
    let hit = null;
    for (const key of ['a', 'b']) {
      const abs = measurement[key];
      if (abs === null || isMeasureEvicted(key) || abs < f.from || abs >= f.to) continue;
      const distance = Math.abs((abs - f.from) / (f.to - f.from) * point.width - point.x) / point.scaleX;
      if (distance < best) { best = distance; hit = key; }
    }
    return hit;
  };
  chartWrap.addEventListener('wheel', (e) => {
    if (!chartTarget(e)) return;
    e.preventDefault();
    const { x, width } = pointAt(e);
    const factor = e.deltaY < 0 ? 1.3 : 1 / 1.3;
    if (factor < 1) setFollow(false);
    zoomView(factor, x, width);
  }, { passive: false });

  let drag = null;
  let lastSample = 0;
  chartWrap.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button !== 0 || !chartTarget(e)) return;
    const point = pointAt(e);
    if (triggerMode.pickSource) {
      const level = triggerLevelAt(point);
      if (level !== null) commitTriggerLevel(level);
      e.preventDefault();
      return;
    }
    const key = cursorAt(e, point);
    const f = state.lastFrame;
    const offset = key ? (measurement[key] - f.from) / (f.to - f.from) - point.x / point.width : 0;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, pan: point.signal, moved: false,
      key, offset, onTag: e.target !== canvas };
    canvas.setPointerCapture(e.pointerId);
    if (key) e.preventDefault();
  });
  chartWrap.addEventListener('pointermove', (e) => {
    if (!e.isPrimary) return;
    if (triggerMode.pickSource) {
      triggerMode.pickLevel = chartTarget(e) ? triggerLevelAt(pointAt(e)) : null;
      drawTriggerGuide();
      return;
    }
    if (!chartTarget(e) && !drag) { if (state.pointerOnPlot) clearSample(); return; }
    const point = pointAt(e);
    const { x, width, scaleX, signal } = point;
    if (drag?.id === e.pointerId) {
      const dx = e.clientX - drag.x;
      drag.moved ||= Math.abs(dx) > 3 || Math.abs(e.clientY - drag.y) > 3;
      if (drag.moved && drag.key) placeMeasureCursor(point, drag.key, drag.offset);
      else if (drag.moved && drag.pan && dx && state.stats?.pairs) {
        drag.x = e.clientX;
        setFollow(false);
        queueViewport({ panByPixels: { dx: dx * scaleX, width }, autoAll: false, follow: false });
      }
    }
    canvas.style.cursor = drag?.key || cursorAt(e, point) ? 'ew-resize' : '';
    const now = performance.now();
    if (signal && state.stats?.pairs) {
      state.pointerOnPlot = true;
      if (now - lastSample > 35) {
        lastSample = now;
        worker.postMessage({ type: 'sample', x, width });
      }
    } else if (state.pointerOnPlot) clearSample();
  });
  chartWrap.addEventListener('pointerup', (e) => {
    if (drag?.id !== e.pointerId) return;
    const { key, offset, onTag } = drag;
    const moved = drag.moved || Math.abs(e.clientX - drag.x) > 3 || Math.abs(e.clientY - drag.y) > 3;
    drag = null;
    const point = pointAt(e);
    if (key && moved) placeMeasureCursor(point, key, offset);
    if (moved) return;
    const { x, width, overview, signal } = point;
    if (overview && state.stats?.pairs) {
      const f = state.lastFrame;
      const visibleSnapshot = f?.trigger && f.windowAvg;
      const start = visibleSnapshot ? f.from : state.stats.absoluteStart;
      const end = visibleSnapshot ? f.to : state.stats.absoluteEnd;
      const setRange = rangeCenteredAt(start + (x / width) * (end - start));
      setFollow(false);
      queueViewport({ follow: false, setRange });
    } else if (signal && !onTag) {
      // A click can place B even inside A's drag hit zone.
      if (measurement.active && (!key || measurement.b === null)) placeMeasureCursor(point);
      else if (!measurement.active) requestMetrics();
    }
  });
  canvas.addEventListener('lostpointercapture', (e) => { if (drag?.id === e.pointerId) drag = null; });
  canvas.addEventListener('pointercancel', clearSample);
  canvas.addEventListener('dblclick', () => { if (!measurement.active && !triggerMode.pickSource) fitView(); });
  chartWrap.addEventListener('pointerleave', () => {
    clearSample();
    if (triggerMode.pickSource) {
      triggerMode.pickLevel = null;
      drawTriggerGuide();
    }
  });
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
  if (state.opening || state.demoRunning || state.recording || state.starting || state.stopping) return;
  state.opening = true;
  state.lastError = '';
  setTriggerSettings(null);
  resetMeasurement();
  updateCaptureControls();
  try {
    $('progress').textContent = 'чтение ' + file.name + '…';
    const buf = await file.arrayBuffer();
    const opened = waitForWorker('opened', 30000);
    worker.postMessage({ type: 'open-pprec', buffer: buf }, [buf]);
    await opened;
  } catch (e) {
    if (state.lastError !== e.message) logErr('открытие: ' + e.message);
    $('progress').textContent = '';
  } finally {
    state.opening = false;
    updateCaptureControls();
  }
}

function startDemo(seconds) {
  if (state.recording || state.starting || state.stopping || state.demoRunning || state.opening) return;
  state.demoRunning = true;
  setTriggerSettings(null);
  state.source = 'demo';
  state.stats = null;
  state.lastError = '';
  resetUartView();
  clearSample();
  resetMeasurement();
  setFollow(false);
  $('progress').textContent = 'Демо…';
  updateCaptureControls();
  worker.postMessage({ type: 'demo', seconds, rate: 10000 });
}

// ---------------------------------------------------------------- worker messages
worker.onmessage = (ev) => {
  const m = ev.data;
  resolveWorker(m);
  switch (m.type) {
    case 'boot':
      break;
    case 'ready': {
      $('storageInfo').textContent = 'буфер ' + int(m.capacity) + ' пар · ' + mib(m.storage.totalBytes)
        + ' (raw ' + mib(m.storage.rawBytes) + ' + summaries ' + (m.storage.summaryBytes / 1024).toFixed(0) + ' КиБ)';
      requestMetrics();
      break;
    }
    case 'started':
      state.recording = true;
      updateCaptureControls();
      log('Worker начал приём');
      break;
    case 'stats':
      renderStats(m.stats);
      break;
    case 'frame':
      drawFrame(m);
      break;
    case 'trigger-state':
      renderTriggerState(m);
      break;
    case 'metrics':
      renderMetrics(m);
      break;
    case 'measurement':
      if (m.id === measurement.revision) {
        measurement.result = m;
        renderMeasurement();
      }
      break;
    case 'measurement-peaks':
      if (m.id === measurement.peakId && measurement.peakRevision === measurement.revision) {
        if (m.a !== null && m.b !== null) setMeasureCursors(m.a, m.b);
        else $('measureStatus').textContent = 'Нет отсчётов в этом окне';
      }
      break;
    case 'sample':
      if (state.pointerOnPlot) displaySample(m.sample);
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
      const saved = [];
      if (m.pairs !== undefined) saved.push(int(m.pairs) + ' пар');
      if (m.packets !== undefined) saved.push(int(m.packets) + ' UART-пакетов');
      log('сохранено: ' + saved.join(', '));
      break;
    }
    case 'opened': {
      state.source = 'file';
      state.stats = null;
      resetUartView();
      clearSample();
      setFollow(false);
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
      requestMetrics();
      worker.postMessage({ type: 'poll' });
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
      state.source = 'demo';
      state.cfg.timeUs = 50;
      state.cfg.clkKhz = 1500;
      state.cfg.pairsPerSecond = 10000;
      $('speed').value = '50';
      $('clk').value = '1500';
      $('stSource').textContent = 'демо';
      $('progress').textContent = '';
      requestMetrics();
      updateCaptureControls();
      log('демо готово: ' + int(m.length) + ' пар, UART ' + int(m.uartPackets));
      break;
    case 'finished':
      state.recording = false;
      if (triggerMode.settings && !triggerMode.engaged) $('triggerInfo').textContent = 'Триггер: при следующем старте';
      updateCaptureControls();
      log('запись зафиксирована: ' + int(m.stats.pairs) + ' пар');
      break;
    case 'reset-ok':
      state.stats = null;
      resetMeasurement();
      resetUartView();
      clearSample();
      setFollow(false);
      requestMetrics();
      updateCaptureControls();
      $('storageInfo').textContent = 'буфер ' + int(m.capacity) + ' пар · ' + mib(m.storage.totalBytes);
      break;
    case 'event':
      if (m.eventType === 'device_error') logErr('Ошибка прибора: ' + JSON.stringify(m.data));
      else if (m.eventType !== 'misalign') log('событие ' + m.eventType + ': ' + JSON.stringify(m.data));
      break;
    case 'fatal':
    case 'error':
      logErr(m.message);
      rejectWorkerWaiters(new Error(m.message || 'worker error'));
      if (state.demoRunning) {
        state.demoRunning = false;
        $('progress').textContent = '';
        updateCaptureControls();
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
  $('storageEstimate').textContent = 'Оценка памяти: ' + int(est.capacity) + ' пар, ' + mib(est.totalBytes)
    + ' (7 Б на пару + сводные блоки).';
}

function initPanels() {
  const menus = [$('fileMenu'), $('viewMenu'), $('triggerMenu')];
  document.addEventListener('pointerdown', (e) => {
    for (const menu of menus) if (menu.open && !menu.contains(e.target)) menu.open = false;
  });
  for (const menu of menus) menu.addEventListener('toggle', () => {
    if (!menu.open) return;
    setTriggerPick(null);
    for (const other of menus) if (other !== menu) other.open = false;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
    const menu = menus.find((item) => item.open);
    if (menu) closeMenu(menu);
    else if (triggerMode.pickSource) setTriggerPick(null);
    else if (measurement.active) setMeasureMode(false);
  });

  const settings = $('settingsDialog');
  const stats = $('statsDialog');
  $('butSettings').addEventListener('click', () => settings.showModal());
  $('butCloseSettings').addEventListener('click', () => settings.close());
  const showStats = () => { stats.showModal(); requestMetrics(); };
  $('butStats').addEventListener('click', showStats);
  $('statusAlert').addEventListener('click', showStats);
  $('butCloseStats').addEventListener('click', () => stats.close());
  stats.addEventListener('close', () => {
    state.lastError = '';
    updateWarnings();
    if (document.activeElement === document.body) $('butStats').focus();
  });

  $('butUartToggle').addEventListener('click', () => setUartOpen($('uartPanel').hidden));
  $('butCloseUart').addEventListener('click', () => {
    setUartOpen(false);
    $('butUartToggle').focus();
  });
  new ResizeObserver(() => renderUartList(false)).observe($('uartList'));
}

function closeMenu(menu) {
  menu.open = false;
  menu.querySelector('summary').focus();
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
  $('uartBaud').value = '115200';

  $('butConnect').addEventListener('click', () => (state.port ? disconnect() : connect()));
  $('butStart').addEventListener('click', startRecording);
  $('butStop').addEventListener('click', () => stopRecording(false));
  const fileMenu = $('fileMenu');
  const demo = (seconds) => {
    if ((state.stats?.pairs || state.stats?.uartPackets) && !confirm('Заменить текущий буфер синтетическим демо?')) return;
    startDemo(seconds);
  };
  $('butQuickDemo').addEventListener('click', () => demo(5));
  $('butDemo').addEventListener('click', () => {
    closeMenu(fileMenu);
    demo(Number($('demoSeconds').value));
  });
  $('butClear').addEventListener('click', () => {
    closeMenu(fileMenu);
    if (state.recording || state.starting || state.stopping || state.opening || state.demoRunning) return;
    if ((state.stats?.pairs || state.stats?.uartPackets) && !confirm('Очистить буфер?')) return;
    readConfig();
    const calib = C.defaultCalibration(state.cfg.shuntOhm, state.cfg.shuntRangeMv);
    state.source = 'live';
    state.lastError = '';
    $('stSource').textContent = 'живая запись';
    setTriggerSettings(null);
    resetMeasurement();
    worker.postMessage({ type: 'reset', capacity: capacityForConfig(), cfg: state.cfg, calib });
  });
  for (const [id, message] of Object.entries({
    butSave: { type: 'save-combined' },
    butSavePprec: { type: 'save-pprec' },
    butUartJson: { type: 'export-uart', kind: 'json' },
    butUartCsv: { type: 'export-uart', kind: 'csv' },
  })) {
    $(id).addEventListener('click', () => {
      closeMenu(fileMenu);
      worker.postMessage(message);
    });
  }
  $('butOpen').addEventListener('click', () => {
    closeMenu(fileMenu);
    $('fileOpen').click();
  });
  $('fileOpen').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) openFile(file);
    e.target.value = '';
  });

  $('butFit').addEventListener('click', fitView);
  for (const [id, factor] of [['butZoomIn', 2], ['butZoomOut', 0.5]]) {
    $(id).addEventListener('click', () => {
      const width = state.lastFrame?.layout?.plotWidth ?? canvas.clientWidth;
      zoomView(factor, width / 2, width);
    });
  }
  $('follow').addEventListener('change', () => {
    state.follow = $('follow').checked;
    if (state.follow && state.lastFrame) {
      const { from, to } = state.lastFrame;
      queueViewport({ follow: true, autoAll: false, setRange: to > from ? [from, to] : [0, pps() * 0.1] });
    } else queueViewport({ follow: state.follow });
  });
  for (const id of ['showDio', 'showPoints', 'showRange', 'showGrid', 'showUartLabels', 'overlay']) {
    $(id).addEventListener('change', () => pushView());
  }
  initMeasurement();
  initTrigger();
  for (const id of ['speed', 'retention', 'clk', 'pktcnt', 'shunt', 'adcRange']) {
    $(id).addEventListener('change', updateStorageEstimate);
  }

  $('butCloseChartUart').addEventListener('click', () => {
    state.chartUartOpen = false;
    updateChartUartDetail();
  });
  $('uartList').addEventListener('scroll', () => renderUartList(false));
  $('uartList').addEventListener('click', (e) => {
    const row = e.target.closest('.uart-row');
    if (row) selectUart(Number(row.dataset.index));
  });
  $('uartAuto').addEventListener('change', () => renderUartList($('uartAuto').checked && !state.uartQueryActive));
  $('uartMode').addEventListener('change', () => renderUartList(false));
  $('butUartSearch').addEventListener('click', () => runUartQuery(0));
  $('butUartMore').addEventListener('click', () => runUartQuery(state.uartNext));
  $('uartSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') runUartQuery(0); });
  $('butUartReset').addEventListener('click', () => {
    $('uartSearch').value = '';
    runUartQuery(0);
  });

  initPanels();
  initChart();
  resetUartView();
  updateStorageEstimate();
  updateUartCapabilityUi();
  updateCaptureControls();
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
    cfg: { ...state.cfg, uartBaud: null },
    calib: C.defaultCalibration(),
    capacity: Math.ceil(1e6 / (2 * 84) * 300),
  });
  if (initialReady) initialReady.then(() => startDemo(autoDemo)).catch((e) => logErr(e.message));
  log('Готово. «Файл → Демо» работает без прибора. Страница не использует сеть.');
}

init();
