// Authoring only. Use the official Cedar parser, never an authorization
// decision. The compiled chart contains EST data and needs no JS runtime.
import { policyToJson } from '@cedar-policy/cedar-wasm/nodejs';

export function cedar(expression) {
  if (typeof expression !== 'string') throw new TypeError('Expected a Cedar expression');
  const result = policyToJson(`permit(principal, action, resource) when { ${expression} };`);
  if (result.type !== 'success') throw new Error(JSON.stringify(result.errors));
  const { conditions } = result.json;
  if (conditions.length !== 1 || conditions[0].kind !== 'when') throw new Error('Expected exactly one expression');
  return conditions[0].body;
}

if (import.meta.main) {
  if (Bun.argv.length !== 3) throw new Error('Usage: bun author.mjs "context.item + 1"');
  console.log(JSON.stringify(cedar(Bun.argv[2]), null, 2));
}
