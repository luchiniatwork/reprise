import { createWasmClient } from '../src/lean/wasm.ts';
import { mountLean } from './inspector-lean.ts';

// Supplied by the opt-in build, not by user input or a remote loader.
declare const REPRISE_WASM: string;
declare const REPRISE_DIGEST: string;

const status = document.getElementById('status')!;
async function start() {
  status.textContent = 'Checking the local Lean runtime…';
  const binary = atob(REPRISE_WASM);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; ++i) bytes[i] = binary.charCodeAt(i);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
  if (hex !== REPRISE_DIGEST) throw new Error('Damaged Lean module');
  const client = await createWasmClient(bytes.buffer);
  status.textContent = 'Compiling local examples with Lean…';
  await mountLean(client, document.getElementById('inspector')!, status);
}

start().catch(() => {
  status.textContent = 'Cannot start Lean. Use the complete local build in a browser with WebAssembly and Web Crypto enabled.';
});
