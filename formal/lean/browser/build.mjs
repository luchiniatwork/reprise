// Standalone classic script: file: cannot rely on fetch(), imports or a Wasm MIME type.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cross } from './cross.mjs';
import { notices, read, root, sha } from './prepare.mjs';
import { createWasmClient } from '../../../src/lean/wasm.ts';
import medals from '../../../examples/medals.machine.json';

export async function bundle(bytes) {
  const { outputs } = await Bun.build({
    entrypoints: [join(root, 'examples/inspector-wasm.ts')], target: 'browser', format: 'iife',
    define: { REPRISE_WASM: JSON.stringify(bytes.toString('base64')), REPRISE_DIGEST: JSON.stringify(sha(bytes)) },
  });
  assert.equal(outputs.length, 1);
  const script = await outputs[0].text();
  assert.doesNotMatch(script, /src\/(?:core|compiler\.ts|runtime\.ts|verification\.ts|remote\/)|\b(?:fetch|XMLHttpRequest|WebSocket|Bun)\b|node:/);
  const html = read(join(root, 'examples/inspector.html'))
    .replace('src="inspector.js"', 'src="inspector-lean.js"')
    .replaceAll('Reprise · local inspector', 'Reprise · local inspector · Lean')
    .replace(/Run bun run build[^<]+/, 'Loading the local Lean inspector… Enable JavaScript, Web Crypto and WebAssembly.')
    .replace('</footer>', ' <a href="inspector-lean-NOTICES.txt">Third-party notices</a></footer>');
  assert.match(html, /<script defer src="inspector-lean\.js"><\/script>/);
  assert.match(html, /connect-src 'none'/);
  return { 'inspector-lean.js': script, 'inspector-lean.html': html, 'inspector-lean-NOTICES.txt': notices() };
}

if (import.meta.main) {
  const bytes = cross();
  const kernel = await createWasmClient(Uint8Array.from(bytes).buffer);
  const actor = await kernel.createActor({ machine: medals, timeline: 'smoke', input: {} });
  assert.equal((await actor.send({ type: 'COUNT', minimum: 2 })).decision.projection.view.total, 16);
  const fork = await actor.fork(0, 'fork');
  assert.equal((await fork.send({ type: 'COUNT', minimum: 3 })).decision.projection.view.total, 12);
  const output = join(root, 'build/examples');
  mkdirSync(output, { recursive: true });
  console.log(`Lean WebAssembly: ${bytes.length} bytes, sha256:${sha(bytes)}`);
  for (const [file, contents] of Object.entries(await bundle(bytes))) {
    writeFileSync(join(output, file), contents);
    console.log(`build/examples/${file}: ${Buffer.byteLength(contents)} bytes, sha256:${sha(contents)}`);
  }
}
