'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const coreSource = fs.readFileSync(path.join(root, 'src/core.js'), 'utf8');
const workerSource = fs.readFileSync(path.join(root, 'src/worker.js'), 'utf8');

class MockContext2D {
  constructor() { this.commands = []; }
  setTransform() {}
  setLineDash() {}
  beginPath() { this.commands.push(['beginPath']); }
  moveTo(...args) { this.commands.push(['moveTo', ...args]); }
  lineTo(...args) { this.commands.push(['lineTo', ...args]); }
  stroke() { this.commands.push(['stroke']); }
  fillRect(...args) { this.commands.push(['fillRect', ...args]); }
  strokeRect(...args) { this.commands.push(['strokeRect', ...args]); }
  fillText(...args) { this.commands.push(['fillText', ...args]); }
  measureText(text) { return { width: String(text).length * 6 }; }
}

class MockOffscreenCanvas {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.context = new MockContext2D();
  }
  getContext() { return this.context; }
  transferToImageBitmap() { return {}; }
}

function loadWorker() {
  const messages = [];
  const sandbox = {
    self: { postMessage: (message) => messages.push(message) },
    OffscreenCanvas: MockOffscreenCanvas,
    TextDecoder, TextEncoder,
    setTimeout: () => 0,
  };
  const context = vm.createContext(sandbox);
  sandbox.importScripts = () => vm.runInContext(coreSource, context, { filename: 'core.js' });
  vm.runInContext(workerSource, context, { filename: 'worker.js' });
  vm.runInContext(`
    globalThis.__chartHarness = {
      layout(width, height, showDio, overlay = false) {
        view = { ...view, width, height, showDio, overlay };
        return chartLayout();
      },
      xGeometry() {
        resetStore(64);
        // Fixed voltage, increasing signed current.
        for (let n = 0; n < 4; n++) store.append(1200, n - 2, n & 1);
        view = { ...view, width: 320, height: 200, showDio: true };
        ensureCanvas();
        const layout = chartLayout();
        const cols = store.buildColumns(store.startAbs, store.endAbs, Math.floor(layout.plotWidth));
        drawSeries(cols, layout.iArea, computeScales(cols).i, 'i', '#76e39c', layout);
        const traceX = ctx.commands.find((command) => command[0] === 'moveTo')[1];
        ctx.commands.length = 0;
        drawOverview({ from: store.startAbs, to: store.endAbs }, layout);
        const overview = ctx.commands.find((command) => command[0] === 'strokeRect');
        const levels = ctx.commands.filter(([op, x]) => op === 'moveTo' && x > layout.plotLeft)
          .map((command) => command[2]);
        return { layout, traceX, overview, levels };
      },
      uartLabels(enabled, crowded = false) {
        resetStore(128);
        for (let n = 0; n < 128; n++) store.append(1200, n, 0);
        const encoder = new TextEncoder();
        const add = (abs, text) => uart.append(abs, abs / pps(), encoder.encode(text));
        add(6, '=\\r\\nLoRa\\r\\n869.525 M');
        const unicode = encoder.encode('Журнал');
        uart.append(52, 52 / pps(), unicode.subarray(0, 1));
        uart.append(53, 53 / pps(), unicode.subarray(1));
        if (crowded) for (let n = 55; n < 78; n++) add(n, 'Extra long message ' + n);
        add(86, 'A'.repeat(100));
        add(111, 'LOAD READY');
        view = { ...view, width: 640, height: 360, showUartLabels: enabled,
          selectedUartAbs: crowded ? 55 : null };
        ensureCanvas();
        ctx.commands.length = 0;
        const range = { from: 0, to: 128 };
        const layout = chartLayout(range);
        drawUartLabels(range, layout);
        drawUartMarkers(range, layout);
        return { layout, commands: ctx.commands };
      },
      selectedZero() {
        resetStore(64);
        store.append(1200, -20, 1);
        view = { ...view, width: 320, height: 200, showDio: true, selectedUartAbs: 0 };
        ensureCanvas();
        ctx.commands.length = 0;
        const layout = chartLayout();
        drawSelectedUart({ from: 0, to: 1 }, layout);
        return { layout, commands: ctx.commands };
      },
    };
  `, context);
  return { context, messages };
}

