// P04 phase 4: the four built-in adapters' run functions (ADR-0008, ADR-0017, ADR-0020, ADR-0021,
// ADR-0030; FR-08.12–FR-08.15, FR-08.17), tested on outputs recorded from the real tools in the P02
// trials (test/fixtures/runs/, user paths replaced). The limit errors weren't triggered in the
// trials; their fixtures follow the texts and codes the trials read from each tool.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AbilityConfigSchema,
  NO_RUN_NEEDS,
  LimitSchema,
  ParsedTurnSchema,
  PermissionFlagsSchema,
  ReportTextSchema,
  InteractiveCommandSchema,
  TestModelSchema,
  TurnCommandSchema,
  UsageSchema,
  UserFilesSchema,
  WindowSharesSchema,
  type AdapterModule,
  type AfterTurnInput,
  type RunSpec,
  type SessionRecordInput,
  type TurnOutput,
  ToolStepsSchema,
} from '../src/adapters/contract.js';
import { callChecked, ModHost } from '../src/host/client.js';
import { EFFORTS } from '../src/lanes/effort.js';
import { PartsLoader } from '../src/mods/loader.js';
import * as antigravity from '../src/parts/adapters/antigravity/index.js';
import * as claude from '../src/parts/adapters/claude-code/index.js';
import * as codex from '../src/parts/adapters/codex/index.js';
import * as opencode from '../src/parts/adapters/opencode/index.js';
import { REPO_DIR, tempDir } from './helpers.js';

const FIXTURES = path.join(REPO_DIR, 'test', 'fixtures', 'runs');
const fixture = (name: string): string => readFileSync(path.join(FIXTURES, name), 'utf8');

function out(stdout: string, extra: Partial<TurnOutput> = {}): TurnOutput {
  return { stdout, stderr: '', code: 0, signal: null, timedOut: false, ...extra };
}

const NONE: AfterTurnInput = { outputs: {}, files: [] };

const RUN: RunSpec = {
  run: 'r1',
  task: '01930000-0000-7000-8000-000000000001',
  kind: 'check',
  lane: 'tool/model',
  model: 'model-x',
  dir: 'C:\\fleet\\runs\\t1',
  cwd: 'C:\\fleet\\runs\\t1\\work',
  context: 'C:\\fleet\\runs\\t1\\context.md',
  contextText: 'You are on a check run.\n',
  prompt: 'Run the report command.',
  uuid: '3f2b8c1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f',
  turn: 1,
  platform: 'win32',
};

const ADAPTERS = { 'claude-code': claude, codex, opencode, antigravity };

/** True when `flags` appear in `args` in order, side by side. */
function holds(args: string[], flags: string[]): boolean {
  return args.some((_, i) => flags.every((flag, j) => args[i + j] === flag));
}

