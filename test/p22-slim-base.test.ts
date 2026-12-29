// P22 "Tests, later" (docs/plans/P22-slim-base.md): per adapter, each tool level's arguments and the
// base's delivery; `trim()` per adapter; the slim prompt holds the report block; a no-tools run
// reports from its text in one turn; a tool that can't trim says so on `assign` and in
// `run.started`; `stats --tokens` shows the input / cached / output split.
//
// Not covered: the "Measured at the end" runs (a real Haiku step at `none` on the slim base costs
// under 10k tokens) need real model calls; they are recorded in the plan's Results.
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import * as v from 'valibot';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TOOL_LEVELS,
  TrimSchema,
  type RunSpec,
  type ToolLevel,
  type TurnCommand,
} from '../src/adapters/contract.js';
import { dispatch, type DispatchDeps } from '../src/daemon/dispatch.js';
import { ModHost } from '../src/host/client.js';
import { QUOTA_EVENTS, WORK_EVENTS, type Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import * as antigravity from '../src/parts/adapters/antigravity/index.js';
import * as claude from '../src/parts/adapters/claude-code/index.js';
import * as codex from '../src/parts/adapters/codex/index.js';
import * as opencode from '../src/parts/adapters/opencode/index.js';
import { LABELS, REPORT_USAGE, STATUSES } from '../src/reports/report.js';
import {
  askedOf,
  hasShell,
  reportLines,
  slimPrompt,
  toolLevelOf,
  trimNotes,
  usedOf,
  wantedOf,
} from '../src/runs/slim.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { core, fleet, addGoal, assign, longTaskId, ok, withCore } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { cli, folder } from './work-helpers.js';

const RUN: RunSpec = {
  run: 'r1',
  task: '01930000-0000-7000-8000-000000000001',
  kind: 'task',
  lane: 'tool/model',
  model: 'model-x',
  dir: '/fleet/runs/t1',
  cwd: '/fleet/runs/t1/work',
  context: '/fleet/runs/t1/context.md',
  contextText: 'CONTEXT TEXT\n',
  prompt: 'Do the thing.',
  uuid: '3f2b8c1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f',
  turn: 1,
  platform: 'linux',
};

const SLIM = 'SLIM BASE TEXT, then the context.';
const slim = (extra: Partial<RunSpec> = {}): RunSpec => ({
  ...RUN,
  base: 'slim',
  baseText: SLIM,
  ...extra,
});
const BELOW_FULL = TOOL_LEVELS.filter((level) => level !== 'full');

/** The value after `flag`, or undefined. */
const valueOf = (args: readonly string[], flag: string): string | undefined => {
  const at = args.indexOf(flag);
  return at < 0 ? undefined : args[at + 1];
};
const fileOf = (command: TurnCommand, name: string) =>
  command.files?.find((file) => file.path === name);

// ---------------------------------------------------------------------------------------------
// trim() per adapter
// ---------------------------------------------------------------------------------------------

describe('trim() per adapter (P22, ADR-0017)', () => {
  it('Claude Code trims its base and its tools exactly', () => {
    expect(v.parse(TrimSchema, claude.trim())).toEqual({ base: true, tools: 'exact' });
  });

  it('Codex trims its base, and its tools only coarsely; on Windows edit and shell have every tool', () => {
    expect(v.parse(TrimSchema, codex.trim('linux'))).toEqual({ base: true, tools: 'coarse' });
    expect(v.parse(TrimSchema, codex.trim('darwin'))).toEqual({ base: true, tools: 'coarse' });
    expect(v.parse(TrimSchema, codex.trim('win32'))).toEqual({
      base: true,
      tools: 'coarse',
      allTools: ['edit', 'shell'],
    });
  });

  it('OpenCode trims its tools exactly, not its base (P50)', () => {
    expect(v.parse(TrimSchema, opencode.trim())).toEqual({ base: false, tools: 'exact' });
  });

  it('Antigravity trims its base and tools exactly, but not its base at `full`', () => {
    expect(v.parse(TrimSchema, antigravity.trim())).toEqual({
      base: true,
      lists: false,
      tools: 'exact',
      baseAtFull: false,
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------------------------

describe("Claude Code's tool levels and base (P22 per-tool table)", () => {
  const TOOLS: Record<ToolLevel, string | undefined> = {
    none: '',
    read: 'Read,Glob,Grep',
    edit: 'Read,Glob,Grep,Edit,Write',
    // eslint-disable-next-line no-restricted-syntax -- the "shell" tool level (P22), not a spawn option
    shell: 'Read,Glob,Grep,Edit,Write,Bash',
    full: undefined,
  };

  for (const level of TOOL_LEVELS) {
    it(`--tools for ${level}: ${TOOLS[level] === undefined ? 'no flag' : JSON.stringify(TOOLS[level])}, on a start and on a resume`, () => {
      const run = { ...RUN, tools: level };
      for (const turn of [claude.startCommand(run), claude.resumeCommand(run, 's1', 'go on')]) {
        const at = turn.args.indexOf('--tools');
        if (TOOLS[level] === undefined) expect(at, 'no --tools at full').toBe(-1);
        else expect(turn.args[at + 1]).toBe(TOOLS[level]);
      }
    });
  }

  it('no level set is `full`: no --tools flag', () => {
    expect(claude.startCommand(RUN).args).not.toContain('--tools');
  });

  it('keeps the tool servers at every level: --mcp-config and the strict flag are still passed', () => {
    for (const level of TOOL_LEVELS) {
      const { args } = claude.startCommand({ ...RUN, tools: level });
      expect(args).toContain('--strict-mcp-config');
      expect(args).toContain('--mcp-config');
    }
  });

  it('slim: --system-prompt-file in place of --append-system-prompt-file, with the file in the task folder', () => {
    const turn = claude.startCommand(slim({ tools: 'none' }));
    expect(turn.args).not.toContain('--append-system-prompt-file');
    expect(valueOf(turn.args, '--system-prompt-file')).toBe('/fleet/runs/t1/claude/system.md');
    expect(fileOf(turn, 'claude/system.md')?.content).toBe(SLIM);
    // The prompt still goes on stdin, never in argv.
    expect(turn.stdin).toContain(RUN.prompt);
    // A resume writes it again, so the session keeps its base.
    const resume = claude.resumeCommand(slim({ tools: 'none' }), 's1', 'go on');
    expect(valueOf(resume.args, '--system-prompt-file')).toBe('/fleet/runs/t1/claude/system.md');
    expect(fileOf(resume, 'claude/system.md')?.content).toBe(SLIM);
  });

  it("full base: the context is appended to the tool's own prompt, and no system file is written", () => {
    for (const level of ['none', 'edit', 'full'] as const) {
      const turn = claude.startCommand({ ...RUN, tools: level, base: 'full' });
      expect(valueOf(turn.args, '--append-system-prompt-file')).toBe(RUN.context);
      expect(turn.args).not.toContain('--system-prompt-file');
      expect(fileOf(turn, 'claude/system.md')).toBeUndefined();
    }
  });

  it("asks for slim with no text: keeps the tool's own base", () => {
    const turn = claude.startCommand({ ...RUN, base: 'slim' });
    expect(turn.args).toContain('--append-system-prompt-file');
    expect(turn.args).not.toContain('--system-prompt-file');
  });
});

// ---------------------------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------------------------

describe("Codex's tool levels and base (P22 per-tool table)", () => {
  const SANDBOX: Partial<Record<ToolLevel, string>> = {
    none: 'read-only',
    read: 'read-only',
    edit: 'workspace-write',
    // eslint-disable-next-line no-restricted-syntax -- the "shell" tool level (P22), not a spawn option
    shell: 'workspace-write',
  };

  for (const level of BELOW_FULL) {
    it(`${level}: -s ${SANDBOX[level]} and approvals never (start), the sandbox as -c on a resume`, () => {
      const run = { ...RUN, tools: level, platform: 'linux' };
      const start = codex.startCommand(run).args;
      expect(valueOf(start, '-s')).toBe(SANDBOX[level]);
      expect(start).not.toContain('--dangerously-bypass-approvals-and-sandbox');
      expect(start).toContain('approval_policy="never"');
      const resume = codex.resumeCommand(run, 's1', 'go on').args;
      expect(resume).not.toContain('-s');
      expect(resume).toContain(`sandbox_mode="${SANDBOX[level]}"`);
      expect(resume).toContain('approval_policy="never"');
    });
  }

  it('full (or no level) keeps "don\'t ask": the bypass flag and no sandbox flag', () => {
    for (const run of [{ ...RUN, tools: 'full' as const }, RUN]) {
      const args = codex.startCommand(run).args;
      expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
      expect(args).not.toContain('-s');
    }
  });

  it('on Windows a level that writes runs without the sandbox (workspace-write left it unable to write)', () => {
    for (const level of ['edit', 'shell'] as const) {
      const args = codex.startCommand({ ...RUN, tools: level, platform: 'win32' }).args;
      expect(args, level).toContain('--dangerously-bypass-approvals-and-sandbox');
      expect(args, level).not.toContain('-s');
    }
    // A level that only reads keeps its sandbox there.
    const none = codex.startCommand({ ...RUN, tools: 'none', platform: 'win32' }).args;
    expect(valueOf(none, '-s')).toBe('read-only');
  });

  it('uses no tool-off key but the one for its question tools, whatever the level', () => {
    for (const level of TOOL_LEVELS) {
      const { args } = codex.startCommand({ ...RUN, tools: level });
      expect(args.filter((arg) => /tools\.|features\./.test(arg))).toEqual([
        'tools.experimental_request_user_input.enabled=false',
      ]);
    }
  });

  it('slim: -c model_instructions_file=<file> with the file in the task folder, and only the prompt on stdin', () => {
    const turn = codex.startCommand(slim({ tools: 'none' }));
    expect(turn.args).toContain('model_instructions_file="/fleet/runs/t1/codex/base.md"');
    expect(turn.args.join(' ')).not.toContain('base_instructions');
    // The base, then how a question is asked in a background run.
    const content = new RegExp(`^${SLIM}\\nNobody reads a message .*\\n$`);
    expect(fileOf(turn, 'codex/base.md')?.content).toMatch(content);
    // The context is already in `baseText`, so it doesn't lead the first message again.
    expect(turn.stdin).toBe(RUN.prompt);
    const resume = codex.resumeCommand(slim({ tools: 'none' }), 's1', 'go on');
    expect(resume.args).toContain('model_instructions_file="/fleet/runs/t1/codex/base.md"');
    expect(fileOf(resume, 'codex/base.md')?.content).toMatch(content);
  });

  it('slim on Windows escapes the path of the base file as TOML', () => {
    const turn = codex.startCommand(slim({ platform: 'win32', dir: 'C:\\fleet\\runs\\t1' }));
    expect(turn.args).toContain(
      'model_instructions_file="C:\\\\fleet\\\\runs\\\\t1\\\\codex\\\\base.md"',
    );
  });

  it('full base: no instructions file, and the context leads the first message as before', () => {
    const turn = codex.startCommand({ ...RUN, tools: 'edit', base: 'full' });
    expect(turn.args.join(' ')).not.toContain('model_instructions_file');
    expect(turn.files ?? []).toEqual([]);
    expect(turn.stdin.startsWith('CONTEXT TEXT\n\nNobody reads a message ')).toBe(true);
    expect(turn.stdin.endsWith(`\n\n${RUN.prompt}`)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// OpenCode
// ---------------------------------------------------------------------------------------------

describe('OpenCode takes tool levels through its permission block, never a base (P50)', () => {
  const denied = (level: (typeof TOOL_LEVELS)[number] | undefined): string[] => {
    const turn = opencode.startCommand(level === undefined ? RUN : { ...RUN, tools: level });
    const config = JSON.parse(turn.files![0]!.content) as { permission: Record<string, string> };
    return Object.keys(config.permission)
      .filter((key) => config.permission[key] === 'deny' && !/^web/.test(key))
      .sort();
  };

  it('gives the same command whatever base is asked, and denies actions by level', () => {
    for (const level of TOOL_LEVELS) {
      const plain = opencode.startCommand({ ...RUN, tools: level });
      for (const base of ['slim', 'full'] as const) {
        const turn = opencode.startCommand({ ...RUN, tools: level, base, baseText: SLIM });
        expect(turn.args, `${level}/${base}`).toEqual(plain.args);
        expect(turn.files, `${level}/${base}`).toEqual(plain.files);
        expect(turn.stdin).toBe(plain.stdin);
      }
    }
    // Its base is its own with the context as `instructions`; the slim text is never delivered.
    const plain = opencode.startCommand(RUN);
    const config = JSON.parse(plain.files![0]!.content) as { instructions: string[] };
    expect(config.instructions).toEqual([RUN.context]);
    expect(JSON.stringify(opencode.startCommand(slim({ tools: 'none' })))).not.toContain(SLIM);
    // The level denies `bash` below shell, `edit` below edit, and the read tools at none.
    expect(denied(undefined)).toEqual([]);
    expect(denied('full')).toEqual([]);
    expect(denied('shell')).toEqual([]);
    expect(denied('edit')).toEqual(['bash']);
    expect(denied('read')).toEqual(['bash', 'edit']);
    expect(denied('none')).toEqual(['bash', 'edit', 'glob', 'grep', 'list', 'read']);
  });
});

// ---------------------------------------------------------------------------------------------
// Antigravity
// ---------------------------------------------------------------------------------------------

describe("Antigravity's agent file per level and base (P22 per-tool table)", () => {
  const AGENT_PATH = /^home\/\.gemini\/config\/agents\/[a-z-]+\.md$/;
  const TOOL_LIST: Partial<Record<ToolLevel, string>> = {
    none: '[]',
    read: '[read_file]',
    edit: '[read_file, edit_file, write_file]',
    // eslint-disable-next-line no-restricted-syntax -- the "shell" tool level (P22), not a spawn option
    shell: '[read_file, edit_file, write_file, run_command]',
  };

  const agentFile = (turn: TurnCommand) => turn.files!.find((file) => AGENT_PATH.test(file.path));
  const frontmatter = (content: string, key: string): string | undefined =>
    new RegExp(`^${key}: (.*)$`, 'm').exec(content)?.[1];

  for (const level of BELOW_FULL) {
    it(`slim at ${level}: a custom agent with tools ${TOOL_LIST[level]}, excluding the default components, the base as its body`, () => {
      const turn = antigravity.startCommand(slim({ tools: level }));
      const file = agentFile(turn)!;
      expect(file, 'an agent file').toBeDefined();
      expect(frontmatter(file.content, 'tools')).toBe(TOOL_LIST[level]);
      expect(frontmatter(file.content, 'excludeDefaultComponents')).toBe('true');
      // Both `name` and `description` are required, or agy skips the file.
      expect(frontmatter(file.content, 'name')).toBeTruthy();
      expect(frontmatter(file.content, 'description')).toBeTruthy();
      expect(file.content).toContain(SLIM);
      // The agent is named in the flags, with slash commands off.
      const name = frontmatter(file.content, 'name');
      expect(valueOf(turn.args, '--agent')).toBe(name);
      expect(turn.args).toContain('--disable-slash-commands');
      // With excludeDefaultComponents the home's GEMINI.md doesn't load, so it isn't written.
      expect(turn.files!.some((one) => one.path === 'home/.gemini/GEMINI.md')).toBe(false);
    });
  }

  it('uses only tool names agy knows (an unknown name hangs it)', () => {
    const known = new Set(['read_file', 'edit_file', 'write_file', 'run_command']);
    for (const level of BELOW_FULL) {
      const file = agentFile(antigravity.startCommand(slim({ tools: level })))!;
      const list = /^tools: \[(.*)\]$/m.exec(file.content)![1]!;
      for (const name of list
        .split(',')
        .map((one) => one.trim())
        .filter(Boolean)) {
        expect(known.has(name), name).toBe(true);
      }
    }
  });

  it('a resume takes the agent flags and file too', () => {
    const turn = antigravity.resumeCommand(slim({ tools: 'read' }), 'conv-1', 'go on');
    expect(turn.args).toContain('--agent');
    expect(valueOf(turn.args, '--conversation')).toBe('conv-1');
    expect(agentFile(turn)).toBeDefined();
  });

  it('full base below full: the context stays in GEMINI.md and the agent file only narrows the tools', () => {
    for (const level of ['read', 'edit', 'shell'] as const) {
      const turn = antigravity.startCommand({ ...RUN, tools: level, base: 'full' });
      const file = agentFile(turn)!;
      expect(frontmatter(file.content, 'excludeDefaultComponents')).toBe('false');
      expect(frontmatter(file.content, 'tools')).toBe(TOOL_LIST[level]);
      expect(fileOf(turn, 'home/.gemini/GEMINI.md')?.content).toBe(RUN.contextText);
      expect(file.content).not.toContain(RUN.contextText.trim());
    }
  });

  it('full base at none: excludes the default components so the tools drop, and the body carries the context', () => {
    const turn = antigravity.startCommand({ ...RUN, tools: 'none', base: 'full' });
    const file = agentFile(turn)!;
    expect(frontmatter(file.content, 'excludeDefaultComponents')).toBe('true');
    expect(frontmatter(file.content, 'tools')).toBe('[]');
    expect(file.content).toContain(RUN.contextText.trim());
    expect(turn.files!.some((one) => one.path === 'home/.gemini/GEMINI.md')).toBe(false);
  });

  it('full tools: no agent file and no agent flag, the context in GEMINI.md as before', () => {
    for (const run of [
      RUN,
      { ...RUN, tools: 'full' as const },
      { ...RUN, tools: 'full' as const, base: 'full' as const },
    ]) {
      const turn = antigravity.startCommand(run);
      expect(agentFile(turn)).toBeUndefined();
      expect(turn.args).not.toContain('--agent');
      expect(turn.args).not.toContain('--disable-slash-commands');
      expect(fileOf(turn, 'home/.gemini/GEMINI.md')?.content).toBe(RUN.contextText);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The slim prompt and the report lines
// ---------------------------------------------------------------------------------------------

describe('the slim prompt holds the report block (P22, FR-10.07)', () => {
  it('names the five labelled fields, once, last, with the statuses', () => {
    expect(LABELS).toHaveLength(5);
    for (const level of TOOL_LEVELS) {
      const text = slimPrompt(level);
      for (const label of LABELS) expect(text, `${level}: ${label}`).toContain(`${label}:`);
      for (const status of STATUSES) expect(text).toContain(status);
      // The block is in the order the report has, one line each.
      const at = LABELS.map((label) => text.indexOf(`\n${label}: <`));
      expect(
        at.every((one) => one >= 0),
        level,
      ).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
    }
  });

  it('names `antctl report` only where there is a shell', () => {
    for (const level of TOOL_LEVELS) {
      const has = slimPrompt(level).includes(REPORT_USAGE);
      expect(has, level).toBe(hasShell(level));
    }
    expect(hasShell('shell')).toBe(true);
    expect(hasShell('full')).toBe(true);
    expect(hasShell('edit')).toBe(false);
    expect(hasShell('none')).toBe(false);
  });

  it('is short: well under 400 words (R08 round 3 worker prompt, 259 words, plus the report block)', () => {
    for (const level of TOOL_LEVELS) {
      expect(slimPrompt(level).split(/\s+/).length, level).toBeLessThan(400);
    }
  });

  it('every first prompt ends with report instructions: the block on the full base, a one-line reminder on the slim one', () => {
    for (const level of TOOL_LEVELS) {
      const full = reportLines(level, false).join('\n');
      for (const label of LABELS) expect(full, `${level}: ${label}`).toContain(`${label}:`);
      expect(full.includes(REPORT_USAGE), level).toBe(hasShell(level));
      const short = reportLines(level, true);
      expect(short).toHaveLength(1);
      expect(short[0]).toContain(LABELS[0]);
    }
  });
});

describe('the defaults, levels and what the tool honours (P22 "Settled by this plan")', () => {
  it('names the levels, and refuses another with the list', () => {
    for (const level of TOOL_LEVELS) expect(toolLevelOf(level)).toBe(level);
    expect(() => toolLevelOf('all')).toThrow(/isn't a tool level/);
  });

  it('a list of tools is the smallest level that covers it, and one no level covers is refused', () => {
    expect(askedOf({ tools: 'Read,Grep' })).toEqual({ tools: 'read' });
    expect(askedOf({ tools: ['Read', 'Edit'] })).toEqual({ tools: 'edit' });
    expect(askedOf({ tools: 'Bash,Read' })).toEqual({ tools: 'shell' });
    expect(askedOf({})).toEqual({});
    expect(() => askedOf({ tools: 'Read,WebFetch' })).toThrow(/no tool level/);
  });

  it('defaults to `full` with the full base; slim at every level but full; the task beats its person beats the settings', () => {
    expect(wantedOf({}, undefined, 'full')).toEqual({ tools: 'full', base: 'full' });
    for (const level of BELOW_FULL) {
      expect(wantedOf({}, undefined, level)).toEqual({ tools: level, base: 'slim' });
    }
    expect(wantedOf({}, 'read', 'full')).toMatchObject({ tools: 'read', base: 'slim' });
    expect(wantedOf({ tools: 'none' }, 'read', 'full')).toMatchObject({ tools: 'none' });
    // `--base full` keeps the tool's own base at any level; a file is the slim prompt's place.
    expect(wantedOf({ tools: 'none', base: 'full' }, undefined, 'full').base).toBe('full');
    expect(wantedOf({ tools: 'full', base: 'slim' }, undefined, 'full').base).toBe('slim');
    expect(
      wantedOf({ tools: 'edit', base: 'file', baseFile: '/x/base.md' }, undefined, 'full'),
    ).toEqual({
      tools: 'edit',
      base: 'slim',
      baseFile: '/x/base.md',
    });
  });

  it("a tool that can't trim gets everything, and is recorded as not honoured", () => {
    expect(usedOf({ tools: 'none', base: 'slim' }, { base: false, tools: 'none' })).toEqual({
      tools: 'full',
      base: 'full',
      honoured: { base: false, tools: false },
    });
    expect(usedOf({ tools: 'none', base: 'slim' }, { base: true, tools: 'exact' })).toEqual({
      tools: 'none',
      base: 'slim',
      honoured: { base: true, tools: true },
    });
    // Antigravity: slim only below full.
    expect(
      usedOf({ tools: 'full', base: 'slim' }, { base: true, tools: 'exact', baseAtFull: false })
        .honoured,
    ).toEqual({ base: false, tools: true });
    // Codex on Windows: edit runs with every tool, so it isn't honoured.
    expect(
      usedOf(
        { tools: 'edit', base: 'slim' },
        { base: true, tools: 'coarse', allTools: ['edit', 'shell'] },
      ).honoured,
    ).toEqual({ base: true, tools: false });
  });

  it("says what a tool can't do, one line each, and nothing when it can", () => {
    const wanted = { tools: 'none' as const, base: 'slim' as const };
    expect(trimNotes('opencode', wanted, { base: false, tools: 'exact' })).toEqual([
      "OpenCode can't trim its base; this task runs with its own base",
    ]);
    expect(trimNotes('claude-code', wanted, { base: true, tools: 'exact' })).toEqual([]);
    expect(trimNotes('mytool', wanted, { base: false, tools: 'exact' })).toEqual([
      "mytool can't trim its base; this task runs with its own base",
    ]);
    expect(
      trimNotes('codex', { tools: 'read', base: 'slim' }, { base: true, tools: 'coarse' }),
    ).toEqual([expect.stringContaining('only by sandbox')]);
    expect(
      trimNotes('opencode', { tools: 'full', base: 'full' }, { base: false, tools: 'none' }),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Through assign, the dispatcher and the fake tool
// ---------------------------------------------------------------------------------------------

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const one of open.splice(0).reverse()) await one.close();
});

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 20_000, startTimeoutMs: 10_000 },
};

/** A folder with the fake tool, optionally an adapter that can trim, and its lanes marked installed. */
async function withFake(canTrim: boolean) {
  const home = await folder();
  const { sessions } = addFakeTool(home);
  if (canTrim) {
    // The fake adapter grows a `trim()` like Claude Code's: the base and tools exactly.
    appendFileSync(
      path.join(home, 'adapters', 'fake', 'index.js'),
      "\nexport function trim() { return { base: true, tools: 'exact' }; }\n",
    );
  }
  const ledger = await core(home);
  open.push({ close: () => ledger.close() });
  await ledger.setLaneStates(FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true })));
  return { home, ledger, sessions };
}

/** Starts the queued tasks for real, with the fake tool, and waits for the runs to end. */
async function runQueued(home: string, ledger: Ledger): Promise<void> {
  const host = new ModHost({ env: { ...process.env } });
  const pipe = await PipeServer.start({ ledger });
  open.push({
    close: async () => {
      await pipe.stop();
      await host.stop();
    },
  });
  const deps: DispatchDeps = {
    home,
    homedir: homedir(),
    env: process.env,
    settings: SETTINGS,
    ledger,
    host,
    receiver: pipe,
    loader: new PartsLoader({ home }),
  };
  const result = await dispatch(deps);
  await Promise.all(result.done);
}

/** Every prompt the fake tool was given, first turn first. */
function promptsOf(sessions: string): { resumed: boolean; input: string }[] {
  const dir = path.join(path.dirname(sessions), 'fake-inputs');
  return readdirSync(dir).flatMap((name) =>
    readFileSync(path.join(dir, name), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { resumed: boolean; input: string }),
  );
}

const BARE = ['--bare', '--lane', 'fake/print-report', '--task', 'say hi', '--done-when', 'done'];

describe('a tool that can\'t trim says so on assign and in run.started (P22 "honoured")', () => {
  it('assign warns, stores the asked level and base with the task, and still queues it', async () => {
    const { home, ledger } = await withFake(false);
    const made = await cli(home, ['assign', ...BARE, '--tools', 'none']);
    expect(made.code, made.stderr).toBe(0);
    // The adapter has no trim(): nothing can be trimmed. Notes, never a refusal.
    expect(made.stderr).toMatch(/can't trim its base; this task runs with its own base/);
    // Its tools are worded where the level is said (P50): the level used, and what was asked.
    expect(made.stdout).toMatch(/asked: none; .*can't limit its tools/);
    const id = await longTaskId(home, made.stdout);
    const created = (await ledger.history({ type: WORK_EVENTS.taskCreated })).find(
      (row) => (row.body as { task?: string }).task === id,
    );
    expect(created?.body).toMatchObject({ tools: 'none' });
    expect((await ledger.task(id))?.state).toBe('queued');
  });

  it('warns for `--base slim` alone, and not at all for the defaults (full tools, full base)', async () => {
    const { home } = await withFake(false);
    const slimOnly = await cli(home, ['assign', ...BARE, '--base', 'slim']);
    expect(slimOnly.stderr).toMatch(/can't trim its base/);
    const plain = await cli(home, ['assign', ...BARE]);
    expect(plain.code, plain.stderr).toBe(0);
    expect(plain.stderr).not.toMatch(/can't trim/);
  });

  it("refuses a level that isn't one, and a `--base` that is neither slim, full nor a readable file", async () => {
    const { home } = await withFake(false);
    const level = await cli(home, ['assign', ...BARE, '--tools', 'everything']);
    expect(level.code).not.toBe(0);
    expect(level.stderr).toMatch(/isn't a tool level/);
    const base = await cli(home, ['assign', ...BARE, '--base', path.join(tempDir(), 'missing.md')]);
    expect(base.code).not.toBe(0);
    expect(base.stderr).toMatch(
      /--base .* is neither slim nor full nor a file|can't be read|readable/,
    );
  });

  it('the run.started row records what ran and `honoured: { base: false, tools: false }`', async () => {
    const { home, ledger, sessions } = await withFake(false);
    const made = await cli(home, ['assign', ...BARE, '--tools', 'none']);
    const id = await longTaskId(home, made.stdout);
    await runQueued(home, ledger);
    const [started] = await ledger.history({ type: WORK_EVENTS.runStarted });
    expect(started?.body).toMatchObject({
      task: id,
      tools: 'full',
      base: 'full',
      honoured: { base: false, tools: false },
    });
    // The tool had all its tools and its own base, so the prompt says it all at once.
    expect(promptsOf(sessions)[0]?.input).toContain(`${LABELS[0]}: <`);
  });

  it('an adapter that can trim: honoured true, and the level and slim base are what the run used', async () => {
    const { home, ledger } = await withFake(true);
    const made = await cli(home, ['assign', ...BARE, '--tools', 'none']);
    expect(made.stderr).not.toMatch(/can't trim/);
    await runQueued(home, ledger);
    const [started] = await ledger.history({ type: WORK_EVENTS.runStarted });
    expect(started?.body).toMatchObject({
      tools: 'none',
      base: 'slim',
      honoured: { base: true, tools: true },
    });
  });
});

describe('a no-tools run reports from its text, in one turn (P22 "Every run reported in its first turn")', () => {
  it("ends `report` after one turn with the task done, the report read from the reply's last block", async () => {
    const { home, ledger } = await withFake(true);
    const made = await cli(home, ['assign', ...BARE, '--tools', 'none']);
    const id = await longTaskId(home, made.stdout);
    await runQueued(home, ledger);
    const [ended] = await ledger.history({ type: WORK_EVENTS.runEnded });
    expect(ended?.body).toMatchObject({ reason: 'report', task: id });
    const [run] = await ledger.runs(id);
    expect(await ledger.runTurns(run!.id)).toMatchObject({ turns: 1 });
    expect((await ledger.task(id))?.state).toBe('done');
    const [report] = await ledger.history({ type: WORK_EVENTS.report });
    expect(report?.body).toMatchObject({ via: 'output', status: 'done' });
  });

  it('the first prompt ends with the report instructions: a one-line reminder on the slim base, the block on the full one', async () => {
    const slimmed = await withFake(true);
    await cli(slimmed.home, ['assign', ...BARE, '--tools', 'none']);
    await runQueued(slimmed.home, slimmed.ledger);
    const [first] = promptsOf(slimmed.sessions);
    expect(first!.resumed).toBe(false);
    expect(first!.input).toContain('say hi');
    expect(first!.input.trimEnd().split('\n').at(-1)).toContain('report block');
    expect(first!.input).not.toContain(`${LABELS[0]}: <`);

    const fulled = await withFake(true);
    await cli(fulled.home, ['assign', ...BARE, '--tools', 'none', '--base', 'full']);
    await runQueued(fulled.home, fulled.ledger);
    const [again] = promptsOf(fulled.sessions);
    for (const label of LABELS) expect(again!.input).toContain(`${label}: <`);
    // No shell at `none`: the command isn't offered.
    expect(again!.input).not.toContain(REPORT_USAGE);
  });

  it('at `shell` the first prompt also offers the report command', async () => {
    const f = await withFake(true);
    await cli(f.home, ['assign', ...BARE, '--tools', 'shell', '--base', 'full']);
    await runQueued(f.home, f.ledger);
    expect(promptsOf(f.sessions)[0]?.input).toContain(REPORT_USAGE);
  });

  it('a `--base <file>` run gets the whole block in its first prompt, since a file may not hold it', async () => {
    const f = await withFake(true);
    const file = path.join(tempDir(), 'base.md');
    writeFileSync(file, 'My own short base.\n');
    await cli(f.home, ['assign', ...BARE, '--tools', 'read', '--base', file]);
    await runQueued(f.home, f.ledger);
    const [first] = promptsOf(f.sessions);
    for (const label of LABELS) expect(first!.input).toContain(`${label}: <`);
  });
});

// ---------------------------------------------------------------------------------------------
// stats --tokens
// ---------------------------------------------------------------------------------------------

describe('stats --tokens splits tokens into input, cached and output (P22 token split)', () => {
  it('sums input and cache writes, cache reads, and output with thinking, per lane, in text and JSON', async () => {
    const home = await fleet(['ana']);
    const goal = await addGoal(home, ['ship it']);
    const task = await assign(home, ['ana', '--goal', goal, '--task', 'go', '--done-when', 'gone']);
    await withCore(home, async (ledger) => {
      const started = await ledger.startRun({
        lane: 'claude-code/haiku',
        kind: 'task',
        why: 'test',
        effort: 'low',
        agent: 'person:ana',
        task,
      });
      await ledger.append({
        type: QUOTA_EVENTS.usage,
        body: {
          run: started.id,
          task,
          goal,
          lane: 'claude-code/haiku',
          pool: 'claude-plan',
          unit: 'tokens',
          source: 'reported',
          amounts: {
            input: 1_000,
            cache_creation_input_tokens: 200,
            cache_read_input_tokens: 5_000,
            output: 300,
            thinking: 50,
          },
        },
      });
      await ledger.endRun(started.id, { reason: 'finished' });
    });
    // Tokens are behind --full; the default is money per model (P30 point 5).
    const text = await ok(home, ['stats', '--tokens', '--full']);
    expect(text).toMatch(/\binput\b.*\bcached\b.*\boutput\b/);
    // The tokens people read: input 1,000 + output 300, without cache reads (FR-13.22). The split:
    // input 1,000 + 200 cache writes; cached 5,000; output 300 + 50.
    expect(text).toMatch(/claude-code\/haiku\s+1\s+1\.3k\s+1,300\s+-\s+1,200\s+5,000\s+350\b/);
    const json = JSON.parse(await ok(home, ['stats', '--tokens', '--full', '--json'])) as {
      lanes: { key: string; input: number; cached: number; output: number; reported: number }[];
    };
    const lane = json.lanes.find((one) => one.key === 'claude-code/haiku')!;
    expect(lane).toMatchObject({ input: 1_200, cached: 5_000, output: 350 });
    // `reported` stays, for what reads it.
    expect(lane.reported).toBeGreaterThan(0);
  });
});
