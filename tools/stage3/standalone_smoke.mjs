// Browser smoke test of the distributed HTML, without dependencies or device access.
// node tools/stage3/standalone_smoke.mjs [path-to-chrome-or-edge.exe]
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import http from 'node:http';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../../', import.meta.url));
const html = await readFile(path.join(root, 'source/ch583/WEB_USB/recorder/recorder.htm'));
const chrome = process.argv[2] || process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const temp = await mkdtemp(path.join(tmpdir(), 'PowerProfiler тест '));
const standalone = path.join(temp, 'только страница.htm');
await writeFile(standalone, html);
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const child = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--user-data-dir=${path.join(temp, 'profile')}`, '--remote-debugging-port=0', 'about:blank'], { stdio: 'ignore' });
let spawnError;
child.on('error', error => { spawnError = error; });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let socket;
let sequence = 0;
const pending = new Map();
const errors = [];
const requests = [];
function send(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
async function waitFor(expression) {
  for (let i = 0; i < 100; i++) {
    const value = await evaluate(expression);
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`Browser condition timed out: ${expression}; errors: ${JSON.stringify(errors)}`);
}
try {
  let port;
  for (let i = 0; i < 150; i++) {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null) throw new Error(`Browser exited: ${child.exitCode}`);
    try { port = Number((await readFile(path.join(temp, 'profile/DevToolsActivePort'), 'utf8')).split('\n')[0]); break; }
    catch { await sleep(100); }
  }
  if (!port) throw new Error('Browser CDP did not start');
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(JSON.stringify(message.error)));
      else request.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails);
    else if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') errors.push(message.params.entry);
    else if (message.method === 'Network.requestWillBeSent') requests.push(message.params.request.url);
  });
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Network.enable');
  await send('Page.enable');
  for (const url of [pathToFileURL(standalone).href, `http://127.0.0.1:${server.address().port}/recorder.htm`]) {
    errors.length = 0;
    requests.length = 0;
    await send('Page.navigate', { url });
    await waitFor(`document.getElementById('log')?.textContent.includes('воркер готов')`);
    assert.equal(await evaluate('window.isSecureContext'), true);
    assert.equal(await evaluate("'serial' in navigator"), true);
    assert.equal(await evaluate("document.getElementById('speed').options.length"), 8);
    // Browser-only Web Serial fake: exercise the real app parser/worker without a device.
    await evaluate(`window.__portCalls = 0; window.__pickerCalls = 0; window.__savedBlobs = []; window.__writes = []; window.__stops = 0; window.__starts = 0; window.__denyStop = false; window.__confirms = 0;
      window.showSaveFilePicker = () => { window.__pickerCalls++; throw new Error('picker must not be used'); };
      const originalCreate = URL.createObjectURL.bind(URL); URL.createObjectURL = blob => { window.__savedBlobs.push(blob); return originalCreate(blob); };
      HTMLAnchorElement.prototype.click = function() {};
      const frame = (cmd, payload=[]) => new Uint8Array([payload.length, cmd, ...payload]);
      window.__sampleFrame = (base, count=10) => { const p=[]; for(let k=0;k<count;k++){ const u=base+k, i=(-base-k)&0xffffff; p.push(u&255,(u>>>8)&255,(u>>>16)&255,i&255,(i>>>8)&255,(i>>>16)&255,k&255); } return frame(0x3a,p); };
      window.__reply = (cmd,payload=[]) => window.__serialController.enqueue(frame(cmd,payload));
      const readable = new ReadableStream({ start(c) { window.__serialController=c; } });
      const writable = new WritableStream({ write(data) { const a=Array.from(data), cmd=a[1]; window.__writes.push(a);
        if(cmd===0x00) window.__reply(0x00,[0x24,0x58,1,0]);
        else if(cmd===0x14) window.__reply(0x14,[2,0,34,7]);
        else if(cmd===0x10) window.__reply(0x10,[0x80,0xfe,0,0]);
        else if(cmd===0x18) window.__reply(0x18,[2]);
        else if(cmd===0x01) { if(a.length===3 && a[2]===0) { window.__stops++; if(window.__denyStop) window.__reply(0x81,[1]); else { window.__reply(0x3a,Array.from(window.__sampleFrame(3000)).slice(2)); window.__reply(0x01,[0,0,0,0,0,0]); } }
          else { window.__starts++; window.__reply(0x01,[a[2]||20,a[3]||0,a[4]||84,a[5]||0,a[6]||0x14,a[7]||5]); } }
      }});
      const fakePort = { readable, writable, async open(){}, async close(){}, getInfo(){return {usbVendorId:1,usbProductId:2};} };
      Object.defineProperty(navigator.serial, 'requestPort', { configurable:true, value:async()=>{window.__portCalls++; return fakePort;} });
      window.confirm = () => { window.__confirms++; return false; };
      document.getElementById('butConnect').click()`);
    await waitFor("document.getElementById('devInfo').textContent.includes('DevID')");
    assert.equal(await evaluate('window.__portCalls'), 1, 'connect button requests mocked port');
    await evaluate("document.getElementById('speed').value='4120'; document.getElementById('retention').value='10'; document.getElementById('butStart').click()");
    await waitFor("document.getElementById('log').textContent.includes('измерение в RAM')");
    assert.equal(await evaluate('window.__pickerCalls'), 0, 'Start does not invoke a save-file picker');
    assert.equal(await evaluate("document.getElementById('speed').disabled && document.getElementById('retention').disabled"), true, 'capture locks speed and retention settings');
    await evaluate('for(let n=0;n<260;n++) window.__serialController.enqueue(window.__sampleFrame(1000+n*10))');
    await waitFor("document.getElementById('stPairs').textContent.replace(/[\\s\\u00a0\\u202f,]/g, '') === '1214'");
    assert.equal(await evaluate("document.getElementById('stReceived').textContent.replace(/[\\s\\u00a0\\u202f,]/g, '')"), '2600/1386', 'ring reports received and intentionally evicted counts separately');
    await waitFor("document.getElementById('stFrame').textContent !== '—'");
    await waitFor('window.__savedBlobs.length === 0 && !document.getElementById(\'butSave\').disabled');
    await evaluate("document.getElementById('butSave').click()");
    await waitFor('window.__savedBlobs.length === 1');
    const liveSnapshot = await evaluate(`(async()=>{const b=window.__savedBlobs[0], x=new Uint8Array(await b.arrayBuffer()), h=new DataView(x.buffer).getUint16(6,true), j=JSON.parse(new TextDecoder().decode(x.subarray(8,8+h)).replace(/\\0.*$/s,'')); return {pairs:j.counts.pairs, offset:j.retention.absolute_start_index, firstU:new DataView(x.buffer).getUint32(8+h+4,true)&0xffffff};})()`);
    assert.equal(liveSnapshot.pairs, 1214, 'live RAM snapshot header contains exact retained pair count');
    assert.equal(liveSnapshot.offset, 1386, 'snapshot metadata preserves absolute sample/time offset');
    assert.equal(liveSnapshot.firstU, 2386, 'live snapshot begins at the oldest retained sample in chronological order');
    await evaluate("document.getElementById('butStop').click()");
    await waitFor("document.getElementById('log').textContent.includes('измерение остановлено и зафиксировано: 1214 пар')");
    const liveAfterTail = await evaluate(`(async()=>{const x=new Uint8Array(await window.__savedBlobs[0].arrayBuffer()),h=new DataView(x.buffer).getUint16(6,true),j=JSON.parse(new TextDecoder().decode(x.subarray(8,8+h)).replace(/\\0.*$/s,''));return {pairs:j.counts.pairs,offset:j.retention.absolute_start_index};})()`);
    assert.deepEqual(liveAfterTail, {pairs:1214,offset:1386}, 'live Blob stays a consistent point-in-time snapshot after subsequent wrap writes');
    assert.equal(await evaluate('window.__stops'), 1, 'stop button sends device CFG stop command');
    assert.equal(await evaluate("!document.getElementById('speed').disabled && !document.getElementById('retention').disabled"), true, 'stop unlocks capture settings');
    await evaluate('window.__serialController.enqueue(window.__sampleFrame(9000))');
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(await evaluate("document.getElementById('stPairs').textContent.replace(/[\\s\\u00a0\\u202f,]/g, '')"), '1214', 'late serial data cannot mutate frozen capture');
    const stoppedWindow = await evaluate("document.getElementById('stWindow').textContent");
    assert.ok(parseFloat(stoppedWindow) > 10, 'time axis remains absolute after ring wrap');
    await evaluate("document.getElementById('butZoomIn').click()");
    await waitFor(`document.getElementById('stWindow').textContent !== ${JSON.stringify(stoppedWindow)}`);
    const frozenBeforeCancel = await evaluate("document.getElementById('stPairs').textContent");
    await evaluate("document.getElementById('butStart').click()");
    assert.equal(await evaluate('window.__confirms'), 1, 'new start asks before replacing capture');
    assert.equal(await evaluate("document.getElementById('stPairs').textContent"), frozenBeforeCancel, 'cancelled start preserves old capture');
    await evaluate("document.getElementById('butSave').click()");
    await waitFor('window.__savedBlobs.length === 2');
    const frozenSnapshot = await evaluate(`(async()=>{const b=window.__savedBlobs[1], x=new Uint8Array(await b.arrayBuffer()), h=new DataView(x.buffer).getUint16(6,true), j=JSON.parse(new TextDecoder().decode(x.subarray(8,8+h)).replace(/\\0.*$/s,'')); let off=8+h,n=0; while(off<x.length){const c=new DataView(x.buffer).getUint32(off,true);n+=c;off+=4+c*8;}return {header:j.counts.pairs,data:n};})()`);
    assert.deepEqual(frozenSnapshot, {header:1214,data:1214}, 'stopped snapshot header and data match frozen capture');
    await evaluate(`window.confirm=()=>true; const dt=new DataTransfer(); dt.items.add(new File([window.__savedBlobs[1]], 'ring-snapshot.pprec')); const input=document.getElementById('fileOpen'); input.files=dt.files; input.dispatchEvent(new Event('change'));`);
    await waitFor("document.getElementById('stSource').textContent === 'открытый файл'");
    assert.ok(parseFloat(await evaluate("document.getElementById('stWindow').textContent")) > 10, 'reopened ring file restores absolute time offset');
    await evaluate("document.getElementById('butSave').click()");
    await waitFor('window.__savedBlobs.length === 3');
    const reopenedSavePairs = await evaluate(`(async()=>{const x=new Uint8Array(await window.__savedBlobs[2].arrayBuffer()),h=new DataView(x.buffer).getUint16(6,true),j=JSON.parse(new TextDecoder().decode(x.subarray(8,8+h)).replace(/\\0.*$/s,''));return j.counts.pairs;})()`);
    assert.equal(reopenedSavePairs, 1214, 'saving an opened ring .pprec preserves all retained chunks');
    // Demo uses a different source from the live Recorder; ensure it exports its own displayed pairs.
    await evaluate('window.__confirms = 0; window.confirm = () => true; document.getElementById(\'butDemo\').click()');
    await waitFor("document.getElementById('stPairs').textContent.replace(/[\\s\\u00a0\\u202f,]/g, '') === '50000'");
    await evaluate("document.getElementById('butSave').click()");
    await waitFor('window.__savedBlobs.length === 4');
    const demoPairs = await evaluate(`(async()=>{const x=new Uint8Array(await window.__savedBlobs[3].arrayBuffer()),h=new DataView(x.buffer).getUint16(6,true),j=JSON.parse(new TextDecoder().decode(x.subarray(8,8+h)).replace(/\\0.*$/s,''));return j.counts.pairs;})()`);
    assert.equal(demoPairs, 50000, 'demo save exports the displayed demo source, not the empty live Recorder');
    await evaluate("document.getElementById('butStart').click()");
    await waitFor('window.__starts === 2');
    await evaluate('window.__serialController.enqueue(window.__sampleFrame(7000))');
    await waitFor("document.getElementById('stPairs').textContent.replace(/[\\s\\u00a0\\u202f,]/g, '') === '10'");
    await evaluate('window.__denyStop = true; document.getElementById(\'butStop\').click()');
    await waitFor("document.getElementById('log').textContent.includes('НЕ подтвердил остановку')");
    assert.equal(await evaluate("document.getElementById('butStart').disabled"), true, 'unconfirmed hardware stop disables next start');
    assert.equal(await evaluate('window.__pickerCalls'), 0, 'no picker is used during capture/save');
    assert.deepEqual(errors, [], 'No JavaScript, CSP or resource errors');
    assert.deepEqual(requests.filter(request => request !== url && !request.startsWith('blob:') && !request.endsWith('/favicon.ico')), [], 'No external runtime dependencies');
    console.log(`PASS ${url.startsWith('file:') ? 'file:// (HTML alone, spaces/Cyrillic path)' : 'HTTP localhost'}: mock serial ring wrap/absolute offset, handshake/start/stop + unconfirmed-stop lock, live render/tail/freeze, zoom/cancel, live/stopped/demo snapshots; no hardware`);
  }
  await send('Browser.close');
} finally {
  socket?.close();
  for (const request of pending.values()) clearTimeout(request.timer);
  if (child.exitCode === null) child.kill();
  await new Promise(resolve => server.close(resolve));
  for (let attempt = 0; attempt < 10; attempt++) {
    try { await rm(temp, { recursive: true, force: true }); break; }
    catch { await sleep(300); }
  }
}