describe('every built-in adapter starts and resumes within the contract (FR-08.13, FR-08.14)', () => {
  it('puts its "don\'t ask" flags in every turn, and the prompt on stdin, never in argv', () => {
    for (const [name, adapter] of Object.entries(ADAPTERS)) {
      const flags = v.parse(PermissionFlagsSchema, adapter.permissionFlags());
      const start = v.parse(TurnCommandSchema, adapter.startCommand(RUN));
      const resume = v.parse(TurnCommandSchema, adapter.resumeCommand(RUN, 'sess-1', 'next'));
      expect(holds(start.args, flags), name).toBe(true);
      expect(holds(resume.args, flags), name).toBe(true);
      expect(start.stdin, name).toContain(RUN.prompt);
      expect(start.args.join(' '), name).not.toContain(RUN.prompt);
      expect(resume.stdin, name).toBe('next');
      expect(resume.args, name).toContain('sess-1');
      expect(
        v.parse(AbilityConfigSchema, (adapter as AdapterModule).abilityConfig(NO_RUN_NEEDS)),
        name,
      ).toMatchObject({ args: expect.any(Array) });
      v.parse(UserFilesSchema, adapter.userFiles());
    }
  });

  it('Claude Code: its own settings, no setting sources, the context file, the session chosen up front', () => {
    const start = claude.startCommand(RUN);
    expect(start.args).toEqual(
      expect.arrayContaining(['-p', '--output-format', 'stream-json', '--verbose', '--model']),
    );
    expect(
      start.args.slice(
        start.args.indexOf('--setting-sources'),
        +2 + start.args.indexOf('--setting-sources'),
      ),
    ).toEqual(['--setting-sources', '']);
    expect(start.args).toContain('--strict-mcp-config');
    expect(start.args.at(-2)).toBe('--session-id');
    expect(start.session).toBe(RUN.uuid);
    expect(start.args[start.args.indexOf('--append-system-prompt-file') + 1]).toBe(RUN.context);
    expect(start.files?.find((f) => f.path === 'claude/settings.json')?.content).toContain(
      '"autoMemoryEnabled":false',
    );
    expect(start.args).not.toContain('--system-prompt-snapshot');
    expect(claude.resumeCommand(RUN, RUN.uuid, 'm').args.slice(-2)).toEqual(['--resume', RUN.uuid]);
  });

  it('Codex: the session files a review asks to read are what the contract accepts', () => {
    const review = { ...RUN, session: 'thread-1', review: true } as unknown as typeof RUN;
    expect(v.safeParse(ToolStepsSchema, codex.afterTurn(review)).success).toBe(true);
  });

  it('Codex: none of your config, rules or skills; the context ahead of the prompt; resume by thread', () => {
    const start = codex.startCommand(RUN);
    expect(start.args.slice(0, 2)).toEqual(['exec', '--json']);
    for (const flag of ['--ignore-user-config', '--ignore-rules', '--skip-git-repo-check']) {
      expect(start.args).toContain(flag);
    }
    expect(start.args.at(-1)).toBe('-');
    expect(start.stdin.indexOf(RUN.contextText.trim())).toBe(0);
    const resume = codex.resumeCommand(RUN, 'thread-1', 'm').args;
    expect(resume.slice(0, 3)).toEqual(['exec', 'resume', '--json']);
    expect(resume.slice(-2)).toEqual(['thread-1', '-']);
    expect(resume).not.toContain('-C');
  });

  it("OpenCode: a private server, the task's config folder with the context, PWD, a ses id", () => {
    const start = opencode.startCommand(RUN);
    expect(start.args.slice(0, 2)).toEqual(['run', '--standalone']);
    expect(start.session).toMatch(/^ses_[0-9a-f]{32}$/);
    expect(start.env).toEqual({
      OPENCODE_CONFIG_DIR: 'C:\\fleet\\runs\\t1\\opencode',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      PWD: RUN.cwd,
    });
    // No abilities: no tool servers, and OpenCode's own web tools denied (P08 point 0.4).
    expect(JSON.parse(start.files![0]!.content)).toEqual({
      instructions: [RUN.context],
      mcp: {},
      permission: { webfetch: 'deny', websearch: 'deny' },
    });
  });

  it("Antigravity: the task's own home with the context as GEMINI.md, the updater off", () => {
    const start = antigravity.startCommand(RUN);
    expect(start.args).not.toContain('-p');
    expect(start.env).toEqual({
      USERPROFILE: 'C:\\fleet\\runs\\t1\\home',
      HOME: 'C:\\fleet\\runs\\t1\\home',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    });
    expect(start.files).toEqual([
      { path: 'home/.gemini/GEMINI.md', content: RUN.contextText },
      { path: 'home/.gemini/config/mcp_config.json', content: '{\n  "mcpServers": {}\n}\n' },
    ]);
    expect(antigravity.resumeCommand(RUN, 'conv-1', 'm').args.slice(-2)).toEqual([
      '--conversation',
      'conv-1',
    ]);
  });
});

describe("each turn gets the run's effort in the tool's setting (ADR-0017, FR-08.24)", () => {
  /** The argument after `flag` in a turn's arguments. */
  const after = (args: string[], flag: string): string | undefined =>
    args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;

  it('renders every level on start and resume, and nothing for a run without one', () => {
    for (const effort of EFFORTS) {
      const run = { ...RUN, effort };
      for (const turn of [claude.startCommand(run), claude.resumeCommand(run, 's', 'm')]) {
        expect(after(turn.args, '--effort')).toBe(effort);
        expect(after(turn.args, '--model')).toBe('model-x');
      }
      for (const turn of [codex.startCommand(run), codex.resumeCommand(run, 's', 'm')]) {
        expect(after(turn.args, '-m')).toBe('model-x');
        expect(turn.args).toContain(`model_reasoning_effort="${effort}"`);
        expect(turn.args[turn.args.indexOf(`model_reasoning_effort="${effort}"`) - 1]).toBe('-c');
      }
      const routed = { ...run, model: 'opencode/some-model' };
      for (const turn of [
        opencode.startCommand(routed),
        opencode.resumeCommand(routed, 's', 'm'),
      ]) {
        expect(after(turn.args, '--model')).toBe(`opencode/some-model#${effort}`);
      }
      const gemini = { ...run, model: 'gemini-4-hydrogen' };
      for (const turn of [
        antigravity.startCommand(gemini),
        antigravity.resumeCommand(gemini, 's', 'm'),
      ]) {
        expect(after(turn.args, '--model')).toBe(`gemini-4-hydrogen-${effort}`);
      }
    }
    // RUN has no effort: its lane lists no levels.
    expect(claude.startCommand(RUN).args).not.toContain('--effort');
    expect(claude.resumeCommand(RUN, 's', 'm').args).not.toContain('--effort');
    expect(codex.startCommand(RUN).args.join(' ')).not.toContain('model_reasoning_effort');
    expect(codex.resumeCommand(RUN, 's', 'm').args.join(' ')).not.toContain(
      'model_reasoning_effort',
    );
    expect(after(opencode.startCommand(RUN).args, '--model')).toBe('model-x');
    expect(after(antigravity.startCommand(RUN).args, '--model')).toBe('model-x');
  });
});

