// Bundle a classic script so opening the local HTML does not require module fetches.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const source = 'examples';
const output = 'build/examples';
const files = readdirSync(source).sort();
const charts = files.filter(file => file.endsWith('.machine.json'));
const machines = charts.map(file => {
  const { id, version, format } = JSON.parse(readFileSync(join(source, file), 'utf8'));
  return { id, version, format, file };
});

const { outputs } = await Bun.build({
  entrypoints: ['inspector.ts', 'inspector-remote.ts'].map(file => join(source, file)), target: 'browser', format: 'iife',
});
if (outputs.length !== 2) throw new Error('Expected two independent inspector scripts');
const styles = readFileSync(join(source, 'inspector.html'), 'utf8').match(/<style>[\s\S]*?<\/style>/)?.[0];
if (!styles) throw new Error('Missing shared inspector styles');
const remote = readFileSync(join(source, 'inspector-remote.html'), 'utf8').replace('<!-- inspector styles -->', () => styles);

// Only replace the generated example bundle, not other build targets.
rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });
for (const script of outputs) await Bun.write(join(output, script.path), script);
writeFileSync(join(output, 'inspector-remote.html'), remote);
for (const file of ['inspector.html', ...charts, ...files.filter(file => file.endsWith('.bindings.json'))]) {
  copyFileSync(join(source, file), join(output, file));
}
writeFileSync(join(output, 'manifest.json'), JSON.stringify({ machines }, null, 2) + '\n');
console.log(`Built ${output}/inspector.html and ${machines.length} machine examples`);
