// P11 phase 13: the FR trace (P11 point 0.20). test/fr-ids.json lists every `[v1]` requirement of
// the FRDs (`node scripts/fr-ids.mjs` writes it from the docs repo); this test fails while any of
// them is cited by no test file, naming them. A test cites a requirement by its ID, or by a range
// of one area that holds it (`FR-16.09–FR-16.19`).
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_DIR } from './helpers.js';

interface Requirement {
  id: string;
  title: string;
  tag: string;
  frd: string;
}

const IDS = JSON.parse(
  readFileSync(path.join(REPO_DIR, 'test', 'fr-ids.json'), 'utf8'),
) as Requirement[];
const ID = String.raw`(?:NFR|FR)-\d{2}(?:\.\d{2})?`;

/** Every test file's text but this one's, by its name. */
function testTexts(): Map<string, string> {
  const dir = path.join(REPO_DIR, 'test');
  const out = new Map<string, string>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.ts$/.test(entry.name) || entry.name === 'fr-trace.test.ts') continue;
    const file = path.join(entry.parentPath, entry.name);
    out.set(path.relative(dir, file), readFileSync(file, 'utf8'));
  }
  return out;
}

/** `FR-16.09` as its area (`FR-16`) and number (9); an NFR as `NFR` and its number. */
function parts(id: string): { area: string; n: number } {
  const [head, tail] = id.split('.');
  return tail === undefined
    ? { area: head!.replace(/-\d+$/, ''), n: Number(head!.split('-')[1]) }
    : { area: head!, n: Number(tail) };
}

/** The IDs `text` cites: each one named, and each one inside a range it names. */
export function cited(text: string, known: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const match of text.matchAll(new RegExp(`(${ID})(?![\\d.]\\d)`, 'g'))) out.add(match[1]!);
  for (const match of text.matchAll(new RegExp(`(${ID})\\s*(?:–|-|to)\\s*(${ID})`, 'g'))) {
    const from = parts(match[1]!);
    const to = parts(match[2]!);
    if (from.area !== to.area) continue;
    for (const id of known) {
      const one = parts(id);
      if (one.area === from.area && one.n >= from.n && one.n <= to.n) out.add(id);
    }
  }
  return out;
}

describe('the FR trace (P11 point 0.20)', () => {
  it('fr-ids.json lists the v1 requirements, each once', () => {
    const ids = IDS.map((one) => one.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThan(300);
    expect(IDS.every((one) => one.tag === 'v1' || one.tag === 'v1, example')).toBe(true);
  });

  it('reads IDs and ranges', () => {
    const known = ['FR-16.08', 'FR-16.09', 'FR-16.10', 'FR-16.19', 'FR-16.20', 'NFR-03', 'NFR-05'];
    expect([...cited('see FR-16.09–FR-16.19 and NFR-05', known)].sort()).toEqual([
      'FR-16.09',
      'FR-16.10',
      'FR-16.19',
      'NFR-05',
    ]);
    expect([...cited('FR-16.100 is no FR-16.10', known)]).toEqual(['FR-16.10']);
  });

  it('every v1 requirement is cited by a test', () => {
    const known = IDS.map((one) => one.id);
    const all = new Set<string>();
    for (const text of testTexts().values()) for (const id of cited(text, known)) all.add(id);
    const missing = IDS.filter((one) => !all.has(one.id)).map((one) => `${one.id} ${one.title}`);
    expect(missing).toEqual([]);
  });
});