describe('the test model is each tool’s cheapest (ADR-0017)', () => {
  it('picks Haiku, a luna, a free flash, the model without a level', () => {
    const pick = (adapter: { testModel(m: string[]): string | null }, models: string[]) =>
      v.parse(TestModelSchema, adapter.testModel(models));
    expect(pick(claude, ['opus', 'sonnet', 'haiku', 'claude-haiku-4-5'])).toBe('haiku');
    expect(pick(claude, ['claude-haiku-4-5', 'claude-haiku-5-5', 'opus'])).toBe('claude-haiku-5-5');
    expect(pick(codex, ['gpt-reserve', 'gpt-6-luna', 'gpt-5.6-luna'])).toBe('gpt-6-luna');
    expect(
      pick(opencode, [
        'opencode/big-pickle',
        'opencode/iceman-free',
        'opencode/deepseek-v4.1-flash-free',
      ]),
    ).toBe('opencode/deepseek-v4.1-flash-free');
    expect(pick(antigravity, ['gemini-4-hydrogen'])).toBe('gemini-4-hydrogen');
    // A lane added by hand with the level in its id: the low one.
    expect(pick(antigravity, ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low'])).toBe(
      'gemini-4-hydrogen-low',
    );
    expect(pick(codex, ['gpt-5.6-terra'])).toBeNull();
  });
});

describe('reading a turn: session, actions, refusals (FR-08.12, ADR-0021)', () => {
  it('Claude Code', () => {
    const turn = v.parse(
      ParsedTurnSchema,
      claude.parseTurn(out(fixture('claude-code-turn.jsonl'))),
    );
    expect(turn.session).toBe('6335b17d-0879-4ddf-9549-f7c6397c1497');
    expect(turn.actions[0]).toMatchObject({
      kind: 'command',
      text: expect.stringMatching(/^Bash: node -e/),
    });
    expect(turn.refusals).toEqual([]);
    expect(turn.failure).toBeUndefined();
    const denied = claude.parseTurn(out(fixture('claude-code-denied.jsonl')));
    expect(denied.refusals).toEqual([expect.stringMatching(/^Bash: node -e/)]);
  });

  it('Codex', () => {
    const turn = codex.parseTurn(out(fixture('codex-turn.jsonl')));
    expect(turn.session).toBe('01a256e0-7958-72a3-b05d-1a3ccb91c0cf');
    expect(turn.actions.filter((a) => a.kind === 'command')).toHaveLength(2);
    expect(turn.actions.every((a) => a.ok !== false)).toBe(true);
    const refused = codex.parseTurn(
      out(fixture('codex-turn.jsonl'), { stderr: fixture('codex-refused.stderr.txt') }),
    );
    expect(refused.refusals).toEqual([expect.stringMatching(/ERROR codex_core::tools::router/)]);
  });

  it('OpenCode', () => {
    const turn = opencode.parseTurn(out(fixture('opencode-turn.jsonl')));
    expect(turn.session).toMatch(/^ses_/);
    expect(turn.actions[0]).toMatchObject({ kind: 'command', ok: true });
    const denied = opencode.parseTurn(out(fixture('opencode-denied.jsonl')));
    expect(denied.refusals).toEqual([expect.stringMatching(/^shell: /)]);
  });

  it('Antigravity', () => {
    const turn = antigravity.parseTurn(out(fixture('antigravity-turn.jsonl')));
    expect(turn.session).toBe('7593db3e-22fb-4e0d-a2bf-90d0e0540758');
    expect(turn.actions).toEqual([
      expect.objectContaining({ kind: 'command', ok: true }),
      expect.objectContaining({ kind: 'message', text: 'REPORT-OK undefined undefined undefined' }),
    ]);
    const denied = antigravity.parseTurn(out(fixture('antigravity-denied.jsonl')));
    expect(denied.refusals).toEqual(['Bash']);
  });

  it('points an unknown flag at the adapter, and a login problem at the login', () => {
    const unknown = { code: 1, stderr: "error: unexpected argument '--frob' found\n" };
    for (const adapter of [claude, codex]) {
      expect(adapter.parseTurn(out('', unknown)).failure?.kind).toBe('adapter');
    }
    expect(
      antigravity.parseTurn(out('', { code: 2, stderr: 'flag provided but not defined' })).failure
        ?.kind,
    ).toBe('adapter');
    expect(
      opencode.parseTurn(out('', { code: 1, stderr: 'Unrecognized flag: --frob' })).failure?.kind,
    ).toBe('adapter');
    const notLoggedIn = `${JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' })}\n`;
    expect(claude.parseTurn(out(notLoggedIn, { code: 1 })).failure?.kind).toBe('login');
    // A turn that went well may write about it.
    const about = `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'The guide covers the case not logged in.' })}\n`;
    expect(claude.parseTurn(out(about)).failure).toBeUndefined();
  });
});

describe('a report in the last output, as the fallback (ADR-0025)', () => {
  it('is each tool’s final message', () => {
    expect(
      v.parse(ReportTextSchema, claude.parseReport(out(fixture('claude-code-turn.jsonl')))),
    ).toEqual({
      text: 'REPORT-OK undefined undefined undefined',
    });
    expect(codex.parseReport(out(fixture('codex-turn.jsonl'))).text).toMatch(/^REPORT-OK/);
    expect(opencode.parseReport(out(fixture('opencode-turn.jsonl'))).text).toMatch(/REPORT-OK/);
    expect(antigravity.parseReport(out(fixture('antigravity-turn.jsonl'))).text).toBe(
      'REPORT-OK undefined undefined undefined\n',
    );
    expect(codex.parseReport(out('')).text).toBeNull();
  });
});

describe('usage per turn (ADR-0030 point 1)', () => {
  it('Claude Code: the turn’s tokens and cost, and both windows’ shares', () => {
    const usage = v.parse(UsageSchema, claude.parseUsage(out(fixture('claude-code-turn.jsonl'))));
    expect(usage).toMatchObject({
      unit: 'tokens',
      source: 'reported',
      amounts: {
        input: 4,
        output: 148,
        cache_read: 39538,
        cache_write: 7659,
        cost_usd: 0.00200158,
      },
    });
    expect(usage?.windows).toEqual([
      {
        name: 'five_hour',
        period: '5h',
        used: 0.06,
        resetsAt: new Date(1796769000_000).toISOString(),
      },
      {
        name: 'seven_day',
        period: 'weekly',
        used: 0.11,
        resetsAt: new Date(1797307200_000).toISOString(),
      },
    ]);
  });

  it('Codex: running totals become the turn’s, and the windows come from its session file', () => {
    const first = codex.parseUsage(out(fixture('codex-turn.jsonl')), NONE, null);
    expect(first?.amounts).toMatchObject({ input: 34964 - 17280, cache_read: 17280 });
    const after: AfterTurnInput = {
      outputs: {},
      files: [{ path: 'rollout.jsonl', content: fixture('codex-rollout.jsonl') }],
    };
    const second = v.parse(
      UsageSchema,
      codex.parseUsage(out(fixture('codex-resume.jsonl')), after, first!.totals!),
    );
    expect(second?.amounts).toMatchObject({
      input: 70447 - 34964 - (52096 - 17280),
      output: 240 - 141,
    });
    expect(second?.windows).toEqual([
      {
        name: 'primary',
        used: 0.03,
        minutes: 43200,
        period: 'monthly',
        resetsAt: new Date(1798321903_000).toISOString(),
      },
      {
        name: 'secondary',
        used: 0.4,
        minutes: 300,
        period: '5h',
        resetsAt: new Date(1796769000_000).toISOString(),
      },
    ]);
  });

  it('OpenCode: every step’s tokens and cost added up', () => {
    const usage = opencode.parseUsage(out(fixture('opencode-turn.jsonl')));
    expect(usage?.source).toBe('reported');
    expect(usage!.amounts.input).toBeGreaterThan(0);
    expect(usage?.windows).toBeUndefined();
  });

  it('Antigravity: running totals become the turn’s; the weekly share from usage --json', () => {
    const first = antigravity.parseUsage(out(fixture('antigravity-first.jsonl')), NONE, null);
    const usageJson = readFileSync(
      path.join(REPO_DIR, 'test', 'fixtures', 'adapters', 'antigravity-usage.json'),
      'utf8',
    );
    const after: AfterTurnInput = {
      outputs: {
        usage: { code: 0, signal: null, stdout: usageJson, stderr: '', timedOut: false, ms: 1 },
      },
      files: [],
    };
    const second = v.parse(
      UsageSchema,
      antigravity.parseUsage(out(fixture('antigravity-resume.jsonl')), after, first!.totals!),
    );
    const total = JSON.parse(fixture('antigravity-resume.jsonl').trim().split('\n').at(-1)!).result
      .usage.input_tokens;
    expect(second?.amounts.input).toBe(total - first!.totals!.input!);
    expect(second?.windows?.[0]).toMatchObject({ name: 'gemini-weekly', period: 'weekly' });
    expect(second!.windows![0]!.used).toBeCloseTo(0.14, 1);
  });
});

describe('"limit reached" (ADR-0030 point 5)', () => {
  it('Claude Code says when a turn went on for money, the plan used up', () => {
    const over = JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed', isUsingOverage: true },
    });
    expect(claude.isLimitError(out(over))).toEqual({ limited: false, paid: true });
  });

  it('is recognised for each tool, with the reset time when it gives one', () => {
    const check = (limit: unknown) => v.parse(LimitSchema, limit);
    expect(check(claude.isLimitError(out(fixture('claude-code-limit.jsonl'))))).toMatchObject({
      limited: true,
      resetAt: new Date(1796769000_000).toISOString(),
    });
    expect(check(codex.isLimitError(out(fixture('codex-limit.jsonl'), { code: 1 })))).toEqual({
      limited: true,
      resetAt: '2026-12-20T09:00:00.000Z',
      message: expect.stringMatching(/^You've hit your usage limit/),
    });
    expect(check(opencode.isLimitError(out(fixture('opencode-limit.jsonl'), { code: 1 })))).toEqual(
      {
        limited: true,
        resetAt: new Date(1796754486886 + 19915000).toISOString(),
        message: expect.stringMatching(/^Free usage limit reached/),
      },
    );
    expect(
      check(
        antigravity.isLimitError(
          out(fixture('antigravity-limit.jsonl'), {
            code: 1,
            stderr: fixture('antigravity-limit.stderr.txt'),
          }),
        ),
      ),
    ).toMatchObject({ limited: true });
    for (const [name, adapter] of Object.entries(ADAPTERS)) {
      const turn = `${name === 'codex' ? 'codex' : name}-turn.jsonl`;
      expect(adapter.isLimitError(out(fixture(turn))), name).toEqual({ limited: false });
    }
  });
});

