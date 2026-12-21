// Writes test/fr-ids.json: every `[v1]` requirement (FR and NFR, `[v1, example]` included) of the
// FRDs in the docs repo next to this one, with its title and FRD, sorted. The FR trace test
// (test/fr-trace.test.ts) fails while any of them is cited by no test file (P11 point 0.20).
//
// Run it again after the FRDs change: node scripts/fr-ids.mjs [frdDir]
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const frdDir = path.resolve(process.argv[2] ?? path.join(root, '..', '..', 'docs', 'frd'));
const HEADING = /^### ((?:NFR|FR)-\d{2}(?:\.\d{2})?) (.+?) `\[(v1(?:, example)?)\]`\s*$/;

const ids = [];
for (const file of readdirSync(frdDir)
  .filter((name) => /^FRD-\d{2}.*\.md$/.test(name))
  .sort()) {
  for (const line of readFileSync(path.join(frdDir, file), 'utf8').split(/\r?\n/)) {
    const match = HEADING.exec(line);
    if (match) ids.push({ id: match[1], title: match[2], tag: match[3], frd: file.slice(0, 6) });
  }
}
const order = (id) => (id.startsWith('NFR') ? `Z${id}` : id);
ids.sort((a, b) => order(a.id).localeCompare(order(b.id)));
const out = path.join(root, 'test', 'fr-ids.json');
writeFileSync(out, `${JSON.stringify(ids, null, 2)}\n`);
console.log(`wrote ${ids.length} requirement(s) to ${path.relative(root, out)}`);
