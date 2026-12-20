// Bundle a classic script so opening the local HTML does not require module fetches.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const source = 'examples';
const output = 'build/examples';
const files = readdirSync(source).sort();
const charts = files.filter(file => file.endsWith('.machine.json') || file.endsWith('.tree.json'));
const machines = charts.map(file => {
  const { id, version, format } = JSON.parse(readFileSync(join(source, file), 'utf8'));
  return { id, version, format, file };
});

const { outputs } = await Bun.build({
  entrypoints: [join(source, 'inspector.ts')], target: 'browser', format: 'iife',
});
if (outputs.length !== 1) throw new Error('Expected one self-contained inspector script');

// Only replace the generated example bundle, not other build targets.
rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });
await Bun.write(join(output, 'inspector.js'), outputs[0]);
for (const file of ['inspector.html', ...charts, ...files.filter(file => file.endsWith('.bindings.json'))]) {
  copyFileSync(join(source, file), join(output, file));
}
writeFileSync(join(output, 'manifest.json'), JSON.stringify({ machines }, null, 2) + '\n');
console.log(`Built ${output}/inspector.html and ${machines.length} machine examples`);