describe("a used-up pool's reset check (ADR-0030 point 6)", () => {
  it("is Antigravity's usage --json, with no model call; the others' first real run", () => {
    expect(antigravity.quotaCheck().commands?.[0]?.args).toEqual(['usage', '--json']);
    const usageJson = readFileSync(
      path.join(REPO_DIR, 'test', 'fixtures', 'adapters', 'antigravity-usage.json'),
      'utf8',
    );
    const report = (code: number, stdout: string): AfterTurnInput => ({
      outputs: { usage: { code, signal: null, stdout, stderr: '', timedOut: false, ms: 1 } },
      files: [],
    });
    const windows = v.parse(WindowSharesSchema, antigravity.parseQuota(report(0, usageJson)));
    expect(windows[0]).toMatchObject({ name: 'gemini-weekly', period: 'weekly' });
    expect(windows[0]!.resetsAt).toBe('2026-12-15T19:50:01Z');
    expect(antigravity.parseQuota(report(1, ''))).toEqual([]);
    for (const adapter of [claude, opencode]) {
      expect(adapter.quotaCheck()).toEqual({});
      expect(adapter.parseQuota()).toEqual([]);
    }
    // Codex reads the newest of its own session files (P32).
    v.parse(ToolStepsSchema, codex.quotaCheck());
    expect(codex.parseQuota({ outputs: {}, files: [] })).toEqual([]);
  });
});

