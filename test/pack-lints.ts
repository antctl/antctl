// The lints every example pack passes (P11 phases 9 and 10; FR-16.02–FR-16.04): each manifest
// valid; every `antctl …` line in its text parsing against the real command definitions; every
// ability, event type and check it names existing in the app or brought by the pack; each person
// and process copying cleanly with `create … --files`, its parts by hand, and loading as valid.
import { cpSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAgents } from '../src/agents/load.js';
import { COMMANDS, main } from '../src/cli/main.js';
import type { CommandSpec } from '../src/cli/context.js';
import { matchesPattern } from '../src/daemon/hooks.js';
import { EXAMPLES_DIR } from '../src/example/index.js';
import { readExamples, type Example } from '../src/example/manifest.js';
import { readLanes } from '../src/lanes/lanes-file.js';
import * as ledgerModule from '../src/ledger/ledger.js';
import { GOAL_STATES, TASK_STATES } from '../src/ledger/states.js';
import { BUILT_IN_DIR, PartsLoader } from '../src/mods/loader.js';
import { kindOfFolder } from '../src/mods/kinds.js';
import { COMMAND } from '../src/name.js';
import { addFakeTool, type FakeOptions } from './fake-adapter.js';
import { core, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { folder } from './work-helpers.js';

const checked = new Map<string, Example[]>();

/** The examples of `pack` in the app, checked, by name. */
export async function packExamples(pack: string): Promise<Example[]> {
  if (!checked.has(pack)) {
    checked.set(
      pack,
      (await readExamples(EXAMPLES_DIR)).examples.filter((one) => one.name.startsWith(`${pack}/`)),
    );
  }
  return checked.get(pack)!;
}

/** Every file under `dir`. */
export function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

/** The `antctl …` lines in a Markdown text's code spans, whitespace collapsed. */
export function commandLines(text: string): string[] {
  return [...text.matchAll(new RegExp(`\`(${COMMAND} [^\`]+)\``, 'g'))].map((match) =>
    match[1]!.replace(/\s+/g, ' ').trim(),
  );
}

/** Splits a command line into its words, as a shell would for plain and quoted words. */
export function words(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(
    (match) => match[1] ?? match[2] ?? match[3]!,
  );
}

/** The real command definitions, each doing nothing when its words parse. */
function dry(specs: readonly CommandSpec[]): CommandSpec[] {
  return specs.map((spec) => ({
    ...spec,
    needsHome: false,
    run: () => undefined,
    ...(spec.subcommands ? { subcommands: dry(spec.subcommands) } : {}),
  }));
}

/** The lines that don't parse against the real command definitions, each with where and why. */
export async function unparsed(lines: { where: string; line: string }[]): Promise<string[]> {
  const commands = dry(COMMANDS);
  const bad: string[] = [];
  for (const { where, line } of lines) {
    let errors = '';
    const code = await main(
      words(line).slice(1),
      {
        stdout: () => undefined,
        stderr: (text) => void (errors += text),
        env: {},
        cwd: tempDir(),
        homedir: tempDir(),
      },
      commands,
    );
    if (code !== 0) bad.push(`${where}: ${line}: ${errors.trim()}`);
  }
  return bad;
}

/** Every event type the app writes or names (ADR-0011): row types and state changes. */
function knownEvents(): Set<string> {
  const known = new Set<string>(['task.done', 'task.failed', 'goal.done']);
  for (const [name, value] of Object.entries(ledgerModule)) {
    if (!name.endsWith('_EVENTS') || typeof value !== 'object' || value === null) continue;
    for (const type of Object.values(value)) if (typeof type === 'string') known.add(type);
  }
  for (const state of TASK_STATES) known.add(`task.${state}`);
  for (const state of GOAL_STATES) known.add(`goal.${state}`);
  return known;
}

function eventKnown(type: string, known: Set<string>): boolean {
  if (type.startsWith('hook.')) return true;
  return [...known].some((one) => matchesPattern(type, one));
}

/** What a pack's lints expect of it. */
export interface PackExpectations {
  /** Its examples' full names, sorted. */
  examples: string[];
  /** The steps its examples bring, loaded once copied. */
  hooks: string[];
  /** At least this many `antctl …` lines in its text. */
  commands: number;
  /** The fake tool's options for copying (e.g. `browser` for a pack whose persons use one). */
  fake?: FakeOptions;
}

/** The lints of `pack` (FR-16.02–FR-16.04), as one `describe`. */
export function describePackLints(pack: string, expected: PackExpectations): void {
  const folderOf = path.join(EXAMPLES_DIR, pack);
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const one of cleanups.splice(0).reverse()) await one();
  });

  describe(`the ${pack} pack lints (FR-16.02–FR-16.04)`, () => {
    it('every example of the pack has a valid manifest and brings what it names (FR-16.03)', async () => {
      const examples = await packExamples(pack);
      expect(examples.map((one) => one.name)).toEqual(expected.examples);
      for (const one of examples) expect(one.problems, one.name).toEqual([]);
      const { packs } = await readExamples(EXAMPLES_DIR);
      expect(packs.find((one) => one.name === pack)?.problems).toEqual([]);
    });

    it(`every \`${COMMAND} …\` line in the pack's text parses against the real commands`, async () => {
      const lines = filesUnder(folderOf)
        .filter((file) => file.endsWith('.md'))
        .flatMap((file) =>
          commandLines(readFileSync(file, 'utf8')).map((line) => ({
            where: path.relative(folderOf, file),
            line,
          })),
        );
      expect(lines.length).toBeGreaterThan(expected.commands);
      const bad = await unparsed(lines);
      expect(bad).toEqual([]);
    });

    it('every ability, event type and check the pack names exists in the app', async () => {
      const known = knownEvents();
      const abilities = new Set(readdirSync(path.join(BUILT_IN_DIR, 'abilities')));
      const checks = new Set(readdirSync(path.join(BUILT_IN_DIR, 'checks')));
      const unknown: string[] = [];
      for (const one of await packExamples(pack)) {
        const suggests = one.manifest?.suggests ?? {};
        for (const type of suggests.events ?? []) {
          if (!eventKnown(type, known)) unknown.push(`${one.name}: event ${type}`);
        }
        const files = path.join(one.folder, 'files');
        for (const kindFolder of readdirSync(files)) {
          const kind = kindOfFolder(kindFolder);
          if (!kind) continue;
          for (const name of readdirSync(path.join(files, kindFolder))) {
            if (kind === 'check') checks.add(name);
            if (kind === 'ability') abilities.add(name);
          }
        }
      }
      for (const file of filesUnder(folderOf)) {
        const text = readFileSync(file, 'utf8');
        const where = path.relative(folderOf, file);
        if (file.endsWith('hook.toml')) {
          const events = /^events = \[(.*)\]$/m.exec(text)?.[1] ?? '';
          for (const type of [...events.matchAll(/"([^"]+)"/g)].map((match) => match[1]!)) {
            if (!eventKnown(type, known)) unknown.push(`${where}: event ${type}`);
          }
        }
        if (!file.endsWith('.md')) continue;
        // Event types in code spans: `word.word`, not a file name.
        for (const [, type] of text.matchAll(/`([a-z]+\.[a-z*-]+)`/g)) {
          if (/\.(md|toml|json|js|ts|txt|png|pdf|csv|diff)$/.test(type!)) continue;
          if (!eventKnown(type!, known)) unknown.push(`${where}: event ${type}`);
        }
        for (const line of commandLines(text)) {
          const argv = words(line);
          argv.forEach((word, i) => {
            const next = argv[i + 1]!;
            if (word === '--ability' && !abilities.has(next) && !next.startsWith('<')) {
              unknown.push(`${where}: ability ${next}`);
            }
            if (word === '--skip-if' && !checks.has(next)) {
              unknown.push(`${where}: check ${next}`);
            }
          });
        }
      }
      expect(unknown).toEqual([]);
    });

    it('each person and process copies cleanly with create --files, its parts by hand, and loads as valid', async () => {
      const home = await folder();
      addFakeTool(home, expected.fake);
      const examples = await packExamples(pack);
      const order = [...examples].sort((a, b) =>
        a.manifest?.kind === b.manifest?.kind ? 0 : a.manifest?.kind === 'person' ? -1 : 1,
      );
      for (const one of order) {
        const manifest = one.manifest!;
        const name = path.basename(one.folder);
        const files = path.join(one.folder, 'files');
        const suggests = manifest.suggests ?? {};
        const abilities = (suggests.abilities ?? []).flatMap((ability) => ['--ability', ability]);
        if (manifest.kind === 'person') {
          await ok(home, [
            'create',
            'person',
            name,
            '--lane',
            'fake/report',
            ...abilities,
            '--files',
            files,
          ]);
        } else if (manifest.kind === 'process') {
          await ok(home, [
            'create',
            'process',
            name,
            '--report-to',
            'you',
            '--files',
            files,
            '--lane',
            'fake/report',
            ...abilities,
            ...(suggests.mode ? ['--mode', suggests.mode] : []),
            ...(suggests.schedule ? ['--schedule', suggests.schedule] : []),
            ...(suggests.messages ? ['--messages'] : []),
            ...(suggests.as_person ? ['--as', suggests.as_person] : []),
            ...(suggests.skip_if ? ['--skip-if', suggests.skip_if] : []),
          ]);
        }
        // Its parts, copied by hand into the matching folders (ADR-0031 point 4).
        for (const kindFolder of readdirSync(files)) {
          if (!kindOfFolder(kindFolder)) continue;
          for (const part of readdirSync(path.join(files, kindFolder))) {
            cpSync(path.join(files, kindFolder, part), path.join(home, kindFolder, part), {
              recursive: true,
            });
          }
        }
      }
      const ledger = await core(home);
      cleanups.push(() => ledger.close());
      const loader = new PartsLoader({ home });
      const agents = await loadAgents({
        home,
        lanes: (await readLanes(home)).file,
        registry: await ledger.agents(),
        projects: new Set(),
        loader,
      });
      expect(agents.map((agent) => [agent.name, agent.state]).sort()).toEqual(
        examples
          .filter((one) => one.manifest?.kind === 'person' || one.manifest?.kind === 'process')
          .map((one) => [path.basename(one.folder), 'ready'])
          .sort(),
      );
      for (const kind of ['hook', 'check'] as const) {
        for (const parts of await loader.scan(kind)) {
          for (const part of parts.filter((one) => one.layer.kind === 'folder')) {
            expect(part.refused ?? part.notLoaded, `${kind}/${part.name}`).toBeUndefined();
          }
        }
      }
      expect([...(await loader.effective('hook')).keys()].sort()).toEqual(expected.hooks);
    });
  });
}
