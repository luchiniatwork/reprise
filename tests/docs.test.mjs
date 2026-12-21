import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'bun:test';

const docs = ['README.md', 'AGENTS.md'];
for (const dir of ['docs', 'specs', 'src', 'research']) {
  for (const file of readdirSync(dir, { recursive: true })) {
    if (file.endsWith('.md')) docs.push(join(dir, file));
  }
}

for (const path of docs) {
  test(`${path}: local links and JSON examples`, () => {
    const body = readFileSync(path, 'utf8');
    for (const [, json] of body.matchAll(/^```json\r?\n([\s\S]*?)^```/gm)) {
      assert.doesNotThrow(() => JSON.parse(json), `Invalid JSON in ${path}: ${json}`);
    }

    // Check relative inline links in prose, not code or external URLs.
    const prose = body.replace(/^```[\s\S]*?^```/gm, '');
    for (const [, href] of prose.matchAll(/\]\(([^)]+)\)/g)) {
      if (/^[a-z]+:/i.test(href)) continue;
      const [file, anchor] = href.split('#');
      const target = file ? resolve(dirname(path), file) : path;
      assert.ok(existsSync(target), `Broken link: ${href}`);
      if (anchor && target.endsWith('.md')) {
        const headings = readFileSync(target, 'utf8').matchAll(/^#+ (.+)$/gm);
        const ids = Array.from(headings, ([, title]) =>
          title.toLowerCase().replace(/[^\w -]/g, '').replaceAll(' ', '-'));
        assert.ok(ids.includes(anchor), `Missing heading: ${href}`);
      }
    }
  });
}
