// P58 (FR-01.12): what an agent may open is a list, never loaded: the most lines, what an agent
// without a shell or without tools gets, and `knowledge find`, which finds a run only its own notes.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildContext, type StartupContext } from '../src/context/build.js';
import type { Reach } from '../src/context/on-demand.js';
import { fleet, liveRun, ok, withCore } from './goal-helpers.js';
import { cli } from './work-helpers.js';

function put(home: string, file: string, text: string): void {
  const abs = path.join(home, ...file.split('/'));
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

const build = (home: string, reach?: Reach, listLines?: number): Promise<StartupContext> =>
  withCore(home, (ledger) =>
    buildContext(ledger, {
      home,
      agent: { kind: 'person', name: 'ana' },
      brief: 'BRIEF',
      lane: { name: 'claude-code/haiku', vendor: 'anthropic' },
      instructionFiles: [],
      ...(reach === undefined ? {} : { reach }),
      ...(listLines === undefined ? {} : { listLines }),
    }),
  );

const listed = (text: string): string[] =>
  text.split('\n').filter((line) => /^- \S+\.md: /.test(line));

describe('the list of notes (P58)', () => {
  it('has at most so many lines, and says how to find the rest', async () => {
    const home = await fleet(['ana']);
    for (let n = 0; n < 40; n += 1) put(home, `persons/ana/memory/n${n}.md`, `Note ${n}\nBODY\n`);
    const { text, files } = await build(home);
    expect(listed(text)).toHaveLength(30);
    expect(text).toContain('10 more: `antctl knowledge find "<words>"` searches them all.');
    expect(text).not.toContain('BODY');
    expect(files.some((file) => file.path.includes('/memory/'))).toBe(false);
    expect(listed((await build(home, 'commands', 5)).text)).toHaveLength(5);
    // It can read files but run nothing: the folder instead of the command.
    const reads = (await build(home, 'files')).text;
    expect(reads).toContain('10 more, in persons/ana/memory: search there.');
    expect(reads).not.toContain('knowledge find');
  });

  it('is left out for an agent that can open nothing, which still has its rules', async () => {
    const home = await fleet(['ana']);
    put(home, 'persons/ana/rules.md', 'ANA-RULES\n');
    put(home, 'persons/ana/memory/a.md', 'NOTE-A\n');
    const { text } = await build(home, 'none');
    expect(text).toContain('ANA-RULES');
    expect(text).not.toContain('NOTE-A');
    expect(text).not.toContain('What you can open');
  });

  it("names a note with a header by its text's first line", async () => {
    const home = await fleet(['ana']);
    put(home, 'persons/ana/memory/toml.md', '+++\nproject = "x"\n+++\n\n# From toml\n');
    put(home, 'persons/ana/memory/yaml.md', '---\ntitle: a\n---\nFrom yaml\n');
    put(home, 'persons/ana/memory/line.md', '---\nA rule above it\n');
    const { text } = await build(home);
    expect(text).toContain('- persons/ana/memory/toml.md: From toml');
    expect(text).toContain('- persons/ana/memory/yaml.md: From yaml');
  });
});

describe('antctl knowledge find (P58)', () => {
  it("finds you everyone's notes, and a run only its own and the team's", async () => {
    const home = await fleet(['ana', 'bo']);
    put(home, 'persons/ana/memory/a.md', 'Deploy on Fridays\n');
    put(home, 'persons/bo/memory/b.md', 'Deploy never\n');
    put(home, 'team/knowledge/t.md', 'Deploy with care\n');
    const all = await ok(home, ['knowledge', 'find', 'deploy']);
    for (const file of ['a.md', 'b.md', 't.md']) expect(all).toContain(file);
    expect(await ok(home, ['knowledge', 'find', 'deploy', '--person', 'bo'])).not.toContain('a.md');

    const run = await liveRun(home, 'person:ana');
    const own = await ok(home, ['knowledge', 'find', 'deploy'], run.env);
    expect(own).toContain('a.md');
    expect(own).toContain('t.md');
    expect(own).not.toContain('b.md');
    const other = await cli(home, ['knowledge', 'find', 'deploy', '--person', 'bo'], run.env);
    expect(other.code).toBe(3);
    expect(other.stdout).not.toContain('b.md');
  });
});
