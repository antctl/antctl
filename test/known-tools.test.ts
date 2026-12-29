// The ready adapters of `create tool`: how each reads a turn that failed. What else they start
// and read is checked against stand-ins by scripts/check-known-tools.mjs, which runs here too.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { READY_TOOLS } from '../src/adapters/known/index.js';
import { toolScaffold } from '../src/adapters/scaffold.js';
import { tempDir } from './helpers.js';

interface Output {
  stdout: string;
  stderr: string;
}

async function failureOf(name: string): Promise<(output: Output) => { kind: string }> {
  const known = READY_TOOLS.find((one) => one.name === name)!;
  const { label, program } = known;
  const dir = path.join(tempDir(), name);
  mkdirSync(dir, { recursive: true });
  for (const file of toolScaffold({ name, label, program, models: [], known })) {
    if (file.path === 'index.js') writeFileSync(path.join(dir, 'index.mjs'), file.content);
  }
  const adapter = (await import(pathToFileURL(path.join(dir, 'index.mjs')).href)) as {
    parseTurn(output: object): { failure: { kind: string } };
  };
  return (output) =>
    adapter.parseTurn({ code: 1, signal: null, timedOut: false, ...output }).failure;
}

describe.each(READY_TOOLS.map((one) => one.name))('the ready adapter for %s', (name) => {
  it("takes no words of the agent's for a missing login", async () => {
    const failure = await failureOf(name);
    const event = JSON.stringify({ type: 'assistant', text: 'the server answers: unauthorized' });
    for (const stdout of [`${event}\n`, `${event}\n${event}\n`, `[${event}]\n`]) {
      expect(failure({ stdout, stderr: 'it broke\n' }).kind, stdout).toBe('other');
    }
  });

  it('sees a missing login in plain text, also beside a warning', async () => {
    const failure = await failureOf(name);
    const outputs: Output[] = [
      { stdout: '', stderr: 'Not logged in\n' },
      { stdout: '[ERROR] Not authenticated\nSee the docs for help\n', stderr: '' },
      { stdout: 'Please log in first.\n', stderr: 'Warning: an experimental feature\n' },
    ];
    for (const output of outputs) {
      expect(failure(output).kind, JSON.stringify(output)).toBe('login');
    }
  });
});

it('every ready adapter passes its check against a stand-in', async () => {
  const script = fileURLToPath(new URL('../scripts/check-known-tools.mjs', import.meta.url));
  let said = '';
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [script]);
    child.stdout.on('data', (chunk) => (said += String(chunk)));
    child.stderr.on('data', (chunk) => (said += String(chunk)));
    child.on('close', resolve);
  });
  expect(code, said).toBe(0);
  for (const one of READY_TOOLS) expect(said).toContain(`${one.name}: ok`);
}, 120_000);
