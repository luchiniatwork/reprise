// Package the standalone examples for review. This is not a framework build.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const source = 'examples';
const output = 'build/examples';
const charts = readdirSync(source).filter(file => file.endsWith('.machine.json')).sort();
const machines = charts.map(file => {
  const { id, version, format } = JSON.parse(readFileSync(join(source, file), 'utf8'));
  return { id, version, format, file };
});

// Only replace the generated example bundle, not other build targets.
rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });
for (const file of ['inspector.html', ...charts]) {
  copyFileSync(join(source, file), join(output, file));
}
writeFileSync(join(output, 'manifest.json'), JSON.stringify({ machines }, null, 2) + '\n');
console.log(`Built ${output}/inspector.html and ${machines.length} machine examples`);
