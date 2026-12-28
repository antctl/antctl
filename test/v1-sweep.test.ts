// P11 phase 13: the v1 sweep (P11 point 0.20). Requirements no earlier test cited, each checked
// here where its behaviour is the harness's as a whole: no person named anywhere in the harness
// (FR-01.04, NFR-04), nothing predefined after init (NFR-04), the own vendor's tool first among
// fallbacks (FR-08.09), no desktop notifications or dashboard (FR-12.23), no agent tool ever
// installed (FR-15.08), every model call a run (NFR-01), a report only recorded and delivered
// (NFR-03), a fleet assigning to each other at once (FR-14.09), and the license (NFR-13).
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RUN_KINDS } from '../src/cli/caller.js';
import { EXAMPLES_DIR, examplesIndex } from '../src/example/index.js';
import { parseLanes } from '../src/lanes/lanes-file.js';
import { fallbackOrder, type PickFacts, type PickRequest } from '../src/lanes/pick.js';
import { INBOX_EVENTS, REGISTRY_EVENTS } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PACKAGE_NAME } from '../src/name.js';
import { checkReport } from '../src/reports/report.js';
import { endTask } from '../src/runs/end.js';
import { recordReport } from '../src/runs/runner.js';
import { addGoal, assign, fleet, liveRun, ok, withCore } from './goal-helpers.js';
import { REPO_DIR, tempDir } from './helpers.js';
import { cli } from './work-helpers.js';

/** Every file under `dir` whose name matches `pattern`, from `dir`, forward slashes. */
function filesUnder(dir: string, pattern: RegExp): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && pattern.test(entry.name))
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .map((file) => file.split(path.sep).join('/'))
    .sort();
}

/** `text` with its comments taken out, roughly: enough to look only at code and strings. */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

/** Files that name the adapter function `reviewer`. */
const REVIEWER_FUNCTION = ['src/review/reviewer.ts', 'src/adapters/scaffold.ts'];

describe('nothing predefined (FR-01.04, NFR-04)', () => {
  it('no harness code or setting names a person: no sample person, no role, by name', () => {
    // The sample persons the app ships as examples, and the roles DESIGN's examples talk about.
    const persons = examplesIndex(EXAMPLES_DIR)
      .filter((one) => one.kind === 'person')
      .map((one) => one.name.split('/').at(-1)!);
    expect(persons.length).toBeGreaterThan(5);
    const names = [...new Set([...persons, 'orchestrator', 'planner-bot', 'ana', 'bo'])];
    const found: string[] = [];
    const code = (file: string): string => readFileSync(path.join(REPO_DIR, file), 'utf8');
    for (const file of filesUnder(path.join(REPO_DIR, 'src'), /\.ts$/).map((one) => `src/${one}`)) {
      const text = withoutComments(code(file));
      for (const name of names) {
        // The adapter function of that name, not a person.
        if (name === 'reviewer' && REVIEWER_FUNCTION.includes(file)) continue;
        // A name as a whole string, or as an agent reference.
        if (new RegExp(`(['"\`])${name}\\1|person:${name}\\b`).test(text)) {
          found.push(`${file}: ${name}`);
        }
      }
    }
    for (const file of filesUnder(path.join(REPO_DIR, 'defaults'), /./).map(
      (one) => `defaults/${one}`,
    )) {
      const text = code(file);
      for (const name of names)
        if (new RegExp(`\\b${name}\\b`).test(text)) found.push(`${file}: ${name}`);
    }
    expect(found).toEqual([]);
  });

  it('after init, persons/ and processes/ are empty and no example is loaded (NFR-04)', async () => {
    const home = path.join(tempDir(), 'fleet');
    const init = await cli(home, ['init', '--no-check']);
    expect(init.code, init.stderr).toBe(0);
    expect(readdirSync(path.join(home, 'persons'))).toEqual([]);
    expect(readdirSync(path.join(home, 'processes'))).toEqual([]);
    const mods = JSON.parse((await ok(home, ['mods', '--json'])) || '{}') as { entries: unknown[] };
    expect(mods.entries).toEqual([]);
    // The loader looks in your colony, your projects and the built-in parts; never in examples/.
    const loader = new PartsLoader({ home });
    const roots = loader.layers('shop').map(({ root }) => root('ability'));
    expect(roots.some((root) => root.startsWith(EXAMPLES_DIR))).toBe(false);
    await withCore(home, async (ledger) => {
      for (const type of [REGISTRY_EVENTS.personCreated, REGISTRY_EVENTS.processCreated]) {
        expect(await ledger.history({ type })).toEqual([]);
      }
    });
  });
});