describe('after a turn and at cleanup (ADR-0020, ADR-0030)', () => {
  it('names what to read and what to remove, only for a known session', () => {
    for (const adapter of Object.values(ADAPTERS)) {
      v.parse(ToolStepsSchema, adapter.afterTurn({ ...RUN, session: 's' }));
      v.parse(ToolStepsSchema, adapter.cleanup({ ...RUN, session: 's' }));
    }
    expect(codex.afterTurn(RUN)).toEqual({});
    expect(codex.cleanup({ ...RUN, session: 'thread-1' }).commands?.[0]?.args).toEqual([
      'delete',
      '--force',
      'thread-1',
    ]);
    expect(opencode.cleanup({ ...RUN, session: 'ses_1' }).commands?.[0]).toMatchObject({
      args: ['session', 'delete', '--standalone', 'ses_1'],
      env: { PWD: RUN.cwd },
    });
    expect(claude.cleanup({ ...RUN, session: 's' }).files?.[0]).toEqual({
      dir: '${USERPROFILE}/.claude/projects',
      depth: 2,
      removeEmpty: true,
    });
    expect(antigravity.afterTurn().commands?.[0]?.args).toEqual(['usage', '--json']);
    expect(antigravity.cleanup()).toEqual({});
  });
});

const hosts: ModHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
});

