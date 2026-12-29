// Authoring only. Rust/Wasm parses one expression, never an authorization decision.
import { getCedarSDKVersion, policyToJson } from '@cedar-policy/cedar-wasm/nodejs';
import { canonical, Invalid } from '../../../src/compiler/data.ts';

export const parser = '@cedar-policy/cedar-wasm@4.16.0';
if (`@cedar-policy/cedar-wasm@${getCedarSDKVersion()}` !== parser) throw new Error('Unexpected Cedar parser version');

const prefix = 'permit(principal, action, resource) when { ';
let trapped = false;

export function cedar(expression, path = '/cedar') {
  function reject(code, message, span) {
    const diagnostic = { code, path, message };
    if (span) {
      // The SDK reports byte offsets in the wrapped policy. A missing final
      // operand can point into the synthetic suffix, just past the source.
      const offset = n => Math.max(0, Math.min(n - prefix.length, Buffer.byteLength(expression)));
      diagnostic.start = offset(span.start);
      diagnostic.end = offset(span.end);
    }
    throw new Invalid([diagnostic]);
  }
  if (typeof expression !== 'string' || !expression.isWellFormed()) reject('shape', 'Expected Cedar source text');
  if (Buffer.byteLength(expression) > 4096) reject('shape', 'Cedar source exceeds 4096 UTF-8 bytes');
  // Always end a possible line comment before the closing delimiter. Otherwise
  // a supplied `true }; //` could terminate the policy and hide the suffix.
  // A Wasm stack trap can damage the instance. Never reuse it or fall back
  // to a different parser. The CLI starts a fresh process for each build.
  if (trapped) reject('shape', 'Restart the Cedar authoring process after a parser trap');
  let result;
  try { result = policyToJson(`${prefix}${expression}\n};`); } catch {
    trapped = true;
    reject('shape', 'Cedar parser trapped; check expression complexity and restart authoring');
  }
  if (result.type !== 'success') {
    const error = result.errors[0];
    reject('shape', error?.message ?? 'Invalid Cedar expression', error?.sourceLocations?.[0]);
  }
  const { conditions } = result.json;
  if (conditions.length !== 1 || conditions[0].kind !== 'when') reject('shape', 'Expected exactly one expression');
  const { body } = conditions[0];
  // Wasm Longs can already be rounded in JavaScript. No unsafe integer
  // rounds into the safe interval. Check the entire tree before serialization.
  try { canonical(body); } catch (error) {
    if (!(error instanceof Invalid)) throw error;
    reject('type', error.message);
  }
  return body;
}

if (import.meta.main) {
  if (Bun.argv.length !== 3) throw new Error('Usage: bun author.mjs "context.item + 1"');
  console.log(JSON.stringify(cedar(Bun.argv[2]), null, 2));
}