describe("the own vendor's agent tool first (FR-08.09, FR-13.11)", () => {
  it("among fallbacks of a tier, a model in its own vendor's tool comes before the same model in another tool", () => {
    const lanes = parseLanes(
      [
        '[lanes."opencode/sonnet"]',
        'tool = "opencode"',
        'model = "sonnet"',
        'vendor = "anthropic"',
        'pool = "opencode-plan"',
        'tier = "mid"',
        '[lanes."opencode/gpt"]',
        'tool = "opencode"',
        'model = "gpt"',
        'vendor = "openai"',
        'pool = "opencode-plan"',
        'tier = "mid"',
        '[lanes."opencode/gpt-mini"]',
        'tool = "opencode"',
        'model = "gpt-mini"',
        'vendor = "openai"',
        'pool = "opencode-plan"',
        'tier = "cheap"',
        '[lanes."claude-code/sonnet"]',
        'tool = "claude-code"',
        'model = "sonnet"',
        'vendor = "anthropic"',
        'pool = "claude-plan"',
        'tier = "mid"',
        '',
      ].join('\n'),
    );
    const facts = { lanes } as unknown as PickFacts;
    const request = {
      lane: 'opencode/gpt',
      fallbacks: [],
      // Equal models are of the same level, of any company.
    } as unknown as PickRequest;
    const order = fallbackOrder(facts, request);
    // Claude Code is Anthropic's own tool; OpenCode's own vendor here is the one most of its lanes have.
    expect(order.indexOf('claude-code/sonnet')).toBeLessThan(order.indexOf('opencode/sonnet'));
    expect(order).toContain('opencode/sonnet');
  });
});

