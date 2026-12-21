// Every name-derived string comes from src/name.ts (AGENTS.md), so the name lives in one place.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as name from '../src/name.js';
import { REPO_DIR, tempDir } from './helpers.js';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

/** The text of every string and template literal part in a source file (comments excluded). */
function literals(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) found.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('src/name.ts', () => {
  it('derives every name string from the command name and prefixes', () => {
    expect(name.SETTINGS_FILE).toBe(`${name.COMMAND}.toml`);
    expect(name.COLONY_ENV.startsWith(name.ENV_PREFIX)).toBe(true);
    expect(name.NEST_ENV.startsWith(name.ENV_PREFIX)).toBe(true);
    expect(name.LEDGER_FILE).toBe(`${name.COMMAND}.db`);
    expect(name.RUN_TOKEN_ENV.startsWith(name.ENV_PREFIX)).toBe(true);
  });

  it('is the only source file with the name in a string', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(path.join(REPO_DIR, 'src'))) {
      if (path.basename(file) === 'name.ts') continue;
      for (const literal of literals(file)) {
        if (/antctl|\bant_/i.test(literal))
          offenders.push(`${path.relative(REPO_DIR, file)}: ${literal}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('finds the name in a string when one slips in', () => {
    const file = path.join(tempDir(), 'bad.ts');
    writeFileSync(file, 'const dir = `${home}/.antctl`; // antctl in a comment is fine\n');
    expect(literals(file)).toEqual(['', '/.antctl']);
  });
});
