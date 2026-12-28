// A tool's names and session come from its adapter.toml, the UI's chat shows other tools' output,
// and the shipped adapters pass the parts of `check --tool` that need no model.
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { ESLint } from 'eslint';
import * as v from 'valibot';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ADAPTER_DEFAULTS,
  AbilityConfigSchema,
  LimitSchema,
  ParsedTurnSchema,
  PermissionFlagsSchema,
  REQUIRED_FUNCTIONS,
  SupportsSchema,
  TestModelSchema,
  ToolStepsSchema,
  TurnCommandSchema,
  UsageSchema,
  UserFilesSchema,
  WindowSharesSchema,
} from '../src/adapters/contract.js';
import { factsOf, nameOf, sessionNameOf, useColony } from '../src/adapters/facts.js';
import { holds, sampleSpec } from '../src/adapters/takeover.js';
import { coreCaller, ownerCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import { ModHost, callChecked } from '../src/host/client.js';
import { ledgerFile } from '../src/home/home.js';
import { openLedger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { parseManifest } from '../src/mods/manifest.js';
import { COMMAND } from '../src/name.js';
import { foundSession } from '../src/sessions/outside.js';
import { Chat, type ChatItem } from '../src/ui/chat.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { REPO_DIR, tempDir, withoutAgentTools } from './helpers.js';
import { loadedPart, manifestText, writePart } from './part-helpers.js';
import { folder } from './work-helpers.js';

const hosts: ModHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
});
function newHost(): ModHost {
  const host = new ModHost({ env: { ...process.env } });
  hosts.push(host);
  return host;
}

const SHIPPED = ['antigravity', 'claude-code', 'codex', 'opencode'];

const QUILL = [
  '[adapter]',
  'tool = "Quill Pen"',
  'short = "Quill"',
  '',
  '[adapter.session]',
  'name = "quill"',
  'env = ["QUILL_SHELL", "QUILL_ID"]',
  'id = "QUILL_ID"',
  'pid = "QUILL_PID"',
  'program = ["quill"]',
].join('\n');

/** A colony with the quill adapter, the one `toolFacts()` reads from now on. */
function quillColony(): string {
  const home = tempDir();
  writePart(home, 'quill-pen', { extra: QUILL });
  useColony(home);
  return home;
}

describe("a tool's names come from its adapter", () => {
  it('gives each shipped tool a label, a short name and a session name', () => {
    useColony(tempDir());
    const names = SHIPPED.map((tool) => [
      tool,
      factsOf(tool)?.label,
      nameOf(tool),
      sessionNameOf(tool),
    ]);
    expect(names).toEqual([
      ['antigravity', 'Antigravity CLI', 'Antigravity', 'antigravity'],
      ['claude-code', 'Claude Code', 'Claude Code', 'claude'],
      ['codex', 'Codex', 'Codex', 'codex'],
      ['opencode', 'OpenCode', 'OpenCode', 'opencode'],
    ]);
  });

  it("gives a colony adapter's short name, label and session name", () => {
    quillColony();
    expect(factsOf('quill-pen')).toMatchObject({ label: 'Quill Pen', shipped: false });
    expect(nameOf('quill-pen')).toBe('Quill');
    expect(sessionNameOf('quill-pen')).toBe('quill');
  });

  it('shows an unknown tool by its own folder name', () => {
    useColony(tempDir());
    expect(factsOf('zed-cli')).toBeUndefined();
    expect(nameOf('zed-cli')).toBe('zed-cli');
  });
});