describe('what the harness never does (FR-12.23, FR-15.08, NFR-01)', () => {
  const sources = filesUnder(path.join(REPO_DIR, 'src'), /\.ts$/).map((file) => ({
    file,
    text: withoutComments(readFileSync(path.join(REPO_DIR, 'src', file), 'utf8')),
  }));

  it('shows no desktop notification and serves no dashboard: its only server is the local pipe (FR-12.23)', () => {
    const imports = sources.filter(({ text }) =>
      /from '(node:)?(http|https|http2)'|notifier|new Notification\(/.test(text),
    );
    expect(imports.map(({ file }) => file)).toEqual([]);
    const servers = sources.filter(({ text }) => /\.createServer\(/.test(text));
    expect(servers.map(({ file }) => file)).toEqual(['pipe/server.ts']);
    const pkg = JSON.parse(readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(
      Object.keys(pkg.dependencies).filter((dep) => /notif|express|fastify|koa/.test(dep)),
    ).toEqual([]);
  });

  it('installs no agent tool: a package manager is run only to update itself, and doctor says how to add one (FR-15.08)', () => {
    const installers =
      /(['"`])(npm|npx|pnpm|yarn|winget|brew|choco|scoop|apt|apt-get|pip|pip3|curl|wget)\1/;
    // `runs/doing.ts` only reads the commands agents ran, and starts no program.
    expect(sources.filter(({ text }) => installers.test(text)).map(({ file }) => file)).toEqual([
      'runs/doing.ts',
      'update/install.ts',
    ]);
    expect(sources.find(({ file }) => file === 'runs/doing.ts')!.text).not.toContain(
      'child_process',
    );
    // `antctl update` (FR-15.36) installs one package, antctl's own.
    const updating = sources.find(({ file }) => file === 'update/install.ts')!.text;
    expect(updating.match(/'install'[^\]]*/g)).toEqual([
      expect.stringMatching(
        /^'install', '-g', `\$\{PACKAGE_NAME\}@\$\{version\}`(, '--[a-z=-]+')+$/,
      ),
    ]);
    // Each shipped tool's adapter says how to install it, for doctor's line (P03).
    for (const tool of ['claude-code', 'codex', 'opencode', 'antigravity']) {
      const text = readFileSync(
        path.join(REPO_DIR, 'src', 'parts', 'adapters', tool, 'index.ts'),
        'utf8',
      );
      expect(text, tool).toMatch(/install/i);
    }
  });

  it('makes no model call of its own: every one is a run of a kind in NFR-01’s table (NFR-01)', () => {
    expect([...RUN_KINDS].sort()).toEqual(['check', 'command', 'desk', 'process', 'task', 'wake']);
    // Only the runner, and taking a terminal over ask an adapter for a turn. `create tool` writes
    // the names into a new adapter, and `check --tool` looks at the arguments and starts nothing
    // with them: its turns are a `check` run of the runner.
    const asking = sources
      .filter(({ file }) => !file.startsWith('parts/') && file !== 'adapters/contract.ts')
      .filter(({ text }) => /'(startCommand|resumeCommand|interactiveCommand)'/.test(text))
      .map(({ file }) => file);
    expect(asking).toEqual([
      'adapters/scaffold.ts',
      'adapters/takeover.ts',
      'runs/check-tool.ts',
      'runs/runner.ts',
    ]);
    const check = sources.find(({ file }) => file === 'runs/check-tool.ts')!.text;
    expect(check).toContain('testLane(');
    expect(check).not.toMatch(/child_process|runProgram|spawn/);
  });
});

describe('the harness only records and delivers (NFR-03)', () => {
  it('a done report naming a next step marks the task done and tells its assigner; nothing is assigned', async () => {
    const home = await fleet(['ana', 'bo']);
    const goal = await addGoal(home, ['ship the docs']);
    const task = await assign(home, [
      'ana',
      '--goal',
      goal,
      '--task',
      'write',
      '--done-when',
      'written',
    ]);
    const run = await liveRun(home, 'person:ana', { task });
    const checked = checkReport({
      status: 'done',
      summary: 'wrote it',
      outputs: 'none',
      unsure: 'none',
      next: 'bo should review it, then publish it',
    });
    if (!checked.ok) throw new Error(checked.problems.join('; '));
    await withCore(home, async (ledger) => {
      const before = await ledger.history({ type: INBOX_EVENTS.item });
      await recordReport(ledger, run.identity, checked.report, 'command');
      const row = (await ledger.run(run.run))!;
      const state = await endTask(ledger, row, 'report', {
        report: { status: 'done', outputs: [] },
        interruptionsInARow: 0,
      });
      await ledger.endRun(run.run, { reason: 'report', ...(state ? { task: state } : {}) });
      expect((await ledger.task(task))?.state).toBe('done');
      // Nothing chose bo's next step: no new task, and bo was told nothing.
      expect((await ledger.tasks()).map((one) => one.id)).toEqual([task]);
      const items = (await ledger.history({ type: INBOX_EVENTS.item })).slice(before.length);
      expect(items.map((item) => (item.body as { to: string }).to)).not.toContain('person:bo');
      expect(items.map((item) => (item.body as { to: string }).to)).toContain('you');
    });
  });
});

describe('fleets (FR-14.09)', () => {
  it('a reviewer and two coders created in one go can assign work and message each other at once', async () => {
    const home = await fleet(['reviewer', 'coder-a', 'coder-b']);
    const goal = await addGoal(home, ['ship the feature']);
    const coder = await liveRun(home, 'person:coder-a');
    const review = await assign(
      home,
      ['reviewer', '--goal', goal, '--task', 'review my change', '--done-when', 'reviewed'],
      coder.env,
    );
    const reviewer = await liveRun(home, 'person:reviewer', { task: review });
    await ok(home, ['message', 'coder-b', 'the tests fail on Windows'], reviewer.env);
    const fix = await assign(
      home,
      ['coder-b', '--goal', goal, '--task', 'fix the tests', '--done-when', 'green'],
      reviewer.env,
    );
    await withCore(home, async (ledger) => {
      expect(await ledger.task(review)).toMatchObject({
        owner: 'person:reviewer',
        assigner: 'person:coder-a',
      });
      expect(await ledger.task(fix)).toMatchObject({
        owner: 'person:coder-b',
        assigner: 'person:reviewer',
      });
      const messages = (await ledger.history({ type: INBOX_EVENTS.message })).map(
        (row) => row.body as { from: string; to: string },
      );
      expect(messages).toContainEqual(
        expect.objectContaining({ from: 'person:reviewer', to: 'person:coder-b' }),
      );
    });
  });
});

/** The production dependencies, followed recursively, each with its folder (as Node finds them). */
function productionTree(): Map<string, string> {
  const found = new Map<string, string>();
  const find = (name: string, from: string): string | undefined => {
    for (let dir = from; ; dir = path.dirname(dir)) {
      const candidate = path.join(dir, 'node_modules', ...name.split('/'));
      if (existsSync(path.join(candidate, 'package.json'))) return candidate;
      if (path.dirname(dir) === dir) return undefined;
    }
  };
  const visit = (dir: string): void => {
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      const at = find(name, dir);
      if (!at || found.has(at)) continue;
      found.set(at, name);
      visit(at);
    }
  };
  visit(REPO_DIR);
  return found;
}

describe('the license (NFR-13, ADR-0007)', () => {
  it('the package carries LICENSE (Apache-2.0) and NOTICE, and says so in package.json', () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')) as {
      name: string;
      license: string;
      files: string[];
    };
    expect(pkg.name).toBe(PACKAGE_NAME);
    expect(pkg.license).toBe('Apache-2.0');
    expect(pkg.files).toEqual(expect.arrayContaining(['LICENSE', 'NOTICE']));
    const license = readFileSync(path.join(REPO_DIR, 'LICENSE'), 'utf8');
    expect(license).toMatch(/^\s*Apache License\s+Version 2\.0, January 2004/);
    expect(license).toContain('END OF TERMS AND CONDITIONS');
    expect(readFileSync(path.join(REPO_DIR, 'NOTICE'), 'utf8')).toMatch(
      /Apache License, Version 2\.0/,
    );
  });

  it('every shipped dependency allows it and carries its own license file', () => {
    const allowed = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD']);
    const tree = productionTree();
    expect(tree.size).toBeGreaterThanOrEqual(5);
    // A package published without a license file (the terminal emulator's, P12 phase 1) passes
    // only when NOTICE names it and carries its license's text.
    const notice = readFileSync(path.join(REPO_DIR, 'NOTICE'), 'utf8');
    const carried = (name: string, license: string | undefined): boolean =>
      notice.includes(name) &&
      license === 'MIT' &&
      notice.includes('Permission is hereby granted, free of charge');
    const problems: string[] = [];
    for (const [dir, name] of tree) {
      const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
        license?: string;
      };
      if (!pkg.license || !allowed.has(pkg.license))
        problems.push(`${name}: ${pkg.license ?? 'none'}`);
      if (
        !readdirSync(dir).some((file) => /^(LICEN[CS]E|COPYING)/i.test(file)) &&
        !carried(name, pkg.license)
      ) {
        problems.push(`${name}: no license file`);
      }
    }
    expect(problems).toEqual([]);
  });
});
