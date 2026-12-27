// A fake adapter for the run tests (P04): an adapter part in your colony that runs
// test/fixtures/fake-tool.mjs. Its lanes are named after what the fake tool does (`fake/report`,
// `fake/hang`, …), and its sessions are files named after the session in `sessions`.
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { COMMAND, COLONY_ENV, RUN_TOKEN_ENV } from '../src/name.js';
import { REPO_DIR, tempDir } from './helpers.js';
import { writePart } from './part-helpers.js';

export const FAKE_TOOL = path.join(REPO_DIR, 'test', 'fixtures', 'fake-tool.mjs');

/** The modes the fake tool knows; each is a lane `fake/<mode>`. */
export const FAKE_MODES = [
  'report',
  'print-report',
  'bad-report',
  'other-task',
  'silent',
  'redo',
  'totals',
  'limit',
  'limit-window',
  'login',
  'fail',
  'quiet',
  'hang',
  'secret',
  'env',
  'leak',
  'request',
  'request-stay',
  'wait-go',
  'memory',
  'spin',
  'refuse',
  'prompt',
  'leftover',
] as const;

/**
 * The file the fake tool's quota report (`--usage`) prints: `{"windows": [...]}`, as a test writes
 * it; with none, the tool reports nothing and a pool's next run is its probe.
 */
export function quotaFile(sessions: string): string {
  return path.join(sessions, 'quota.json');
}

function adapterCode(sessions: string, options: FakeOptions = {}): string {
  const flags = options.flags === false ? '[]' : "['--yes']";
  return `
const TOOL = ${JSON.stringify(FAKE_TOOL)};
const SESSIONS = ${JSON.stringify(sessions)};
const QUOTA = ${JSON.stringify(quotaFile(sessions))};
const MODES = ${JSON.stringify(FAKE_MODES)};
export function detect() {
  return { program: { command: 'antctl-fake-tool-not-on-path', paths: [TOOL] }, commands: [{ id: 'version', args: ['--version'] }] };
}
export function parseDetect(input) {
  if (!input.found) return { status: 'not-installed', models: [], pools: [], fix: 'install it' };
  return {
    status: 'ready', version: '1.0.0',
    models: MODES.map((model) => ({ model, vendor: 'fakeco', tier: model === 'report' ? 'cheap' : 'mid', strengths: [], pool: 'fake-plan' })),
    pools: [{ name: 'fake-plan', windows: [{ period: '5h', source: 'reported' }] }],
  };
}
export function supports() { return ['program', 'tool-server', 'credential', 'web'${options.browser ? ", 'browser'" : ''}]; }
export function testModel(models) { return models.includes('report') ? 'report' : null; }
export function permissionFlags() { return ['--yes']; }
export function abilityConfig(needs) { return { args: [], files: [{ path: 'fake/needs.json', content: JSON.stringify(needs) }] }; }
const common = (run) => [...${flags}, '--model', run.model, '--sessions', SESSIONS, '--dir', run.dir, '--command', ${JSON.stringify(COMMAND)}, '--token-env', ${JSON.stringify(RUN_TOKEN_ENV)}, '--colony-env', ${JSON.stringify(COLONY_ENV)}, ...(run.effort ? ['--effort', run.effort] : [])];
export function startCommand(run) {
  return { args: [...common(run), '--session', 'fake-' + run.uuid], stdin: run.prompt, env: { FAKE_SETTING: 'on' }, files: [{ path: 'fake/config.json', content: '{}' }, ...abilityConfig(run.needs ?? { servers: [], web: false, browser: false, adapters: {} }).files], session: 'fake-' + run.uuid };
}
export function resumeCommand(run, session, message) {
  return { args: [...common(run), '--session', session, '--resume'], stdin: message, env: { FAKE_SETTING: 'on' }, files: [{ path: 'fake/config.json', content: '{}' }, ...abilityConfig(run.needs ?? { servers: [], web: false, browser: false, adapters: {} }).files] };
}
${
  options.takeOver === false
    ? ''
    : `export function interactiveCommand(run, options) {
  if (run.kind !== 'desk') {
    return { args: ['--takeover', '--session', options.session, '--token-env', ${JSON.stringify(RUN_TOKEN_ENV)}], env: { FAKE_SETTING: 'on' } };
  }
  if (options.session === undefined && ${options.firstTurn === true}) return { firstTurn: true };
  const session = options.session ?? 'fake-' + run.uuid;
  return {
    args: ['--interactive', '--model', run.model, '--sessions', SESSIONS, '--session', session, '--context', options.contextFile, '--command', ${JSON.stringify(COMMAND)}, '--token-env', ${JSON.stringify(RUN_TOKEN_ENV)}, '--colony-env', ${JSON.stringify(COLONY_ENV)}, ...(options.session === undefined ? [] : ['--resume'])],
    env: { FAKE_SETTING: 'on' },
    files: [{ path: 'fake/config.json', content: '{}' }],
    ...(options.session === undefined ? { session } : {}),
  };
}`
}
function events(stdout) {
  return stdout.split('\\n').filter((l) => l.startsWith('{')).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
}
export function parseTurn(output) {
  const all = events(output.stdout);
  const turn = { actions: [], refusals: [] };
  const session = all.find((e) => e.type === 'session');
  if (session) turn.session = session.id;
  for (const e of all) if (e.type === 'refusal') turn.refusals.push(e.text);
  for (const e of all) if (e.type === 'action') turn.actions.push({ kind: e.kind, text: e.text, ...(e.ok === undefined ? {} : { ok: e.ok }), ...(e.writes ? { writes: e.writes } : {}) });
  const error = all.find((e) => e.type === 'error');
  if (error && error.kind === 'login') turn.failure = { kind: 'login', message: error.message };
  else if (all.length === 0 && output.code !== 0) turn.failure = { kind: 'adapter', message: output.stderr.trim() || 'no output' };
  return turn;
}
export function parseReport(output) {
  const final = events(output.stdout).filter((e) => e.type === 'final').at(-1);
  return { text: final ? final.text : null };
}
export function afterTurn() { return ${options.badSteps ? "{ files: [{ dir: 'x', newest: 12 }] }" : '{}'}; }
export function parseUsage(output, after, previous) {
  const usage = events(output.stdout).find((e) => e.type === 'usage');
  if (usage && usage.totals) {
    // Running totals: the turn is the difference from the previous ones.
    const amounts = {};
    for (const [key, total] of Object.entries(usage.totals)) amounts[key] = Math.max(0, total - ((previous || {})[key] || 0));
    return { unit: 'tokens', source: 'reported', amounts, totals: usage.totals };
  }
  return usage ? { unit: 'tokens', source: 'reported', amounts: { input: usage.input, output: usage.output }, windows: usage.windows ?? [{ name: 'five_hour', period: '5h', used: 0.25, resetsAt: '2030-01-01T05:00:00.000Z' }] } : null;
}
export function isLimitError(output) {
  const limit = events(output.stdout).find((e) => e.type === 'limit');
  return limit ? { limited: true, resetAt: limit.resetAt, message: limit.message } : { limited: false };
}
export function quotaCheck() {
  return { commands: [{ id: 'usage', args: ['--usage', QUOTA] }] };
}
export function parseQuota(after) {
  try { return JSON.parse(after.outputs.usage.stdout).windows ?? []; } catch { return []; }
}
export function cleanup(run) {
  return run.session ? { files: [{ dir: SESSIONS, depth: 1 }] } : {};
}
export function userFiles() { return []; }
export function finalText(output) {
  const final = events(output.stdout).filter((e) => e.type === 'final').at(-1);
  return { text: final ? final.text : null };
}
export function sessionRecord(run, session) { return { files: [{ dir: SESSIONS, depth: 1 }] }; }
export function sessionUsage(run, input) {
  const read = (side) => {
    const file = side.files.find((one) => one.path.endsWith('.json'));
    try { return file ? JSON.parse(file.content).usage : undefined; } catch { return undefined; }
  };
  const after = read(input.after);
  if (!after) return null;
  const before = read(input.before) ?? { input: 0, output: 0 };
  return { unit: 'tokens', source: 'reported', amounts: { input: after.input - before.input, output: after.output - before.output } };
}
`;
}