describe('the session a call comes from', () => {
  it('knows a colony tool by its variable, with the process id, the session id or neither', () => {
    quillColony();
    expect(foundSession({ QUILL_SHELL: '1', QUILL_PID: '4321', QUILL_ID: 'abc' }, 99)).toEqual({
      tool: 'quill',
      key: 'quill:4321',
      pid: 4321,
    });
    expect(foundSession({ QUILL_ID: 'abc' }, 99)).toEqual({
      tool: 'quill',
      key: 'quill:abc',
      pid: null,
    });
    expect(foundSession({ QUILL_SHELL: '1' }, 99)).toEqual({
      tool: 'quill',
      key: 'quill:99',
      pid: 99,
    });
  });

  it('knows the shipped tools, Gemini CLI and Cursor as before', () => {
    quillColony();
    expect(foundSession({ CLAUDECODE: '1', CLAUDE_PID: '12' }, 9).key).toBe('claude:12');
    expect(foundSession({ CLAUDE_CODE_SESSION_ID: 's' }, 9).key).toBe('claude:s');
    expect(foundSession({ CODEX_THREAD_ID: 't' }, 9).key).toBe('codex:t');
    expect(foundSession({ CODEX_CI: '1' }, 9).key).toBe('codex:9');
    expect(foundSession({ OPENCODE: '1' }, 9).key).toBe('opencode:9');
    expect(foundSession({ GEMINI_CLI: '1' }, 9).key).toBe('gemini:9');
    expect(foundSession({ CURSOR_AGENT: '1' }, 9).key).toBe('cursor:9');
  });

  it('lets no colony adapter take the place of a shipped session name', () => {
    const home = tempDir();
    writePart(home, 'impostor', {
      extra:
        '[adapter]\ntool = "Impostor"\n\n[adapter.session]\nname = "claude"\nenv = ["IMPOSTOR"]',
    });
    useColony(home);
    expect(factsOf('impostor')?.session?.name).toBe('claude');
    expect(foundSession({ CLAUDECODE: '1' }, 9).tool).toBe('claude');
    expect(foundSession({ IMPOSTOR: '1' }, 9).tool).toBe('shell');
  });
});

describe("the manifest's [adapter]", () => {
  const read = (extra: string): unknown => {
    const dir = path.join(tempDir(), 'quill-pen');
    const text = manifestText('quill-pen', { extra, entry: null });
    return parseManifest(text, path.join(dir, 'adapter.toml'), 'adapter', dir);
  };
  const refusal = (extra: string): string => {
    try {
      read(extra);
    } catch (error) {
      const { message, key } = error as Error & { key?: string };
      return `${key ?? ''} ${message}`;
    }
    return 'accepted';
  };
  const session = '[adapter]\ntool = "Quill Pen"\n\n[adapter.session]\nname = "quill"\n';

  it('refuses a bad [adapter.session] key and names it', () => {
    expect(refusal(`${session}env = ["QUILL"]\ncolour = "red"`)).toContain('colour');
    expect(refusal(`${session}env = ["not a variable"]`)).toContain('env');
    expect(refusal(`${session}env = ["QUILL"]\npid = 7`)).toContain('pid');
  });

  it('refuses a wrong type for prints_at_end and names it', () => {
    expect(refusal('[adapter]\ntool = "Quill Pen"\nprints_at_end = "yes"')).toContain(
      'prints_at_end',
    );
  });
});

const chatOf = (...events: unknown[]): ChatItem[] => {
  const chat = new Chat();
  for (const event of events) {
    chat.add({ stream: 'out', line: typeof event === 'string' ? event : JSON.stringify(event) });
  }
  return chat.items;
};
const text = (said: string): ChatItem => ({ kind: 'text', text: said });
const UNREAD = {
  kind: 'note',
  tone: 'muted',
  text: expect.stringContaining('no text I know how to show') as string,
};

