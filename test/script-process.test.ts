// A flow script's own process may read nothing but this package's folder. With npx, in a project or
// with pnpm, the packages this one needs lie beside it, not inside it, so the process must need none.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkScript } from '../src/flows/script/header.js';
import { BUILT_IN } from '../src/adapters/contract.js';
import { BUILT_IN_REVIEW } from '../src/review/shape.js';
import { REPO_DIR, tempDir } from './helpers.js';

const DIST = path.join(REPO_DIR, 'dist');
const WORKER = path.join('flows', 'script', 'worker.js');

/** The files the script's process loads, from the compiled imports, and the packages they name. */
function loaded(): { files: string[]; packages: string[] } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const todo = [WORKER];
  for (let file = todo.pop(); file !== undefined; file = todo.pop()) {
    if (files.has(file)) continue;
    files.add(file);
    const text = readFileSync(path.join(DIST, file), 'utf8');
    for (const [, from] of text.matchAll(
      /^(?:(?:import|export)\b[^'";=]*\bfrom|import)\s*['"]([^'"]+)['"]/gm,
    )) {
      if (from!.startsWith('.')) todo.push(path.join(path.dirname(file), from!));
      else if (!from!.startsWith('node:')) packages.add(from!);
    }
  }
  return { files: [...files], packages: [...packages] };
}

describe("a flow script's own process", () => {
  it('needs no other package', () => {
    expect(loaded().packages).toEqual([]);
    expect(BUILT_IN_REVIEW).toBe(BUILT_IN);
  });

  it('runs where only its own files are, with reading closed to all else', () => {
    const home = path.join(tempDir(), 'node_modules', 'tool');
    for (const file of loaded().files) {
      cpSync(path.join(DIST, file), path.join(home, 'dist', file), { recursive: true });
    }
    writeFileSync(path.join(home, 'package.json'), '{ "name": "tool", "type": "module" }');
    expect(existsSync(path.join(home, '..', 'valibot'))).toBe(false);
    const done = spawnSync(
      process.execPath,
      [
        '--permission',
        `--allow-fs-read=${path.join(home, '*')}`,
        path.join(home, 'dist', WORKER),
        'replay',
      ],
      {
        input: JSON.stringify({
          file: 'x.js',
          source: "return agent('say hi', { who: 'claude-code/haiku' });",
          input: '',
          before: [],
          parts: [],
          finished: [],
        }),
        encoding: 'utf8',
      },
    );
    expect(done.stderr).not.toContain('ERR_ACCESS_DENIED');
    expect(done.status, done.stderr).toBe(0);
    expect(JSON.parse(done.stdout)).toMatchObject({ state: 'waiting' });
  });
});

describe('the check of a script', () => {
  it('warns of a wait with a time it cannot wait for', () => {
    const what = (source: string) => checkScript(source, 'x.js').map((one) => one.what);
    expect(what("await wait('soon');")).toEqual(["wait('soon') has no time it can wait for"]);
    expect(what("await wait('400d');")).toEqual([
      "wait('400d') is longer than a year, the most it can wait",
    ]);
    expect(what("await wait('366d');")).toEqual([]);
    expect(what('await wait("2 years", { label: "long" });')).toHaveLength(1);
    expect(what("await wait('20m');\nawait wait(next.time);\n// wait('soon')")).toEqual([]);
  });
});
