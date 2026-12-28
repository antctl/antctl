// P03 phase 4: the adapter interface (ADR-0017, ADR-0020; FR-08.12, FR-08.13, FR-15.09): `detect`
// returns commands, the harness finds the program (through npm shims) and runs them without a
// shell, the adapter's parser reads the output in the modification host, and a result that breaks
// the contract is refused.
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NEED_KINDS } from '../src/abilities/needs.js';
import { ADAPTER_FUNCTIONS } from '../src/adapters/contract.js';
import { detectTool, detectTools } from '../src/adapters/detect.js';
import { ModHost } from '../src/host/client.js';
import { PartsLoader } from '../src/mods/loader.js';
import { resolveProgram } from '../src/proc/resolve.js';
import { runProgram } from '../src/proc/run.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { tempDir } from './helpers.js';
import { loadedPart, writePart } from './part-helpers.js';

const WIN = process.platform === 'win32';
const BASE = DEFAULT_SETTINGS.runs.baseEnvironment;

const hosts: ModHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
});
function newHost(): ModHost {
  const host = new ModHost({ env: { ...process.env } });
  hosts.push(host);
  return host;
}

/**
 * A fake agent tool installed the way npm does it: a JS entry in a package, with a `.cmd` shim
 * on Windows and a link to the entry script (which has a node shebang) elsewhere. It prints what it was given.
 */
function fakeTool(name = 'faketool'): { bin: string; script: string } {
  const prefix = tempDir();
  const pkg = path.join(prefix, 'node_modules', name);
  mkdirSync(path.join(pkg, 'bin'), { recursive: true });
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name, bin: `bin/${name}.js` }));
  const script = path.join(pkg, 'bin', `${name}.js`);
  writeFileSync(
    script,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  if (args[0] === '--version') console.log('${name} 4.5.6');
  else if (args[0] === 'whoami') { process.stderr.write('not logged in\\n'); process.exit(1); }
  else if (args[0] === 'sleep') setTimeout(() => {}, 60000);
  else console.log(JSON.stringify({ args, input, pwd: process.env.PWD, flag: process.env.FAKE_FLAG, cwd: process.cwd(), secret: process.env.FAKE_SECRET ?? null }));
});
`,
  );
  if (WIN) {
    writeFileSync(
      path.join(prefix, `${name}.cmd`),
      `@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\${name}\\bin\\${name}.js" %*\r\n`,
    );
  } else {
    chmodSync(script, 0o755);
    // What npm does: a link on PATH to the package's entry script.
    symlinkSync(script, path.join(prefix, name));
  }
  return { bin: prefix, script };
}

/** The required functions that detecting a tool doesn't call. */
const REST = `
export function startCommand() { return { args: [], stdin: '' }; }
export function resumeCommand() { return { args: [], stdin: '' }; }
export function parseReport() { return { text: null }; }
export function permissionFlags() { return []; }
`;

/** An adapter for the fake tool; `parse` is the body of parseDetect(input). */
function fakeAdapter(parse: string, plan?: string): string {
  return `
export function detect() {
  return ${
    plan ??
    `{
    program: { command: 'faketool' },
    env: { FAKE_FLAG: 'true', PWD: '\${cwd}' },
    commands: [
      { id: 'version', args: ['--version'] },
      { id: 'login', args: ['whoami'] },
      { id: 'models', args: ['list', 'models'], stdin: 'hello stdin', timeoutSeconds: 20 },
    ],
  }`
  };
}
export function parseDetect(input) { ${parse} }
export function supports() { return ['program']; }
${REST}`;
}

const PARSE_ALL = `
  if (!input.found) return { status: 'not-installed', models: [], pools: [], fix: 'install faketool' };
  const seen = JSON.parse(input.outputs.models.stdout);
  return {
    status: input.outputs.login.code === 0 ? 'ready' : 'not-logged-in',
    fix: 'run faketool login',
    version: input.outputs.version.stdout.trim().split(' ')[1],
    models: [{ model: 'm1', name: JSON.stringify(seen), vendor: 'acme', tier: 'cheap', strengths: [], pool: 'acme-plan' }],
    pools: [{ name: 'acme-plan', windows: [{ period: 'daily', source: 'default' }] }],
  };
`;