/**
 * The fake adapter's options: `flags: false` makes its turns lack its "don't ask" flags,
 * `takeOver: false` leaves out its interactive command, and `firstTurn` makes a new desk session
 * open with a headless first turn.
 */
export interface FakeOptions {
  flags?: boolean;
  takeOver?: boolean;
  browser?: boolean;
  firstTurn?: boolean;
  /** What it asks to read after a turn is more than the contract allows. */
  badSteps?: boolean;
  /** Its name and its lanes' tool, `fake` by default; a built-in adapter's name overrides that one. */
  tool?: string;
}

/**
 * Adds the fake adapter to `home` and its lanes and pool to lanes.toml; returns the folder its
 * sessions go in. `flags: false` makes an adapter whose turns lack its "don't ask" flags, and
 * `takeOver: false` one with no take-over command.
 */
export function addFakeTool(home: string, options: FakeOptions = {}): { sessions: string } {
  const sessions = path.join(tempDir(), 'fake-sessions');
  mkdirSync(sessions, { recursive: true });
  const tool = options.tool ?? 'fake';
  writePart(home, tool, { code: adapterCode(sessions, options) });
  const lanes = FAKE_MODES.map(
    (mode) =>
      `[lanes."fake/${mode}"]\ntool = "${tool}"\nmodel = "${mode}"\nvendor = "fakeco"\npool = "fake-plan"\ntier = "${mode === 'report' ? 'cheap' : 'mid'}"\n`,
  ).join('\n');
  appendFileSync(
    path.join(home, 'lanes.toml'),
    `\n${lanes}\n[pools.fake-plan]\nspare_threshold = 70\n\n[[pools.fake-plan.windows]]\nperiod = "5h"\nsource = "reported"\n`,
  );
  return { sessions };
}