function assertPositiveLayout(layout, width, height, showDio) {
  assert.equal(layout.width, width);
  assert.equal(layout.height, height);
  assert.ok(layout.plotLeft >= 0);
  assert.ok(layout.plotWidth > 0);
  assert.ok(layout.plotLeft + layout.plotWidth <= width);
  assert.ok(layout.axisTop > layout.plotTop);
  assert.ok(layout.overviewTop > layout.axisTop);
  assert.ok(layout.overviewArea.bottom > layout.overviewArea.top);
  assert.ok(layout.iArea.bottom > layout.iArea.top);
  assert.ok(layout.uArea.bottom > layout.uArea.top);
  if (showDio) {
    assert.ok(layout.dioArea);
    assert.ok(layout.dioArea.bottom > layout.dioArea.top);
    assert.ok(layout.uArea.bottom < layout.dioArea.top);
    assert.equal(layout.dioArea.bottom, layout.axisTop);
  } else {
    assert.equal(layout.dioArea, null);
    assert.equal(layout.uArea.bottom, layout.axisTop);
  }
}

test('chart layout shares X and keeps positive regions at compact and typical sizes', () => {
  const { context } = loadWorker();
  for (const [width, height] of [[320, 200], [360, 240], [1280, 720]]) {
    for (const showDio of [true, false]) {
      const layout = context.__chartHarness.layout(width, height, showDio);
      assertPositiveLayout(layout, width, height, showDio);
      assert.equal(layout.plotRight, layout.plotLeft + layout.plotWidth);
    }
  }
});

test('trace and overview use the same plot X extent', () => {
  const { context } = loadWorker();
  const { layout, traceX, overview } = context.__chartHarness.xGeometry();
  assert.ok(traceX >= layout.plotLeft && traceX < layout.plotRight);
  assert.equal(overview[1], layout.plotLeft + 0.5);
  assert.ok(Math.abs(overview[3] - (layout.plotWidth - 1)) < 0.01);
});

test('the overview follows current even when voltage is flat', () => {
  const { context } = loadWorker();
  const { levels } = context.__chartHarness.xGeometry();
  assert.ok(levels.length >= 2);
  assert.ok(levels[0] > levels.at(-1), 'increasing current must move the trace up');
});

test('hiding DIO gives the analog traces its height without moving the overview', () => {
  const { context } = loadWorker();
  const withDio = context.__chartHarness.layout(320, 200, true);
  const withoutDio = context.__chartHarness.layout(320, 200, false);
  assert.equal(withoutDio.overviewTop, withDio.overviewTop);
  assert.ok(withoutDio.iArea.bottom - withoutDio.iArea.top > withDio.iArea.bottom - withDio.iArea.top);
  assert.ok(withoutDio.uArea.bottom - withoutDio.uArea.top > withDio.uArea.bottom - withDio.uArea.top);
  assert.equal(withoutDio.uArea.bottom, withoutDio.axisTop);
});

test('UART labels keep text after CRLF, decode split UTF-8 and can be hidden', () => {
  const { context } = loadWorker();
  const shown = context.__chartHarness.uartLabels(true);
  const labels = shown.commands.filter(([op, , , y]) => op === 'fillText' && y < shown.layout.plotTop)
    .map(([, text]) => text);
  assert.ok(labels.includes('= · LoRa · 869.525 M'));
  assert.ok(labels.includes('Журнал'));
  assert.ok(labels.includes('LOAD READY'));
  assert.ok(labels.some((text) => /^A+…$/.test(text)));
  const hidden = context.__chartHarness.uartLabels(false);
  assert.equal(hidden.layout.uartLabelRows, 0);
  assert.ok(!hidden.commands.some(([op, text]) => op === 'fillText' && text.includes('LoRa')));
  assert.ok(hidden.commands.some(([op, , y]) => op === 'moveTo' && y === hidden.layout.axisTop + 1));
});

test('crowded UART labels do not overlap and the selected packet has priority', () => {
  const { context } = loadWorker();
  const { layout, commands } = context.__chartHarness.uartLabels(true, true);
  assert.ok(commands.some(([op, text]) => op === 'fillText' && text.startsWith('UART · ')));
  const boxes = commands.filter(([op]) => op === 'fillRect');
  assert.ok(boxes.length >= 2 && boxes.length < 20);
  for (const [, left, y, width] of boxes) {
    assert.ok(left >= layout.plotLeft && left + width <= layout.plotRight);
    assert.ok(!boxes.some((box) => box[2] === y && box[1] > left && box[1] < left + width));
  }
});

test('selected UART absolute pair zero draws a vertical marker and label', () => {
  const { context } = loadWorker();
  const { layout, commands } = context.__chartHarness.selectedZero();
  const markerX = commands.find((command) => command[0] === 'moveTo' && command[1] === layout.plotLeft);
  assert.ok(markerX, 'selected abs=0 marker starts at plotLeft');
  assert.ok(commands.some((command) => command[0] === 'lineTo'
    && command[1] === layout.plotLeft && command[2] === layout.axisTop));
  assert.ok(commands.some((command) => command[0] === 'fillText'
    && String(command[1]).startsWith('UART · ')));
});