describe('through the modification host (ADR-0010)', () => {
  it('every run function of every built-in adapter answers there with checked data', async () => {
    const host = new ModHost({ env: { ...process.env } });
    hosts.push(host);
    const loader = new PartsLoader({ home: tempDir() });
    for (const name of Object.keys(ADAPTERS)) {
      const part = (await loader.resolve('adapter', name))!.part;
      const turn = out(fixture(`${name}-turn.jsonl`));
      await callChecked(host, part, 'startCommand', [RUN], TurnCommandSchema);
      await callChecked(host, part, 'resumeCommand', [RUN, 's', 'm'], TurnCommandSchema);
      const parsed = await callChecked(host, part, 'parseTurn', [turn], ParsedTurnSchema);
      expect(parsed.session, name).toBeDefined();
      await callChecked(host, part, 'parseReport', [turn], ReportTextSchema);
      await callChecked(host, part, 'parseUsage', [turn, NONE, null], UsageSchema);
      await callChecked(host, part, 'isLimitError', [turn], LimitSchema);
      await callChecked(host, part, 'afterTurn', [RUN], ToolStepsSchema);
      await callChecked(host, part, 'quotaCheck', [], ToolStepsSchema);
      await callChecked(host, part, 'parseQuota', [NONE], WindowSharesSchema);
      await callChecked(host, part, 'cleanup', [RUN], ToolStepsSchema);
      await callChecked(host, part, 'permissionFlags', [], PermissionFlagsSchema);
      await callChecked(host, part, 'testModel', [['a']], TestModelSchema);
      await callChecked(host, part, 'userFiles', [], UserFilesSchema);
      await callChecked(host, part, 'finalText', [turn], ReportTextSchema);
      await callChecked(host, part, 'sessionRecord', [RUN, 's1'], ToolStepsSchema);
      await callChecked(
        host,
        part,
        'sessionUsage',
        [RUN, { before: NONE, after: NONE }],
        UsageSchema,
      );
      await callChecked(
        host,
        part,
        'interactiveCommand',
        [RUN, { contextFile: RUN.context }],
        InteractiveCommandSchema,
      );
    }
  });
});

describe("each tool's interactive mode: a desk and taking a terminal over (ADR-0017, FR-08.12, FR-14.02, P07 point 0.9, P11 point 0.6)", () => {
  /** Each tool's help output, recorded on this PC (the versions are in each adapter's comment). */
  const HELP: Record<keyof typeof ADAPTERS, string> = {
    'claude-code': 'claude-code-help.txt',
    codex: 'codex-resume-help.txt',
    opencode: 'opencode-help.txt',
    antigravity: 'antigravity-help.txt',
  };
  const OPEN = { session: 'sess-1', contextFile: RUN.context };

  /** The interactive command proper, or a failure when it's a first turn or none. */
  function command(value: unknown): {
    args: string[];
    env?: Record<string, string>;
    session?: string;
    files?: { path: string }[];
  } {
    const parsed = v.parse(InteractiveCommandSchema, value);
    if (parsed === null || 'firstTurn' in parsed) throw new Error('no interactive command');
    return parsed;
  }

  it('names the session, passes only flags its help output lists, and its "don\'t ask" mode', () => {
    for (const [name, adapter] of Object.entries(ADAPTERS) as [
      keyof typeof ADAPTERS,
      (typeof ADAPTERS)[keyof typeof ADAPTERS],
    ][]) {
      // Claude Code names its context-file flag as `--append-system-prompt[-file]` in its help.
      const help = readFileSync(
        path.join(REPO_DIR, 'test', 'fixtures', 'adapters', HELP[name]),
        'utf8',
      ).replace('--append-system-prompt[-file]', '--append-system-prompt-file ');
      const fresh = v.parse(
        InteractiveCommandSchema,
        adapter.interactiveCommand(RUN, { contextFile: RUN.context }),
      );
      for (const open of [command(adapter.interactiveCommand(RUN, OPEN)), fresh]) {
        if (open === null || 'firstTurn' in open) continue;
        // A flag is letters and dashes only, so it needs no escaping in a pattern.
        for (const flag of open.args.filter((arg) => /^--?[A-Za-z][A-Za-z-]*$/.test(arg))) {
          expect(help, `${name}: ${flag}`).toMatch(
            new RegExp(`(^|[\\s,])${flag}(?=[\\s,=<\\[]|$)`, 'm'),
          );
        }
        // Its "don't ask" flags, as every run's (FR-08.14), less Claude Code's `--permission-prompts`,
        // which only `--print` takes.
        const flags = adapter.permissionFlags();
        const wanted = flags.filter(
          (flag, i) => flag !== '--permission-prompts' && flags[i - 1] !== '--permission-prompts',
        );
        expect(open.args.join(' '), name).toContain(wanted.join(' '));
      }
      expect(command(adapter.interactiveCommand(RUN, OPEN)).args, name).toContain('sess-1');
    }
  });

  it('opens a new session named up front, or asks for a first turn where the tool names it later', () => {
    const claudeNew = command(claude.interactiveCommand(RUN, { contextFile: RUN.context }));
    expect(claudeNew.args.slice(0, 2)).toEqual(['--session-id', RUN.uuid]);
    expect(claudeNew.session).toBe(RUN.uuid);
    expect(claudeNew.files?.map((file) => file.path)).toEqual([
      'claude/settings.json',
      'claude/mcp.json',
    ]);
    const openNew = command(opencode.interactiveCommand(RUN, { contextFile: RUN.context }));
    expect(openNew.args).toEqual([
      '--standalone',
      '--auto',
      '--session',
      'ses_3f2b8c1e1d2a4c3b9e8f0a1b2c3d4e5f',
    ]);
    expect(openNew.session).toBe('ses_3f2b8c1e1d2a4c3b9e8f0a1b2c3d4e5f');
    expect(openNew.files?.map((file) => file.path)).toEqual(['opencode/opencode.json']);
    // Codex takes the context only as a first message; the Antigravity CLI names a conversation
    // only after a turn.
    expect(codex.interactiveCommand(RUN, { contextFile: RUN.context })).toEqual({
      firstTurn: true,
    });
    expect(antigravity.interactiveCommand(RUN, { contextFile: RUN.context })).toEqual({
      firstTurn: true,
    });
  });

  it("carries only antctl's setup from the run's folder, and the context its way", () => {
    const run = { ...RUN, effort: 'low' as const };
    const open = { session: 's1', contextFile: run.context };
    expect(command(claude.interactiveCommand(run, open)).args).toEqual([
      '--resume',
      's1',
      '--model',
      'model-x',
      '--effort',
      'low',
      '--permission-mode',
      'bypassPermissions',
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--mcp-config',
      'C:\\fleet\\runs\\t1\\claude\\mcp.json',
      '--settings',
      'C:\\fleet\\runs\\t1\\claude\\settings.json',
      '--no-chrome',
      '--disallowed-tools',
      'WebSearch,WebFetch',
      '--append-system-prompt-file',
      'C:\\fleet\\runs\\t1\\context.md',
    ]);
    expect(command(codex.interactiveCommand(run, open)).args).toEqual([
      'resume',
      '--dangerously-bypass-approvals-and-sandbox',
      '-c',
      'skills.include_instructions=false',
      '-c',
      'project_doc_max_bytes=0',
      '-c',
      'web_search="disabled"',
      '-m',
      'model-x',
      '-c',
      'model_reasoning_effort="low"',
      's1',
    ]);
    const openCode = command(opencode.interactiveCommand(run, open));
    expect(openCode.args).toEqual(['--standalone', '--auto', '--session', 's1']);
    expect(openCode.session).toBeUndefined();
    expect(openCode.env).toMatchObject({
      OPENCODE_CONFIG_DIR: 'C:\\fleet\\runs\\t1\\opencode',
      PWD: 'C:\\fleet\\runs\\t1\\work',
    });
    const agy = command(antigravity.interactiveCommand(run, open));
    expect(agy.args).toEqual([
      '--conversation',
      's1',
      '--model',
      'model-x-low',
      '--dangerously-skip-permissions',
    ]);
    expect(agy.env).toMatchObject({ USERPROFILE: 'C:\\fleet\\runs\\t1\\home' });
    expect(agy.files?.map((file) => file.path)).toContain('home/.gemini/GEMINI.md');
  });
});