describe("finding a tool's program (ADR-0020)", () => {
  it('follows an npm shim to node plus its entry script, without a shell', () => {
    const { bin, script } = fakeTool();
    const found = resolveProgram({ command: 'faketool' }, { PATH: bin });
    expect(found?.prefix).toEqual([script]);
    expect(found?.program).toBe(process.execPath);
  });

  it('uses the native program a package ships instead of node, where the adapter names it', () => {
    const { bin, script } = fakeTool();
    const pkg = path.dirname(path.dirname(script));
    const native = path.join(pkg, 'vendor', WIN ? 'faketool.exe' : 'faketool-native');
    mkdirSync(path.dirname(native), { recursive: true });
    writeFileSync(native, '');
    const found = resolveProgram(
      { command: 'faketool', native: ['vendor/missing.exe', path.relative(pkg, native)] },
      { PATH: bin },
    );
    expect(found).toMatchObject({ program: native, prefix: [] });
  });

  it.skipIf(!WIN)(
    "starts a shim's native target directly, and finds a program in a known place",
    () => {
      const bin = tempDir();
      const exe = path.join(bin, 'node_modules', '@x', 'tool', 'bin', 'tool.exe');
      mkdirSync(path.dirname(exe), { recursive: true });
      writeFileSync(exe, '');
      writeFileSync(
        path.join(bin, 'tool.cmd'),
        '@ECHO off\r\n"%dp0%\\node_modules\\@x\\tool\\bin\\tool.exe"   %*\r\n',
      );
      expect(resolveProgram({ command: 'tool' }, { PATH: bin })).toMatchObject({
        program: exe,
        prefix: [],
      });
      const elsewhere = tempDir();
      const agy = path.join(elsewhere, 'agy', 'bin', 'agy.exe');
      mkdirSync(path.dirname(agy), { recursive: true });
      writeFileSync(agy, '');
      const spec = { command: 'agy', paths: ['${LOCALAPPDATA}/agy/bin/agy.exe'] };
      expect(resolveProgram(spec, { PATH: bin, LOCALAPPDATA: elsewhere })?.program).toBe(agy);
      expect(resolveProgram(spec, { PATH: bin })).toBeUndefined();
    },
  );

  it('finds nothing for a tool that is not on the path', () => {
    expect(resolveProgram({ command: 'faketool' }, { PATH: tempDir() })).toBeUndefined();
  });

  // FR-08.13 on this machine: each installed tool's npm shim leads to its native program.
  it.skipIf(!WIN)('finds the real program of each agent tool installed here', () => {
    const specs = [
      { command: 'claude' },
      {
        command: 'codex',
        native: [
          'node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe',
        ],
      },
      { command: 'opencode' },
      { command: 'agy', paths: ['${LOCALAPPDATA}/agy/bin/agy.exe'] },
    ];
    for (const spec of specs) {
      const found = resolveProgram(spec, process.env);
      if (!found) continue; // not installed here
      expect([spec.command, found.prefix]).toEqual([spec.command, []]);
      expect(found.program).toMatch(new RegExp(`${spec.command}\\.exe$`, 'i'));
      expect(existsSync(found.program)).toBe(true);
    }
  });
});

describe('the shared spawn helper', () => {
  it('passes stdin, the environment and the folder, and stops a program at its time limit', async () => {
    const { script } = fakeTool();
    const cwd = tempDir();
    const ok = await runProgram({
      program: process.execPath,
      args: [script, 'echo'],
      env: { FAKE_FLAG: 'yes', ...(WIN ? { SystemRoot: process.env.SystemRoot ?? '' } : {}) },
      cwd,
      stdin: 'some input',
      timeoutMs: 10_000,
    });
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({
      args: ['echo'],
      input: 'some input',
      flag: 'yes',
    });
    const slow = await runProgram({
      program: process.execPath,
      args: [script, 'sleep'],
      env: {},
      cwd,
      timeoutMs: 500,
    });
    expect(slow.timedOut).toBe(true);
    expect(slow.ms).toBeLessThan(10_000);
    const missing = await runProgram({
      program: path.join(cwd, 'nope'),
      args: [],
      env: {},
      cwd,
      timeoutMs: 1000,
    });
    expect(missing.error).toMatch(/ENOENT/);
  });
});

