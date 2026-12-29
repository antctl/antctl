// P03 phase 5: the four built-in adapters' detection (ADR-0017, FR-08.06, FR-08.11, FR-08.16,
// FR-08.17, FR-15.09, FR-15.11). Parsers are tested on outputs recorded from the real tools on the
// P03 machine (test/fixtures/adapters/, no secrets). The tests that run the real tools are in
// real-tools.test.ts.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DetectPlanSchema,
  DetectResultSchema,
  SupportsSchema,
  type CommandOutput,
  type DetectInput,
  type DetectResult,
} from '../src/adapters/contract.js';
import { detectTools } from '../src/adapters/detect.js';
import { ModHost } from '../src/host/client.js';
import { PartsLoader } from '../src/mods/loader.js';
import * as antigravity from '../src/parts/adapters/antigravity/index.js';
import * as claude from '../src/parts/adapters/claude-code/index.js';
import * as codex from '../src/parts/adapters/codex/index.js';
import * as opencode from '../src/parts/adapters/opencode/index.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { REPO_DIR, tempDir } from './helpers.js';

const FIXTURES = path.join(REPO_DIR, 'test', 'fixtures', 'adapters');
const fixture = (name: string): string => readFileSync(path.join(FIXTURES, name), 'utf8');
const BASE = DEFAULT_SETTINGS.runs.baseEnvironment;

function out(stdout: string, code = 0, stderr = ''): CommandOutput {
  return { code, signal: null, stdout, stderr, timedOut: false, ms: 100 };
}

function found(outputs: Record<string, CommandOutput>): DetectInput {
  return { found: true, program: 'tool.exe', outputs };
}

/** Parses and checks the result against the contract, as the harness does. */
function checked(result: DetectResult): DetectResult {
  return v.parse(DetectResultSchema, result);
}

const ADAPTERS = { 'claude-code': claude, codex, opencode, antigravity };

const hosts: ModHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
});
function newHost(): ModHost {
  const host = new ModHost({ env: { ...process.env } });
  hosts.push(host);
  return host;
}