describe(`a desk in "don't ask" mode, as every run (FR-08.14, FR-14.02, ADR-0020)`, () => {
  /** The value `flag` takes in `args`, or undefined. */
  const valueOf = (args: readonly string[], flag: string): string | undefined => {
    const at = args.indexOf(flag);
    return at < 0 ? undefined : args[at + 1];
  };

  it("pins Claude Code's desk to bypassing, a mode its help lists, whatever your account's default", () => {
    const help = readFileSync(
      path.join(REPO_DIR, 'test', 'fixtures', 'adapters', 'claude-code-help.txt'),
      'utf8',
    );
    const choices = /--permission-mode <mode>[\s\S]*?\(choices: ([^)]*)\)/.exec(help)?.[1] ?? '';
    expect(choices).toContain('"bypassPermissions"');
    for (const open of [
      claude.interactiveCommand(RUN, { contextFile: RUN.context }),
      claude.interactiveCommand(RUN, { session: 's1', contextFile: RUN.context }),
    ]) {
      const args = 'args' in open ? open.args : [];
      expect(valueOf(args, '--permission-mode')).toBe('bypassPermissions');
      expect(args).not.toContain('--permission-prompts');
    }
    // A run (headless) never waits for an answer either: `--permission-prompts none` with `--print`.
    for (const turn of [claude.startCommand(RUN), claude.resumeCommand(RUN, 's1', 'go on')]) {
      expect(valueOf(turn.args, '--permission-mode')).toBe('bypassPermissions');
      expect(valueOf(turn.args, '--permission-prompts')).toBe('none');
    }
  });

  it("opens Codex's desk bypassing approvals and the sandbox, as its runs", () => {
    const open = codex.interactiveCommand(RUN, { session: 's1', contextFile: RUN.context });
    const args = 'args' in open ? open.args : [];
    expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(args).not.toContain('-a');
    expect(codex.startCommand(RUN).args).toContain('--dangerously-bypass-approvals-and-sandbox');
  });
});

