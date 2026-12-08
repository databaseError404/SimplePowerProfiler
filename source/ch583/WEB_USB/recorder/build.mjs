#!/usr/bin/env node
// Dependency-free bundler for this directory's intentionally small ESM subset.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';

const dir = path.dirname(fileURLToPath(import.meta.url));
const templatePath = path.join(dir, 'recorder.template.htm');
const outputPath = path.join(dir, 'recorder.htm');
const readText = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');

export function compileModule(file, original) {
  let source = original.replace(/\r\n?/g, '\n');
  if (file === 'app.js') {
    const workerPattern = /new Worker\('\.\/worker\.js',\s*\{\s*type:\s*'module'\s*\}\)/g;
    const matches = [...source.matchAll(workerPattern)];
    if (matches.length !== 1) throw new Error(`app.js: expected exactly one module Worker constructor; found ${matches.length}`);
    source = source.replace(workerPattern, 'new Worker(workerUrl)');
  }
  const imports = [];
  source = source.replace(/^import\s+\{([\s\S]*?)\}\s+from\s+['"](\.\/[^'"]+)['"];?\s*$/gm,
    (_all, names, specifier) => {
      if (!specifier.endsWith('.js')) throw new Error(`${file}: import must name a .js module: ${specifier}`);
      const dependency = path.posix.normalize(specifier.slice(2));
      if (dependency.startsWith('../') || dependency.startsWith('/')) throw new Error(`${file}: import escapes bundle: ${specifier}`);
      imports.push(`const {${names}} = require(${JSON.stringify(dependency)});`);
      return '';
    });
  const exports = [];
  source = source.replace(/^export\s+(?=(?:const|let|var|function|class|async\s+function)\b)/gm, '');
  source = source.replace(/^export\s+\{([^}]+)\};?\s*$/gm, (_all, list) => {
    for (const item of list.split(',')) {
      const [local, alias] = item.trim().split(/\s+as\s+/);
      if (!local || !/^[A-Za-z_$][\w$]*$/.test(local) || (alias && !/^[A-Za-z_$][\w$]*$/.test(alias))) {
        throw new Error(`${file}: unsupported export list`);
      }
      exports.push(`${JSON.stringify(alias || local)}:${local}`);
    }
    return '';
  });
  for (const match of original.matchAll(/^export\s+(?:const|let|var|function|class|async\s+function)\s+([A-Za-z_$][\w$]*)/gm)) {
    exports.push(`${JSON.stringify(match[1])}:${match[1]}`);
  }
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm, '$1');
  if (/(^|\n)\s*(?:import\s|export\s)|\bimport\s*\(/.test(withoutComments)) {
    throw new Error(`${file}: unsupported remaining import/export or dynamic import syntax`);
  }
  return { imports: imports.join('\n'), body: source, exports };
}

function bundle(entry) {
  const graph = new Map();
  const visit = (file) => {
    if (graph.has(file)) return;
    const full = path.join(dir, file);
    if (!fs.existsSync(full)) throw new Error(`Missing module: ${file}`);
    // Reserve first for circular module references.
    graph.set(file, null);
    const compiled = compileModule(file, readText(full));
    graph.set(file, compiled);
    const original = readText(full);
    const importPattern = /^import\s+\{[\s\S]*?\}\s+from\s+['"](\.\/[^'"]+)['"];?\s*$/gm;
    for (const match of original.matchAll(importPattern)) visit(path.posix.normalize(match[1].slice(2)));
  };
  visit(entry);
  const wrappers = [...graph].map(([file, module]) => `${JSON.stringify(file)}: function(exports, require) {\n${module.imports}\n${module.body}\nObject.assign(exports, {${module.exports.join(',')}});\n}`);
  return `(() => {\nconst factories = {${wrappers.join(',\n')}};\nconst cache = {};\nfunction require(id) { if (!id.endsWith('.js')) id += '.js'; if (!cache[id]) { const factory = factories[id]; if (!factory) throw new Error('Unknown module: ' + id); const exports = {}; cache[id] = exports; factory(exports, require); } return cache[id]; }\nreturn require(${JSON.stringify(entry)});\n})()`;
}

export function buildHtml(template = readText(templatePath)) {
  template = template.replace(/\r\n?/g, '\n');
  for (const marker of ['<!-- GENERATED-CSP -->', '<!-- GENERATED-APP -->']) {
    const count = template.split(marker).length - 1;
    if (count !== 1) throw new Error(`Template must contain exactly one ${marker}; found ${count}`);
  }
  const worker = bundle('worker.js');
  const ui = bundle('app.js');
  // Keep HTML's raw-text parser from treating source text inside the JSON string as a close tag.
  const workerLiteral = JSON.stringify(worker).replace(/<\/script/gi, '<\\/script');
  const script = `const workerSource = ${workerLiteral};\nconst workerUrl = URL.createObjectURL(new Blob([workerSource], {type:'text/javascript'}));\n${ui};`;
  if (/<\/script/i.test(script)) throw new Error('Inline bundle contains an unsafe </script sequence');
  const hash = crypto.createHash('sha256').update(script, 'utf8').digest('base64');
  return template.replace('<!-- GENERATED-CSP -->', `script-src 'sha256-${hash}'; worker-src blob:;`)
    .replace('<!-- GENERATED-APP -->', `<script>${script}</script>`);
}

export function run({ check = false } = {}) {
  const built = buildHtml();
  if (check) {
    if (!fs.existsSync(outputPath) || readText(outputPath) !== built) throw new Error('recorder.htm is stale; run npm run build');
  } else fs.writeFileSync(outputPath, built, 'utf8');
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { run({ check: process.argv.includes('--check') }); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
