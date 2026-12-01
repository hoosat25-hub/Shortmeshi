/* Inlines the freshly built Rust engine into the hand-maintained bundle and
 * exposes the instance so `static/studio-engine.js` can drive it.
 *
 * The bundle keeps its wasm as a base64 string (no extra network request and no
 * async race with the first frame). Run after `npm run build:wasm`:
 *
 *   node scripts/patch-bundle.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const wasmPath = path.join(root, 'static/engine.wasm');
const bundlePath = path.join(root, 'static/studio-pro-bundle.js');

if (!fs.existsSync(wasmPath)) {
  console.error('missing static/engine.wasm — run `npm run build:wasm` first');
  process.exit(1);
}

const base64 = fs.readFileSync(wasmPath).toString('base64');
let bundle = fs.readFileSync(bundlePath, 'utf8');

const marker = 'X.fromBytes(function(e){const t=atob(e)';
const markerAt = bundle.indexOf(marker);
if (markerAt < 0) {
  console.error('cannot find the engine bootstrap in studio-pro-bundle.js');
  process.exit(1);
}
const literal = /\(\s*"([A-Za-z0-9+/=]{1000,})"\s*\)/.exec(bundle.slice(markerAt, markerAt + 400_000));
if (!literal) {
  console.error('cannot find the embedded engine bytes');
  process.exit(1);
}

const previous = Buffer.from(literal[1], 'base64');
bundle = bundle.slice(0, markerAt + literal.index) + `("${base64}")` + bundle.slice(markerAt + literal.index + literal[0].length);

// ABI gate + version reported to the app.
bundle = bundle.replace('1!==A.abi', '2!==A.abi');
bundle = bundle.replace('t.ENGINE_ABI_VERSION=1', 't.ENGINE_ABI_VERSION=2');

// Hand the instance to the sculpt bridge (static/studio-engine.js).
if (!bundle.includes('window.__toonEngine=')) {
  bundle = bundle.replace('"));A&&ne(A)', '"));window.__toonEngine=A||null,A&&ne(A)');
  if (!bundle.includes('window.__toonEngine=')) {
    console.error('cannot expose the engine instance');
    process.exit(1);
  }
}

fs.writeFileSync(bundlePath, bundle);
console.log(
  `[bundle] engine ${previous.length} -> ${Buffer.byteLength(base64, 'base64')} bytes, ` +
    `bundle ${Buffer.byteLength(bundle)} bytes`
);
