import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildHtml } from '../build.mjs';

const dir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const html = buildHtml();

test('standalone build has current CSP hash and no external scripts', () => {
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'inline compiled script exists');
  assert.equal((html.match(/<script\b/gi) || []).length, 1);
  assert.equal((html.match(/<script\b[^>]*\bsrc\s*=/gi) || []).length, 0);
  const hash = crypto.createHash('sha256').update(match[1], 'utf8').digest('base64');
  assert.ok(html.includes(`script-src 'sha256-${hash}'`));
  assert.equal((html.match(/GENERATED-(?:CSP|APP)/g) || []).length, 0);
});

test('compiled UI and classic Blob Worker are syntactically valid', () => {
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new vm.Script(script));
  assert.match(script, /new Blob\(\[workerSource\]/);
  assert.doesNotMatch(script, /new Worker\([^\n]*type:\s*['"]module/);
  const literal = script.match(/const workerSource = ("(?:\\.|[^"\\])*");/);
  assert.ok(literal);
  const workerSource = JSON.parse(literal[1]);
  assert.doesNotThrow(() => new vm.Script(workerSource));
});

test('bundle freshness and unsupported syntax fail fast', async () => {
  const { run, buildHtml: buildWithTemplate } = await import('../build.mjs');
  assert.doesNotThrow(() => run({ check: true }));
  const template = fs.readFileSync(path.join(dir, 'recorder.template.htm'), 'utf8');
  assert.equal(buildWithTemplate(template.replace(/\n/g, '\r\n')), html);
  assert.throws(() => buildWithTemplate(template.replace('<!-- GENERATED-APP -->', '')), /exactly one/);
  const { compileModule } = await import('../build.mjs');
  assert.throws(() => compileModule('bad.js', 'const x = import("./x.js");'), /unsupported remaining/);
  assert.throws(() => compileModule('bad.js', 'import x from "./x.js";'), /unsupported remaining/);
});
