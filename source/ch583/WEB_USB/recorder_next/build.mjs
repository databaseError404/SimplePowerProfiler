import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, p), 'utf8');

const template = read('index.template.htm');
const core = read('src/core.js');
const app = read('src/app.js');
let workerBody = read('src/worker.js');
workerBody = workerBody.replace("importScripts('./core.js');", '');
const workerSource = core + '\n' + workerBody;
if (/<\/script/i.test(workerSource)) {
  throw new Error('worker source must not contain a literal </script> sequence');
}

let html = template
  .replace('__WORKER_SOURCE__', () => workerSource)
  .replace('__CORE_JS__', () => core)
  .replace('__APP_JS__', () => app);
if (html.includes('__WORKER_SOURCE__') || html.includes('__CORE_JS__') || html.includes('__APP_JS__')) {
  throw new Error('unexpanded placeholder');
}
writeFileSync(join(here, 'index.htm'), html);
console.log('built index.htm: ' + html.length + ' bytes, worker: ' + workerSource.length + ' bytes');