describe('every built-in adapter (FR-08.11, FR-08.16)', () => {
  it('plans its detection within the contract, with no shell and no model call', () => {
    for (const [name, adapter] of Object.entries(ADAPTERS)) {
      const plan = v.parse(DetectPlanSchema, adapter.detect());
      expect(plan.program.command, name).toMatch(/^[a-z]+$/);
      for (const command of plan.commands) {
        // A prompt flag with text would be a model call; Claude Code's -p only reads stdin, and
        // its stdin is the initialize request alone.
        expect(command.args.join(' '), name).not.toMatch(/\b(run|exec|chat)\b/);
      }
    }
    const claudeModels = claude.detect().commands.find((c) => c.id === 'models');
    expect(JSON.parse(claudeModels?.stdin ?? '')).toEqual({
      type: 'control_request',
      request_id: 'models',
      request: { subtype: 'initialize' },
    });
  });

  it("sets the tools' quirks: OpenCode's PWD, Antigravity's updater switch (FR-08.17)", () => {
    expect(opencode.detect().env).toEqual({ PWD: '${cwd}' });
    expect(antigravity.detect().env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
    expect(antigravity.detect().program.paths).toContain('${LOCALAPPDATA}/agy/bin/agy.exe');
    expect(codex.detect().program.native?.[0]).toMatch(/codex-win32-x64\/.*\/codex\.exe$/);
  });

  it('says how to install a missing tool, and declares what it supports', () => {
    for (const [name, adapter] of Object.entries(ADAPTERS)) {
      const result = checked(adapter.parseDetect({ found: false }));
      expect([name, result.status]).toEqual([name, 'not-installed']);
      expect(result.fix).toMatch(/^install /);
      expect(v.parse(SupportsSchema, adapter.supports())).toEqual([
        'program',
        'tool-server',
        'browser',
        'credential',
        'web',
      ]);
    }
  });

  it('loads from the built app and answers through the modification host', async () => {
    const loader = new PartsLoader({ home: tempDir() });
    const adapters = await loader.effective('adapter');
    expect([...adapters.keys()].sort()).toEqual([
      'antigravity',
      'claude-code',
      'codex',
      'opencode',
    ]);
    const host = newHost();
    for (const [name, resolution] of adapters) {
      expect(resolution.part.layer.kind).toBe('built-in');
      const plan = v.parse(DetectPlanSchema, await host.call(resolution.part, 'detect'));
      expect(plan).toEqual(ADAPTERS[name as keyof typeof ADAPTERS].detect());
      expect(await host.call(resolution.part, 'supports')).toHaveLength(5);
    }
  });
});

describe('Claude Code', () => {
  const auth = fixture('claude-code-auth.json');
  const init = fixture('claude-code-initialize.jsonl');

  it('reads the models and version from the initialize reply, skipping the default alias', () => {
    const result = checked(claude.parseDetect(found({ auth: out(auth), models: out(init) })));
    expect(result.status).toBe('ready');
    expect(result.version).toBe('2.1.299');
    expect(result.models.map((m) => m.model)).not.toContain('default');
    expect(result.models.find((m) => m.model === 'opus')).toEqual({
      model: 'opus',
      name: 'Opus 5.5',
      vendor: 'anthropic',
      tier: 'strong',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      strengths: ['coding', 'planning', 'review'],
      pool: 'claude-plan',
    });
    expect(result.models.find((m) => m.model === 'haiku')?.tier).toBe('cheap');
    expect(result.models.find((m) => m.model === 'claude-sonnet-4-6')?.tier).toBe('mid');
    expect(result.pools).toEqual([
      {
        name: 'claude-plan',
        windows: [
          { name: 'five_hour', period: '5h', source: 'reported' },
          { name: 'seven_day', period: 'weekly', source: 'reported' },
        ],
      },
    ]);
  });

  it("reads each model's effort levels from supportedEffortLevels (FR-08.24)", () => {
    const result = checked(claude.parseDetect(found({ auth: out(auth), models: out(init) })));
    const efforts = (model: string) => result.models.find((m) => m.model === model)?.efforts;
    expect(efforts('claude-opus-4-6')).toEqual(['low', 'medium', 'high', 'max']);
    // A model without supportsEffort offers none.
    expect(efforts('claude-haiku-4-5-20251001')).toEqual([]);
    const odd = init.replace(
      '"supportedEffortLevels":["low","medium","high","max"]',
      '"supportedEffortLevels":["max","turbo","low"]',
    );
    const scaled = claude.parseDetect(found({ auth: out(auth), models: out(odd) }));
    expect(scaled.models.find((m) => m.model === 'claude-opus-4-6')?.efforts).toEqual([
      'low',
      'max',
    ]);
  });

  it('is not logged in when auth status exits 1, with the login hint', () => {
    const loggedOut = out('{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}', 1);
    const result = checked(claude.parseDetect(found({ auth: loggedOut, models: out(init) })));
    expect(result).toMatchObject({
      status: 'not-logged-in',
      fix: expect.stringMatching(/claude auth login/),
    });
  });

  it('falls back to its aliases when the model list is unreadable, and a mystery model is unconfirmed', () => {
    const result = checked(
      claude.parseDetect(found({ auth: out(auth), models: out('garbage', 1) })),
    );
    expect(result.models.map((m) => m.model)).toEqual(['opus', 'sonnet', 'haiku']);
    expect(result.models.every((m) => m.efforts === undefined)).toBe(true);
    const odd = init.replace('"value":"haiku"', '"value":"claude-mystery-9"');
    const mystery = claude.parseDetect(found({ auth: out(auth), models: out(odd) }));
    expect(mystery.models.find((m) => m.model === 'claude-mystery-9')?.tier).toBe('unconfirmed');
  });

  it("calls a program that doesn't run not installed", () => {
    const broken = { ...out('', null as never), error: 'spawn EACCES' };
    const result = checked(claude.parseDetect(found({ auth: broken, models: broken })));
    expect(result).toMatchObject({
      status: 'not-installed',
      fix: expect.stringMatching(/reinstall.*EACCES/),
    });
  });
});

describe('Codex', () => {
  const version = out(fixture('codex-version.txt'));
  const models = out(fixture('codex-debug-models.json'));
  const loggedIn = out('', 0, 'Logged in using ChatGPT\n');

  it("offers the models Codex's picker shows, and counts the hidden ones", () => {
    const result = checked(codex.parseDetect(found({ version, login: loggedIn, models })));
    expect(result).toMatchObject({ status: 'ready', version: '0.172.0' });
    expect(result.models.map((m) => [m.model, m.tier, m.vendor, m.pool])).toEqual([
      ['gpt-6-luna', 'cheap', 'openai', 'chatgpt-plan'],
      ['gpt-5.6-luna', 'cheap', 'openai', 'chatgpt-plan'],
    ]);
    expect(result.skipped?.count).toBe(3);
    expect(result.pools).toEqual([
      { name: 'chatgpt-plan', windows: [{ name: 'primary', source: 'reported' }] },
    ]);
  });

  it("reads each model's effort levels from supported_reasoning_levels, dropping ultra (FR-08.24)", () => {
    const result = checked(codex.parseDetect(found({ version, login: loggedIn, models })));
    for (const model of result.models) {
      expect([model.model, model.efforts]).toEqual([
        model.model,
        ['low', 'medium', 'high', 'xhigh', 'max'],
      ]);
    }
    const terra = codex.modelsFrom(models.stdout)?.find((m) => m.slug === 'gpt-5.6-terra');
    expect(models.stdout).toContain('"ultra"');
    expect(terra?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('is not logged in when login status exits 1, with the login hint', () => {
    const loggedOut = out('', 1, 'Not logged in\n');
    const result = checked(codex.parseDetect(found({ version, login: loggedOut, models })));
    expect(result).toMatchObject({ status: 'not-logged-in', fix: 'log in with `codex login`' });
  });

  it('takes the newest cheap model of the list it ships with when nothing is listed yet', () => {
    const empty = out('{"models":[]}');
    const bundled = out(
      '{"models":[{"slug":"gpt-10-sol"},{"slug":"gpt-8-luna"},{"slug":"gpt-10-luna"},{"slug":"gpt-9-luna"}]}',
    );
    const result = checked(
      codex.parseDetect(found({ version, login: loggedIn, models: empty, bundled })),
    );
    expect(result.models.map((m) => [m.model, m.tier])).toEqual([['gpt-10-luna', 'cheap']]);
    expect(result.partial).toMatch(/lists no models yet, so only gpt-10-luna was added/);
    // An older Codex can't print that list: no model is made up.
    const older = checked(
      codex.parseDetect(found({ version, login: loggedIn, models: empty, bundled: out('', 2) })),
    );
    expect(older).toMatchObject({ status: 'ready', models: [] });
    // Said, so `doctor` names it and no model you have counts as gone.
    expect(older.partial).toMatch(/lists no models yet/);
  });

  it('keeps to its own list when there is one', () => {
    const bundled = out('{"models":[{"slug":"gpt-9-luna"}]}');
    const result = checked(codex.parseDetect(found({ version, login: loggedIn, models, bundled })));
    expect(result.models.map((m) => m.model)).not.toContain('gpt-9-luna');
  });
});

describe('OpenCode', () => {
  const version = out(fixture('opencode-version.txt'));
  const models = out(fixture('opencode-models.txt'));

  it("offers its own provider's models and counts the others", () => {
    const result = checked(opencode.parseDetect(found({ version, models })));
    expect(result).toMatchObject({ status: 'ready', version: '2.2.6' });
    expect(result.models).toHaveLength(13);
    expect(result.models.every((m) => m.model.startsWith('opencode/'))).toBe(true);
    expect(
      result.models.find((m) => m.model === 'opencode/deepseek-v4.1-flash-free'),
    ).toMatchObject({
      vendor: 'deepseek',
      tier: 'unconfirmed',
      pool: 'opencode-zen',
    });
    expect(result.models.find((m) => m.model === 'opencode/big-pickle')?.vendor).toBe('unknown');
    // OpenCode lists no levels: its lanes offer none until you add them (FR-08.24).
    expect(result.models.every((m) => m.efforts === undefined)).toBe(true);
    expect(result.skipped).toEqual({
      count: 7,
      note: "other providers' models (openrouter 5, b200 2); add a lane by hand to use one",
    });
    expect(result.pools).toEqual([
      { name: 'opencode-zen', windows: [{ name: 'daily', period: 'daily', source: 'default' }] },
    ]);
  });

  it('is not logged in when the model list fails or is empty', () => {
    for (const failed of [out('', 1, 'Error: no providers'), out('')]) {
      const result = checked(opencode.parseDetect(found({ version, models: failed })));
      expect(result).toMatchObject({
        status: 'not-logged-in',
        fix: expect.stringMatching(/opencode auth login/),
      });
    }
  });
});

describe('Antigravity CLI', () => {
  const version = out(fixture('antigravity-version.txt'));
  const usage = out(fixture('antigravity-usage.json'));
  const models = out(fixture('antigravity-models.txt'), 0, 'Fetching available models...\n');

  it('offers one lane per model, its levels from the ids, and the windows the tool reports', () => {
    const result = checked(antigravity.parseDetect(found({ version, usage, models })));
    expect(result).toMatchObject({ status: 'ready', version: '1.5.26' });
    expect(result.models).toEqual([
      {
        model: 'gemini-4-hydrogen',
        name: 'Gemini 4 Hydrogen',
        vendor: 'google',
        tier: 'strong',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        strengths: ['coding', 'planning', 'research'],
        pool: 'antigravity-gemini',
      },
    ]);
    expect(antigravity.splitLevel('gemini-4-hydrogen-xhigh')).toEqual({
      model: 'gemini-4-hydrogen',
      level: 'xhigh',
    });
    expect(antigravity.splitLevel('gemini-5-ultra')).toEqual({ model: 'gemini-5-ultra' });
    expect(result.pools).toEqual([
      {
        name: 'antigravity-gemini',
        windows: [{ name: 'gemini-weekly', period: 'weekly', source: 'reported' }],
      },
    ]);
  });

  it('gives a lane to every model its plan pays for, each with its own company and tier (P31)', () => {
    const listed = out(
      [
        'gemini-4-neon-low\tGemini 4 Neon (Low)',
        'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
        'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
        'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
        'gpt-6-luna\tGPT 6 Luna',
        'gpt-7-nova\tGPT 7 Nova',
      ].join('\n'),
    );
    const result = checked(antigravity.parseDetect(found({ version, usage, models: listed })));
    expect(result.skipped).toBeUndefined();
    expect(result.models.map((m) => [m.model, m.vendor, m.tier])).toEqual([
      ['gemini-4-neon', 'google', 'strong'],
      ['claude-opus-5-5', 'anthropic', 'strong'],
      ['claude-sonnet-5-5', 'anthropic', 'mid'],
      ['gpt-6-luna', 'openai', 'cheap'],
      ['gpt-7-nova', 'openai', 'unconfirmed'],
    ]);
    expect(result.models[1]?.efforts).toEqual(['low', 'high']);
  });

  it('is not logged in when usage fails or is not a success', () => {
    const cases = [out('', 1, 'not signed in'), out('{"status":"ERROR","response":"sign in"}')];
    for (const failed of cases) {
      const result = checked(antigravity.parseDetect(found({ version, usage: failed, models })));
      expect(result).toMatchObject({
        status: 'not-logged-in',
        fix: expect.stringMatching(/sign in/),
      });
    }
  });
});

describe("a model list that didn't answer (R05 m4)", () => {
  const timedOut: CommandOutput = { ...out(''), code: null, timedOut: true };

  it('keeps each tool ready with what it knows, and says plainly that the list is short', () => {
    const auth = out('{"loggedIn":true}');
    const claudeResult = checked(claude.parseDetect(found({ auth, models: timedOut })));
    expect(claudeResult.status).toBe('ready');
    expect(claudeResult.partial).toBe(
      "its model list didn't answer (it timed out), so only opus, sonnet, haiku were added",
    );
    const codexOutputs = {
      version: out(fixture('codex-version.txt')),
      login: out('', 0, 'Logged in\n'),
      models: timedOut,
    };
    const bundled = out('{"models":[{"slug":"gpt-9-luna"}]}');
    const codexResult = checked(codex.parseDetect(found({ ...codexOutputs, bundled })));
    expect(codexResult.partial).toMatch(/so only gpt-9-luna was added/);
    const codexAlone = checked(codex.parseDetect(found(codexOutputs)));
    expect(codexAlone).toMatchObject({ status: 'ready', models: [] });
    expect(codexAlone.partial).toMatch(/so none of its models were added/);
    // OpenCode: a list that timed out says nothing of the login, so the tool stays ready.
    const opencodeResult = checked(
      opencode.parseDetect(
        found({ version: out(fixture('opencode-version.txt')), models: timedOut }),
      ),
    );
    expect(opencodeResult).toMatchObject({ status: 'ready', models: [] });
    expect(opencodeResult.partial).toMatch(/none of its models were added/);
    const antigravityResult = checked(
      antigravity.parseDetect(
        found({
          version: out(fixture('antigravity-version.txt')),
          usage: out(fixture('antigravity-usage.json')),
          models: timedOut,
        }),
      ),
    );
    expect(antigravityResult).toMatchObject({ status: 'ready', models: [] });
    expect(antigravityResult.partial).toMatch(/none of its models were added/);
  });

  it('says nothing when the list answered', () => {
    const result = checked(
      opencode.parseDetect(
        found({
          version: out(fixture('opencode-version.txt')),
          models: out(fixture('opencode-models.txt')),
        }),
      ),
    );
    expect(result.partial).toBeUndefined();
  });
});

describe('detecting with the real adapters', () => {
  it('finds none of them with their programs hidden from the path', async () => {
    const empty = tempDir();
    const env = { PATH: empty, LOCALAPPDATA: empty, HOME: empty, USERPROFILE: empty };
    const reports = await detectTools(new PartsLoader({ home: tempDir() }), {
      host: newHost(),
      env,
      baseEnvironment: BASE,
    });
    expect(reports.map((r) => [r.tool, r.status])).toEqual([
      ['antigravity', 'not-installed'],
      ['claude-code', 'not-installed'],
      ['codex', 'not-installed'],
      ['opencode', 'not-installed'],
    ]);
    expect(reports.every((r) => r.fix?.startsWith('install '))).toBe(true);
  });
});