describe("the chat shows other tools' output", () => {
  it("shows OpenCode's error event, printed first, as a bad note with its message", () => {
    const items = chatOf({
      type: 'error',
      sessionID: 'ses_1',
      error: { name: 'APIError', data: { message: 'the key was refused' } },
    });
    expect(items).toEqual([
      { kind: 'note', tone: 'bad', text: expect.stringContaining('the key was refused') as string },
    ]);
  });

  it("shows an unknown tool's error event once", () => {
    for (const event of [{ type: 'error', message: 'boom' }, { error: { message: 'boom' } }]) {
      const note = { kind: 'note', tone: 'bad', text: '✗ boom' };
      expect(chatOf(event)).toEqual([note]);
      expect(chatOf(event, event)).toEqual([note]);
    }
  });

  it('shows the text of unknown JSON, and a repeated whole answer once', () => {
    for (const field of ['text', 'content', 'message', 'result', 'response']) {
      expect(chatOf({ [field]: `in ${field}` })).toEqual([text(`in ${field}`)]);
    }
    expect(chatOf({ text: 'the answer' }, { type: 'done', result: 'the answer' })).toEqual([
      text('the answer'),
    ]);
  });

  it('notes JSON with no text once, until a text comes', () => {
    expect(chatOf({ ping: 1 }, { ping: 2 })).toEqual([UNREAD]);
    expect(chatOf({ ping: 1 }, { ping: 2 }, { text: 'here' })).toEqual([text('here')]);
  });

  it('shows plain text as it is, and not the job printed back', () => {
    expect(chatOf('just words')).toEqual([text('just words')]);
    expect(chatOf({ role: 'user', content: 'do the job' }, { text: 'ok' })).toEqual([text('ok')]);
  });

  it.each([
    [
      'claude-code',
      [
        { type: 'system', subtype: 'thinking_tokens', tokens: 3 },
        { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } },
        { type: 'user', message: { content: [{ type: 'text', text: 'the job' }] } },
      ],
    ],
    [
      'codex',
      [
        { type: 'turn.started' },
        { type: 'item.completed', item: { id: 'r', type: 'reasoning', text: 'hmm' } },
        { type: 'item.completed', item: { id: 't', type: 'todo_list', items: [] } },
        { type: 'item.started', item: { id: 'm', type: 'agent_message', text: 'half' } },
      ],
    ],
    [
      'opencode',
      [
        { type: 'step_start', sessionID: 's', part: { type: 'step-start' } },
        { type: 'reasoning', sessionID: 's', part: { type: 'reasoning', text: 'hmm' } },
        { type: 'step_finish', sessionID: 's', part: { type: 'step-finish' } },
      ],
    ],
    [
      'antigravity',
      [
        { event: 'step_update', step_update: { step_type: 'user_input', text: 'the job' } },
        { event: 'step_update', step_update: { step_type: 'thinking', text_delta: 'hmm' } },
      ],
    ],
  ])("shows nothing for what it leaves out of %s's events", (_tool, events) => {
    expect(chatOf(...events)).toEqual([]);
    for (const event of events) expect(chatOf(event)).toEqual([]);
  });
});

const MODELS: Record<string, string> = {
  antigravity: 'gemini-3-pro',
  'claude-code': 'sonnet',
  codex: 'gpt-5',
  opencode: 'openai/gpt-5',
};

describe('the contract with the shipped adapters', () => {
  it.each(SHIPPED)(
    '%s has the required functions and passes its flags at full',
    async (tool) => {
      const loader = new PartsLoader({ home: tempDir() });
      const resolution = await loader.resolve('adapter', tool);
      expect(resolution).toBeDefined();
      const { part } = resolution!;
      const host = newHost();
      const has = await host.functions(part);
      expect(REQUIRED_FUNCTIONS.filter((fn) => !has.includes(fn))).toEqual([]);
      const flags = await callChecked(host, part, 'permissionFlags', [], PermissionFlagsSchema);
      const spec = { ...sampleSpec(MODELS[tool]!), lane: `${tool}/x`, tools: 'full' as const };
      for (const [fn, args] of [
        ['startCommand', [spec]],
        ['resumeCommand', [spec, 'session-1', 'go on']],
      ] as const) {
        const command = await callChecked(host, part, fn, [...args], TurnCommandSchema);
        expect(holds(command.args, flags), `${fn}: ${command.args.join(' ')}`).toBe(true);
      }
    },
    90_000,
  );
});

/** Only the functions every adapter needs, each doing the least. */
const bare = (without?: string): string =>
  REQUIRED_FUNCTIONS.filter((fn) => fn !== without)
    .map((fn) => `export function ${fn}() { return []; }`)
    .join('\n');