describe('detecting a tool through its adapter (FR-15.09)', () => {
  it('runs the commands the adapter asks for and hands their output to its parser', async () => {
    const { bin } = fakeTool();
    const part = await loadedPart(tempDir(), 'fake', fakeAdapter(PARSE_ALL));
    const cwd = tempDir();
    const report = await detectTool('fake', part, {
      host: newHost(),
      env: { ...process.env, PATH: bin, FAKE_SECRET: 'never passed' },
      baseEnvironment: BASE,
      cwd,
    });
    expect(report).toMatchObject({
      tool: 'fake',
      label: 'Tool fake',
      source: 'built-in',
      status: 'not-logged-in',
      version: '4.5.6',
      fix: 'run faketool login',
      pools: [{ name: 'acme-plan' }],
    });
    const seen = JSON.parse(report.models[0]?.name ?? '{}') as Record<string, unknown>;
    expect(seen).toMatchObject({
      args: ['list', 'models'],
      input: 'hello stdin',
      flag: 'true',
      pwd: cwd,
      secret: null,
    });
  });

  it('says not installed when the program is hidden from the path', async () => {
    const part = await loadedPart(tempDir(), 'fake', fakeAdapter(PARSE_ALL));
    const report = await detectTool('fake', part, {
      host: newHost(),
      env: { PATH: tempDir() },
      baseEnvironment: BASE,
    });
    expect(report).toMatchObject({ status: 'not-installed', fix: 'install faketool' });
  });

  it('refuses an adapter whose detect plan or result breaks the contract', async () => {
    const { bin } = fakeTool();
    const env = { PATH: bin };
    const cases: [string, string | undefined, RegExp][] = [
      [
        PARSE_ALL,
        `{ program: { command: 'faketool' }, commands: [] }`,
        /detect returned data that doesn't fit: commands: /,
      ],
      [
        PARSE_ALL,
        `{ program: { command: 'a b' }, commands: [{ id: 'x', args: [] }] }`,
        /program\.command: must be a plain command name/,
      ],
      [`return { status: 'ready', models: [], pools: [], extra: 1 }`, undefined, /^$/],
      [
        `return { status: 'gone', models: [], pools: [] }`,
        undefined,
        /parseDetect returned data that doesn't fit: status/,
      ],
      [
        `return { status: 'not-logged-in', models: [], pools: [] }`,
        undefined,
        /a gap needs its fix/,
      ],
      [
        `return { status: 'ready', models: [{ model: 'm', vendor: 'v', tier: 'mid', strengths: [], pool: 'nowhere' }], pools: [] }`,
        undefined,
        /every model's pool must be in pools/,
      ],
      [`throw new Error('parser broke')`, undefined, /parseDetect threw: parser broke/],
    ];
    for (const [parse, plan, message] of cases) {
      const part = await loadedPart(tempDir(), 'fake', fakeAdapter(parse, plan));
      const report = await detectTool('fake', part, {
        host: newHost(),
        env,
        baseEnvironment: BASE,
      });
      if (message.source === '^$') {
        expect(report.status).toBe('ready');
        continue;
      }
      expect(report.status).toBe('error');
      expect(report.message).toMatch(message);
      expect(report.models).toEqual([]);
    }
  });

  it('detects every adapter the loader resolves, yours overriding the built-in one', async () => {
    const { bin } = fakeTool();
    const home = tempDir();
    const builtIn = tempDir();
    writePart(builtIn, 'fake', {
      code: fakeAdapter(
        `return { status: 'not-installed', models: [], pools: [], fix: 'built-in' }`,
      ),
    });
    writePart(builtIn, 'other', {
      code: fakeAdapter(`return { status: 'not-installed', models: [], pools: [], fix: 'other' }`),
    });
    writePart(home, 'fake', { code: fakeAdapter(PARSE_ALL) });
    const loader = new PartsLoader({ home, builtInDir: builtIn });
    const reports = await detectTools(loader, {
      host: newHost(),
      env: { PATH: bin },
      baseEnvironment: BASE,
    });
    expect(reports.map((r) => [r.tool, r.source, r.status])).toEqual([
      ['fake', 'your colony', 'not-logged-in'],
      ['other', 'built-in', 'not-installed'],
    ]);
  });
});

describe('the contract (ADR-0017)', () => {
  it('declares every adapter function (P04 adds the run functions, P11 the interactive ones, P16 the history source, P21 the ask flags, P22 trim, P79 your own setup, and the reviewer a tool has itself)', () => {
    expect(Object.keys(ADAPTER_FUNCTIONS)).toEqual([
      'detect',
      'parseDetect',
      'supports',
      'testModel',
      'startCommand',
      'resumeCommand',
      'sessionCheck',
      'interactiveCommand',
      'ownSetup',
      'reviewer',
      'reviewResult',
      'abilityConfig',
      'permissionFlags',
      'askFlags',
      'trim',
      'parseTurn',
      'parseReport',
      'afterTurn',
      'parseUsage',
      'isLimitError',
      'quotaCheck',
      'parseQuota',
      'cleanup',
      'userFiles',
      'sessionRecord',
      'sessionUsage',
      'finalText',
      'historySource',
      'trustFolder',
      'parseSession',
    ]);
  });

  it('every shipped adapter has every function (but the few it has no use for) and turns on every kind of ability need (NFR-07)', async () => {
    // Everything the harness does goes through these functions and the `antctl` command, so a
    // feature that works on one shipped agent tool works on each.
    for (const tool of ['claude-code', 'codex', 'opencode', 'antigravity']) {
      const adapter = (await import(`../src/parts/adapters/${tool}/index.ts`)) as Record<
        string,
        unknown
      >;
      const missing = Object.keys(ADAPTER_FUNCTIONS).filter(
        (name) => typeof adapter[name] !== 'function',
      );
      // Only OpenCode makes a new session silently when the one to go on in is gone; OpenCode and
      // Antigravity have no reviewer of their own; only Codex keeps its findings outside the answer.
      const without = {
        'claude-code': ['sessionCheck', 'reviewResult'],
        codex: ['sessionCheck'],
        opencode: ['reviewer', 'reviewResult'],
        antigravity: ['sessionCheck', 'reviewer', 'reviewResult'],
      }[tool];
      expect(missing, tool).toEqual(without);
      expect((adapter.supports as () => string[])().sort(), tool).toEqual([...NEED_KINDS].sort());
    }
  });
});