describe("an interactive session's usage from the tool's own record (ADR-0017, ADR-0030 point 1, P11 point 0.6)", () => {
  const file = (name: string, content: string) => ({
    outputs: {},
    files: [{ path: name, content }],
  });
  const input = (before: AfterTurnInput, after: AfterTurnInput): SessionRecordInput => ({
    before,
    after,
  });

  it("Claude Code: the transcript's tokens, once per assistant message, less what a resumed one had", () => {
    expect(claude.sessionRecord().files?.[0]).toEqual({
      dir: '${USERPROFILE}/.claude/projects',
      depth: 2,
    });
    const transcript = fixture('claude-code-transcript.jsonl');
    const usage = v.parse(
      UsageSchema,
      claude.sessionUsage(RUN, input(NONE, file('s.jsonl', transcript))),
    );
    expect(usage).toEqual({
      unit: 'tokens',
      source: 'reported',
      amounts: { input: 1280, output: 52, cache_read: 11500, cache_write: 300 },
    });
    // Resumed: only the lines added since.
    const first = transcript.split('\n').slice(0, 3).join('\n');
    expect(
      claude.sessionUsage(RUN, input(file('s.jsonl', first), file('s.jsonl', transcript)))?.amounts,
    ).toEqual({ input: 80, output: 12, cache_read: 6500, cache_write: 0 });
    expect(claude.sessionUsage(RUN, input(NONE, NONE))).toBeNull();
  });

  it("Codex: the session file's running total, less the one before, with the window shares", () => {
    expect(codex.sessionRecord().files?.[0]).toEqual({
      dir: '${USERPROFILE}/.codex/sessions',
      depth: 4,
    });
    const rollout = fixture('codex-rollout.jsonl');
    const lines = rollout.split('\n');
    const usage = v.parse(
      UsageSchema,
      codex.sessionUsage(
        RUN,
        input(file('r.jsonl', lines.slice(0, 2).join('\n')), file('r.jsonl', rollout)),
      ),
    );
    expect(usage?.source).toBe('reported');
    expect(usage?.amounts.input).toBeGreaterThan(0);
    expect(usage?.windows?.[0]?.name).toBe('primary');
    expect(codex.sessionUsage(RUN, input(NONE, NONE))).toBeNull();
  });

  it("OpenCode: the session export's tokens and cost", () => {
    expect(opencode.sessionRecord(RUN, 'ses_1').commands?.[0]).toMatchObject({
      args: ['session', 'export', '--standalone', 'ses_1'],
      env: { PWD: RUN.cwd },
    });
    const exported = (stdout: string, code = 0): AfterTurnInput => ({
      outputs: { export: { stdout, stderr: '', code, signal: null, timedOut: false, ms: 1 } },
      files: [],
    });
    const usage = v.parse(
      UsageSchema,
      opencode.sessionUsage(RUN, input(exported('', 1), exported(fixture('opencode-export.json')))),
    );
    expect(usage?.amounts).toMatchObject({
      input: 1000,
      output: 45,
      reasoning: 10,
      cache_read: 8800,
      cache_write: 200,
    });
    expect(usage?.amounts.cost_usd).toBeCloseTo(0.003);
    expect(opencode.sessionUsage(RUN, input(NONE, exported('not json')))).toBeNull();
  });

  it('Antigravity: one estimated run, with the window shares after it', () => {
    expect(antigravity.sessionRecord(RUN).commands?.[0]).toMatchObject({
      args: ['usage', '--json'],
      env: { USERPROFILE: 'C:\\fleet\\runs\\t1\\home' },
    });
    const usageJson = readFileSync(
      path.join(REPO_DIR, 'test', 'fixtures', 'adapters', 'antigravity-usage.json'),
      'utf8',
    );
    const after: AfterTurnInput = {
      outputs: {
        usage: { stdout: usageJson, stderr: '', code: 0, signal: null, timedOut: false, ms: 1 },
      },
      files: [],
    };
    const usage = v.parse(UsageSchema, antigravity.sessionUsage(RUN, input(NONE, after)));
    expect(usage).toMatchObject({ unit: 'runs', source: 'estimated', amounts: { runs: 1 } });
    expect(usage?.windows?.length).toBeGreaterThan(0);
  });
});

describe("a headless turn's final text, for antctl ask (ADR-0017, FR-14.03, P11 point 0.6)", () => {
  it("is each tool's last answer in its recorded turn", () => {
    for (const [name, adapter] of Object.entries(ADAPTERS)) {
      const turn = out(fixture(`${name}-turn.jsonl`));
      const text = v.parse(ReportTextSchema, adapter.finalText(turn)).text;
      expect(text, name).toBeTruthy();
      expect(text, name).toBe(adapter.parseReport(turn).text);
    }
    expect(claude.finalText(out('')).text).toBeNull();
  });
});