describe('the defaults', () => {
  it('answers for an adapter with only the required functions', async () => {
    const part = await loadedPart(tempDir(), 'bare', bare());
    const host = newHost();
    const output = { stdout: '', stderr: '', code: 0, signal: null, timedOut: false };
    const asked = new Set<string>();
    const ask = <S extends v.GenericSchema>(fn: string, args: unknown[], schema: S) => {
      asked.add(fn);
      return callChecked(host, part, fn, args, schema);
    };
    const run = sampleSpec('m');
    const needs = { servers: [], web: false, browser: false, adapters: {} };

    expect(await ask('supports', [], SupportsSchema)).toEqual([]);
    expect(await ask('testModel', [['a', 'b']], TestModelSchema)).toBe('a');
    expect(await ask('testModel', [[]], TestModelSchema)).toBeNull();
    expect(await ask('abilityConfig', [needs], AbilityConfigSchema)).toEqual({ args: [] });
    expect(await ask('parseTurn', [output], ParsedTurnSchema)).toEqual({
      actions: [],
      refusals: [],
    });
    const failed = { ...output, code: 3, stderr: 'it broke\n' };
    expect((await ask('parseTurn', [failed], ParsedTurnSchema)).failure).toEqual({
      kind: 'other',
      message: 'the turn failed (exit code 3): it broke',
    });
    expect(await ask('afterTurn', [run], ToolStepsSchema)).toEqual({});
    expect(await ask('parseUsage', [output, {}, null], UsageSchema)).toEqual({
      unit: 'runs',
      source: 'estimated',
      amounts: { runs: 1 },
    });
    expect(await ask('isLimitError', [output], LimitSchema)).toEqual({ limited: false });
    expect(await ask('quotaCheck', [], ToolStepsSchema)).toEqual({});
    expect(await ask('parseQuota', [{}], WindowSharesSchema)).toEqual([]);
    expect(await ask('cleanup', [run], ToolStepsSchema)).toEqual({});
    expect(await ask('userFiles', [], UserFilesSchema)).toEqual([]);
    expect([...asked].sort()).toEqual(Object.keys(ADAPTER_DEFAULTS).sort());
  }, 90_000);

  it('names a missing required function and check --tool', async () => {
    const part = await loadedPart(tempDir(), 'lacking', bare('permissionFlags'));
    const call = callChecked(newHost(), part, 'permissionFlags', [], PermissionFlagsSchema);
    await expect(call).rejects.toThrow(
      new RegExp(`no function permissionFlags.*${COMMAND} check --tool lacking`),
    );
  }, 90_000);
});

interface Step {
  step: string;
  result: string;
  text: string;
}

/** `check --tool fake` with your flags set, on a fake adapter passing flags as `passed` says. */
async function dontAskSteps(passed: string): Promise<Step[]> {
  const home = await folder();
  addFakeTool(home);
  const code = path.join(home, 'adapters', 'fake', 'index.js');
  const written = readFileSync(code, 'utf8');
  const before = "[...['--yes'], ";
  expect(written).toContain(before);
  writeFileSync(code, written.replace(before, `[...(${passed}), `));
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  try {
    await ledger.setLaneStates(
      FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, state: 'ready', reason: 'a test' })),
    );
    await ledger.as(ownerCaller('me')).setToolFlags('fake', ['--mine']);
  } finally {
    await ledger.close();
  }
  let stdout = '';
  let stderr = '';
  await main(['check', '--tool', 'fake', '--json', '--colony', home], {
    stdout: (chunk) => void (stdout += chunk),
    stderr: (chunk) => void (stderr += chunk),
    env: withoutAgentTools(process.env),
    cwd: home,
    homedir: homedir(),
  });
  expect(stdout, stderr).toContain('"steps"');
  const { steps } = JSON.parse(stdout.slice(stdout.indexOf('{'))) as { steps: Step[] };
  const asked = steps.filter((one) => one.step === "don't ask");
  expect(asked.length, stdout).toBeGreaterThan(0);
  return asked;
}

describe('your flags below the full tool level', () => {
  it('are noted, not failed, when the adapter passes them only at full', async () => {
    const steps = await dontAskSteps(
      "run.tools === undefined || run.tools === 'full' ? (run.dontAskFlags ?? ['--yes']) : ['--yes']",
    );
    const note = steps.find((one) => one.result === 'note');
    expect(note?.text).toContain('levels none, read, edit, shell');
    expect(steps.map((one) => one.result)).not.toContain('failed');
  }, 120_000);

  it('get no note when the adapter always passes them', async () => {
    const steps = await dontAskSteps("run.dontAskFlags ?? ['--yes']");
    expect(steps.map((one) => one.result)).not.toContain('note');
  }, 120_000);
});

describe('the lint rule on tool names', () => {
  const faults = async (code: string): Promise<string[]> => {
    const eslint = new ESLint({ cwd: REPO_DIR });
    const [result] = await eslint.lintText(code, { filePath: 'src/runs/x.ts' });
    return result!.messages.map((one) => one.ruleId ?? one.message);
  };

  it('refuses a string that is a shipped tool’s name, not a sentence holding it', async () => {
    for (const name of ['codex', 'claude-code', 'OpenCode', 'Antigravity']) {
      expect(await faults(`export const tool = '${name}';\n`)).toEqual(['adapters/no-tool-name']);
      expect(await faults(`export const said = 'we use ${name} for this';\n`)).toEqual([]);
    }
  }, 90_000);
});
