// The built-in Antigravity CLI adapter (ADR-0017): detection, the abilities it supports, a turn's
// command line, the readers of its output, and cleanup. It only describes; the harness runs every
// command. Detection makes no model call: `--version`,
// `usage --json` (the only login check there is: it answers with the weekly quota, from the quota
// API) and `models` (tab-separated text). Every call sets AGY_CLI_DISABLE_AUTO_UPDATE=true (exactly
// `true`), or the tool starts its background updater (P02 trials). This file is self-contained, so
// a copy in your colony's adapters/antigravity/ works as it is.
import type {
  AbilityConfig,
  AdapterModule,
  AfterTurnInput,
  CommandOutput,
  DetectInput,
  DetectPlan,
  DetectResult,
  HistorySource,
  InteractiveCommand,
  InteractiveOptions,
  Limit,
  ModelInfo,
  OwnPlaces,
  ParsedSession,
  ParsedTurn,
  PoolInfo,
  ReportedWindow,
  ReportText,
  RunNeeds,
  RunSpec,
  SessionRecordInput,
  Supports,
  ToolLevel,
  ToolSteps,
  Trim,
  TurnCommand,
  TurnOutput,
  Usage,
  TrustEdit,
  TrustInput,
} from '../../../adapters/contract.js';

const VENDOR = 'google';
const DEFAULT_POOL = 'antigravity-plan';
const INSTALL = 'install the Antigravity CLI (agy) from Google Antigravity, then run it once';
const LOGIN = 'start `agy` once and sign in with your Google account';

interface Known {
  match: RegExp;
  /** The company behind the model, when it isn't Google. */
  vendor?: string;
  tier: ModelInfo['tier'];
  strengths: string[];
}

/**
 * The models this adapter knows (FR-08.06), by their id without the effort suffix: a run's effort
 * picks the level (ADR-0017), so one lane covers every level. Its plan also pays for other
 * companies' models, so each is a lane too (FR-08.07), with the tier its own vendor's adapter gives.
 */
export const MODELS: readonly Known[] = [
  { match: /^gemini-/, tier: 'strong', strengths: ['coding', 'planning', 'research'] },
  {
    match: /^claude-opus-/,
    vendor: 'anthropic',
    tier: 'strong',
    strengths: ['coding', 'planning', 'review'],
  },
  {
    match: /^claude-fable-/,
    vendor: 'anthropic',
    tier: 'strong',
    strengths: ['planning', 'review', 'writing'],
  },
  { match: /^claude-sonnet-/, vendor: 'anthropic', tier: 'mid', strengths: ['coding', 'review'] },
  {
    match: /^claude-haiku-/,
    vendor: 'anthropic',
    tier: 'cheap',
    strengths: ['small-edits', 'summaries'],
  },
  { match: /^gpt-.*-astra$/, vendor: 'openai', tier: 'strong', strengths: ['coding', 'planning'] },
  { match: /^gpt-.*-(sol|terra)$/, vendor: 'openai', tier: 'mid', strengths: ['coding'] },
  {
    match: /^gpt-.*-luna$/,
    vendor: 'openai',
    tier: 'cheap',
    strengths: ['small-edits', 'summaries'],
  },
];

/** The company behind a model it doesn't know, by its id. */
function vendorOf(model: string): string {
  if (model.startsWith('claude-')) return 'anthropic';
  if (model.startsWith('gpt-')) return 'openai';
  return VENDOR;
}

/** The effort scale (ADR-0017). `agy models` lists one id per level, the level as its suffix. */
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
type Level = (typeof EFFORTS)[number];

/** A listed id's model and level: `gemini-4-hydrogen-low` is `gemini-4-hydrogen` at `low`. */
export function splitLevel(id: string): { model: string; level?: Level } {
  const level = EFFORTS.find((effort) => id.endsWith(`-${effort}`));
  return level ? { model: id.slice(0, -level.length - 1), level } : { model: id };
}

const ran = (output: CommandOutput | undefined): output is CommandOutput =>
  output !== undefined && output.error === undefined && !output.timedOut;

function why(output: CommandOutput | undefined): string {
  if (output === undefined) return 'it did not run';
  if (output.error !== undefined) return output.error;
  if (output.timedOut) return 'it timed out';
  const line = `${output.stderr}\n${output.stdout}`.split('\n').find((text) => text.trim());
  return line?.trim().slice(0, 200) ?? `exit code ${output.code}`;
}

export function detect(): DetectPlan {
  return {
    program: {
      command: 'agy',
      // Its installer puts a native program here, not always on PATH.
      paths: ['${LOCALAPPDATA}/agy/bin/agy.exe', '${HOME}/.local/bin/agy'],
    },
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    commands: [
      { id: 'version', args: ['--version'], timeoutSeconds: 20 },
      { id: 'usage', args: ['usage', '--json'], timeoutSeconds: 30 },
      { id: 'models', args: ['models'], timeoutSeconds: 30 },
    ],
  };
}

/** `id<TAB>name` lines from `agy models`. */
export function modelsFrom(stdout: string): { id: string; name?: string }[] {
  const out: { id: string; name?: string }[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const [id, name] = line.split('\t').map((part) => part.trim());
    if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) continue;
    out.push(name ? { id, name } : { id });
  }
  return out;
}

interface Group {
  pool: string;
  /** The model names the group says it holds. */
  holds: string[];
  periods: PoolInfo['windows'];
}

const PERIODS: Record<string, PoolInfo['windows'][number]['period']> = {
  five_hour: '5h',
  '5h': '5h',
  daily: 'daily',
  weekly: 'weekly',
  monthly: 'monthly',
};

/** The pool a quota group of `usage --json` is, by its name. */
function poolOfGroup(name: unknown): string {
  const slug = (typeof name === 'string' ? name : 'plan')
    .toLowerCase()
    .replace(/\bmodels?\b/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return slug ? `antigravity-${slug}` : DEFAULT_POOL;
}

/** The quota groups in `usage --json`; undefined when it isn't a successful answer. */
export function groupsFrom(stdout: string): Group[] | undefined {
  let parsed: {
    status?: unknown;
    command?: { data?: { groups?: unknown } };
  };
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch {
    return undefined;
  }
  if (parsed.status !== 'SUCCESS') return undefined;
  const groups = Array.isArray(parsed.command?.data?.groups) ? parsed.command.data.groups : [];
  return groups.map((raw) => {
    const group = raw as { name?: unknown; description?: unknown; buckets?: unknown };
    const description = typeof group.description === 'string' ? group.description : '';
    const holds = (/:\s*(.+)$/.exec(description)?.[1] ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    const periods: PoolInfo['windows'] = [];
    for (const raw of buckets) {
      const bucket = raw as { id?: unknown; window?: unknown };
      const period = PERIODS[String(bucket.window)];
      // Named as `parseUsage` names its report: the bucket's id.
      const name = typeof bucket.id === 'string' ? bucket.id : 'quota';
      if (period && !periods.some((w) => w.name === name)) {
        periods.push({ name, period, source: 'reported' });
      }
    }
    return { pool: poolOfGroup(group.name), holds, periods };
  });
}

interface Model {
  id: string;
  name?: string;
  levels: Level[];
}

/**
 * The listed ids as models, one per id without its level suffix, with the levels seen (lowest
 * first) and the name without its `(Low)`-style ending.
 */
export function byModel(listed: readonly { id: string; name?: string }[]): Model[] {
  const models = new Map<string, Model>();
  for (const { id, name } of listed) {
    const { model, level } = splitLevel(id);
    let entry = models.get(model);
    if (!entry) {
      entry = { id: model, levels: [] };
      const plain = level ? name?.replace(/\s*\([^)]*\)\s*$/, '') : name;
      if (plain) entry.name = plain;
      models.set(model, entry);
    }
    if (level && !entry.levels.includes(level)) entry.levels.push(level);
  }
  for (const model of models.values()) {
    model.levels = EFFORTS.filter((effort) => model.levels.includes(effort));
  }
  return [...models.values()];
}

function modelInfo(model: Model, groups: Group[]): ModelInfo {
  const entry = MODELS.find((m) => m.match.test(model.id));
  const group =
    groups.find((g) => g.holds.some((held) => model.name?.startsWith(held))) ?? groups[0];
  const info: ModelInfo = {
    model: model.id,
    vendor: entry?.vendor ?? vendorOf(model.id),
    tier: entry?.tier ?? 'unconfirmed',
    efforts: model.levels,
    strengths: [...(entry?.strengths ?? [])],
    pool: group?.pool ?? DEFAULT_POOL,
  };
  if (model.name) info.name = model.name;
  return info;
}

export function parseDetect(input: DetectInput): DetectResult {
  if (!input.found) return { status: 'not-installed', models: [], pools: [], fix: INSTALL };
  const { version, usage, models } = input.outputs;
  if (!ran(version) || version.code !== 0) {
    return {
      status: 'not-installed',
      models: [],
      pools: [],
      fix: `reinstall the Antigravity CLI: \`agy --version\` failed (${why(version)})`,
    };
  }
  const result: DetectResult = { status: 'ready', models: [], pools: [] };
  const number = /\d+\.\d+\.\d+/.exec(version.stdout)?.[0];
  if (number) result.version = number;
  const groups = ran(usage) && usage.code === 0 ? groupsFrom(usage.stdout) : undefined;
  if (!groups)
    return { ...result, status: 'not-logged-in', fix: `${LOGIN} (\`agy usage\`: ${why(usage)})` };
  const listed = ran(models) && models.code === 0 ? modelsFrom(models.stdout) : [];
  result.models = byModel(listed).map((model) => modelInfo(model, groups));
  // Said plainly, so a missed list doesn't leave its models out unsaid (R05 m4).
  if (!ran(models) || models.code !== 0) {
    result.partial = `its model list didn't answer (${why(models)}), so none of its models were added`;
  }
  // Windows come from the tool's own report (ADR-0030): `usage --json` names each bucket's window.
  const pools = new Map<string, PoolInfo>();
  for (const model of result.models) {
    if (pools.has(model.pool)) continue;
    const group = groups.find((g) => g.pool === model.pool);
    pools.set(model.pool, {
      name: model.pool,
      windows:
        group && group.periods.length > 0
          ? group.periods
          : [{ name: 'quota', period: 'weekly', source: 'reported' }],
    });
  }
  result.pools = [...pools.values()];
  return result;
}

/**
 * The kinds of ability need it can turn on (FR-08.16): its own web tools are always on, so it
 * gives `web`, but can't take it away (its manifest's `skips_web_tools = false`).
 */
export function supports(): Supports {
  return ['program', 'tool-server', 'browser', 'credential', 'web'];
}

// Running a turn (ADR-0017, ADR-0020, ADR-0021, ADR-0030; P02 trials T2–T8). With no `-p`, the
// prompt is read from stdin; stream-json events out; the session id is the first event's
// `conversation_id`, resumed with `--conversation`. The tool's whole home is the task's own
// (`runs/<task-id>/home/`, through USERPROFILE and HOME): its login is in the OS credential store,
// so it still works, and none of your setup loads. The start-up context is that home's
// `.gemini/GEMINI.md`, read again every turn. Usage in the stream is the conversation's running
// total; the window shares come from `usage --json`, read after the turn.

/** "Don't ask" (ADR-0021); without it a command is refused at once in a headless run. */
const DONT_ASK = ['--dangerously-skip-permissions'];

/**
 * "Ask first" (P21 part 1), in its interactive mode when auto-approve is off: its own default
 * `agentMode` is `auto` (agy 1.5.31), so the settings are passed, as one argument of JSON.
 */
const ASK = ['--settings', '{"agentMode":"","toolPermission":"request-review"}'];

/** Gemini's fast and cheap kinds, by their id. */
const FAST = /^gemini-.*(hydrogen|flash)/;

/**
 * The test model (ADR-0017): a fast and cheap Gemini, else the first model (a test task runs at
 * `low`); of lanes added by hand with a level in their id, a `-low` one, else none.
 */
export function testModel(models: string[]): string | null {
  const plain = models.filter((model) => splitLevel(model).level === undefined);
  const from =
    plain.length > 0 ? plain : models.filter((model) => splitLevel(model).level === 'low');
  return from.find((model) => FAST.test(model)) ?? from[0] ?? null;
}

export function permissionFlags(): string[] {
  return [...DONT_ASK];
}

export function askFlags(): string[] {
  return [...ASK];
}

const HOME = '~/.gemini/config';

/** Where Antigravity keeps what you and a project set up, and what a run can get of it. */
export function ownSetup(): OwnPlaces {
  const json = 'json';
  return {
    project: {
      skills: ['.agents/skills', '.agent/skills'],
      subagents: ['.agents/agents'],
      tables: [
        { kind: 'server', file: '.agents/mcp_config.json', format: json, key: 'mcpServers' },
        { kind: 'hook', file: '.agents/hooks.json', format: json, key: 'hooks' },
      ],
    },
    personal: {
      skills: [
        `${HOME}/skills`,
        '~/.agents/skills',
        '~/.gemini/antigravity-cli/skills',
        '~/.gemini/skills',
      ],
      subagents: [`${HOME}/agents`],
      plugins: [`${HOME}/plugins`],
      instructions: ['~/.gemini/GEMINI.md', '~/.gemini/AGENTS.md', `${HOME}/rules`],
      tables: [
        { kind: 'server', file: `${HOME}/mcp_config.json`, format: json, key: 'mcpServers' },
        { kind: 'hook', file: `${HOME}/hooks.json`, format: json, key: 'hooks' },
      ],
    },
    // Its home is the task's own: of yours it gets what antctl hands it.
    loads: { project: [], all: ['server', 'instructions'] },
    named: ['server'],
    belowFull: ['instructions'],
    moved: true,
    leaves: ['server'],
  };
}

/** The start-up context, with your own instructions when the run gets them. */
const contextOf = (run: RunSpec): string =>
  run.own?.instructions
    ? `${run.contextText.trimEnd()}\n\n## Your owner's own instructions\n\n${run.own.instructions}\n`
    : run.contextText;

/**
 * Turning abilities on (ADR-0017, P08 point 0.4): the run's tool servers as `mcpServers` in the
 * per-task home's `.gemini/config/mcp_config.json`, where the tool reads them (P02 T6: that home is
 * the tool's whole home, so no other server loads). Its web tools have no switch.
 */
export function abilityConfig(needs: RunNeeds): AbilityConfig {
  const mcpServers = Object.fromEntries(
    needs.servers.map((server) => [
      server.name,
      { command: server.command, args: server.args, env: server.env },
    ]),
  );
  return {
    args: [],
    files: [
      {
        path: 'home/.gemini/config/mcp_config.json',
        content: `${JSON.stringify({ mcpServers }, null, 2)}\n`,
      },
    ],
  };
}

const join = (run: RunSpec, ...parts: string[]): string =>
  [run.dir, ...parts].join(run.platform === 'win32' ? '\\' : '/');

/**
 * What it can trim (P22): its base, by a custom agent file with `excludeDefaultComponents`, and
 * its tools exactly, by the file's `tools:` list (checked on agy 1.5.31).
 */
export function trim(): Trim {
  // Its slim base is the agent file, which must name its tools, so not at `full`: `agent()`.
  return { base: true, tools: 'exact', baseAtFull: false, lists: false };
}

/**
 * The tool names of each level below `full` (P22). Only these names are used: an unknown tool
 * name in the agent file hangs agy. Its `read` has no search or listing, only the paths it's given.
 */
const LEVEL_TOOLS: Record<Exclude<ToolLevel, 'full'>, string[]> = {
  none: [],
  read: ['read_file'],
  edit: ['read_file', 'edit_file', 'write_file'],
  // eslint-disable-next-line no-restricted-syntax -- the "shell" tool level (P22), not a spawn option
  shell: ['read_file', 'edit_file', 'write_file', 'run_command'],
};

/** The custom agent's file in the task's home, and the flags that run it. */
const AGENT_NAME = 'worker';
const AGENT_FILE = `home/.gemini/config/agents/${AGENT_NAME}.md`;
const AGENT_ARGS = ['--agent', AGENT_NAME, '--disable-slash-commands'];

interface Agent {
  file: { path: string; content: string };
  /** The file's body holds the whole text, so the home's GEMINI.md isn't loaded and isn't written. */
  holdsContext: boolean;
}

/**
 * The custom agent for a headless run (P22), or null when the run keeps everything (`full` tools:
 * no file and no flag, as before). With `excludeDefaultComponents` true the home's GEMINI.md
 * doesn't load and the default tools drop, so the file's body carries the whole text: the slim
 * base (`baseText`, which holds the context), or at `none` on the full base the context itself.
 * Otherwise (a level below `full` on the full base) the context stays in GEMINI.md and the file
 * only narrows the tools.
 */
function agent(run: RunSpec): Agent | null {
  const level = run.tools ?? 'full';
  // Slim never comes with `full`; if it did, the run stays as it was rather than guess a tool list.
  if (level === 'full') return null;
  const slim = run.base === 'slim' && run.baseText !== undefined;
  const exclude = slim || level === 'none';
  const body = slim
    ? (run.baseText ?? '')
    : level === 'none'
      ? contextOf(run)
      : 'Use only the tools you have.';
  const content = [
    '---',
    // Both are required: without either, agy skips the file ("no custom agents are available"), and
    // `--agent` matches `name` (checked by agy on 1.5.31).
    `name: ${AGENT_NAME}`,
    "description: a headless run's worker",
    'mainAgent: true',
    'subagent: false',
    `excludeDefaultComponents: ${exclude}`,
    `tools: [${LEVEL_TOOLS[level].join(', ')}]`,
    '---',
    '',
    body,
    '',
  ].join('\n');
  return { file: { path: AGENT_FILE, content }, holdsContext: exclude };
}

/**
 * The task's own home, and the updater off (exactly `true`; `1` doesn't work). A headless run's
 * custom agent (P22) adds its file; GEMINI.md is left out when the agent's body holds the context.
 */
function setup(run: RunSpec, custom: Agent | null = null): Pick<TurnCommand, 'env' | 'files'> {
  const home = join(run, 'home');
  const needs = run.needs ?? { servers: [], web: false, browser: false, adapters: {} };
  const config = abilityConfig(needs).files ?? [];
  const yours = run.own?.servers ?? [];
  return {
    env: { USERPROFILE: home, HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    files: [
      ...(custom?.holdsContext
        ? []
        : [{ path: 'home/.gemini/GEMINI.md', content: contextOf(run) }]),
      ...(custom ? [custom.file] : []),
      ...(yours.length === 0 ? config : config.map((file) => withServers(file, yours))),
    ],
  };
}

/** antctl's server file with your own servers beside the run's abilities'. */
function withServers(
  file: { path: string; content: string },
  yours: readonly { name: string; config: Record<string, unknown> }[],
): { path: string; content: string } {
  const { mcpServers } = JSON.parse(file.content) as { mcpServers: Record<string, unknown> };
  const all = { ...Object.fromEntries(yours.map((one) => [one.name, one.config])), ...mcpServers };
  return { path: file.path, content: `${JSON.stringify({ mcpServers: all }, null, 2)}\n` };
}

/** The flags every turn starts with. */
const turnFlags = (run: RunSpec): string[] => [
  '--output-format',
  'stream-json',
  ...(run.dontAskFlags ?? DONT_ASK),
];

/** The model id with the run's level as its suffix; without a level, the model as it is. */
function model(run: RunSpec): string {
  return run.effort ? `${run.model}-${run.effort}` : run.model;
}

export function startCommand(run: RunSpec): TurnCommand {
  const custom = agent(run);
  return {
    args: [...turnFlags(run), '--model', model(run), ...(custom ? AGENT_ARGS : [])],
    stdin: run.prompt,
    ...setup(run, custom),
  };
}

export function resumeCommand(run: RunSpec, session: string, message: string): TurnCommand {
  // `--agent` is a session flag like `--model` in `agy --help`, so a resume takes it too (P22).
  const custom = agent(run);
  return {
    args: [
      ...turnFlags(run),
      '--model',
      model(run),
      ...(custom ? AGENT_ARGS : []),
      '--conversation',
      session,
    ],
    stdin: message,
    ...setup(run, custom),
  };
}

/**
 * Its own interactive mode (ADR-0017, ADR-0019, P11 point 0.6) on the conversation, in the run's
 * own home holding the context, in "don't ask" (`DONT_ASK`) with auto-approve on and "ask first"
 * (`ASK`) with it off (P21 part 1). It names a conversation only after a turn, so a new session
 * opens with a headless first turn (`firstTurn`), which stays in "don't ask": it only reads the
 * context and answers one word.
 * Read from `agy --help` (1.5.27); to check by hand.
 */
export function interactiveCommand(
  run: RunSpec,
  options: InteractiveOptions,
): NonNullable<InteractiveCommand> {
  if (options.session === undefined) return { firstTurn: true };
  const { env, files } = setup(run);
  return {
    args: [
      '--conversation',
      options.session,
      '--model',
      model(run),
      ...(options.dontAsk !== false ? (run.dontAskFlags ?? DONT_ASK) : ASK),
    ],
    ...(env ? { env } : {}),
    ...(files ? { files } : {}),
  };
}

interface Event {
  event?: string;
  conversation_id?: string;
  step_update?: {
    state?: string;
    step_type?: string;
    tool_name?: string;
    text_delta?: string;
    tool_info?: { parameters?: Record<string, unknown>; error?: { message?: string } };
  };
  result?: {
    status?: string;
    response?: string;
    error?: string;
    usage?: Record<string, number>;
    denied_actions?: { action?: string; display_name?: string }[];
  };
}

function events(stdout: string): Event[] {
  const out: Event[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      out.push(JSON.parse(line) as Event);
    } catch {
      // Not a whole JSON line.
    }
  }
  return out;
}

const clip = (text: string, max = 300): string =>
  text.length > max ? `${text.slice(0, max)}…` : text;

function lastLine(text: string): string {
  return (
    text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1) ?? ''
  );
}

/** Where a redirection's output goes that isn't a file. */
const NOT_A_FILE = /^(\/dev\/(null|stdout|stderr)|\$null|nul)$/i;
/** Commands that write, create or remove each file they name. */
const WRITES_EACH = new Set(['tee', 'touch', 'rm', 'del', 'erase', 'rmdir', 'rd', 'mv', 'move']);
/** Commands whose last file named is the one written. */
const WRITES_LAST = new Set(['cp', 'copy', 'copy-item', 'cpi']);
/** PowerShell's, which write the file their path option (or first argument) names. */
const WRITES_PATH = new Set([
  'set-content',
  'sc',
  'add-content',
  'ac',
  'out-file',
  'new-item',
  'ni',
  'clear-content',
  'clc',
  'remove-item',
  'ri',
  'move-item',
  'mi',
]);
const PATH_OPTIONS = new Set(['-path', '-literalpath', '-filepath', '-destination']);
/** PowerShell options that take no value, so the word after one can be the path. */
const SWITCHES = new Set([
  '-force',
  '-recurse',
  '-nonewline',
  '-append',
  '-noclobber',
  '-passthru',
]);

const unquote = (word: string): string => word.replace(/^(["'])([\s\S]*)\1$/, '$2');

/**
 * The files a shell command writes, as far as its text shows (P05 point 0.14): redirections
 * (`>`, `>>`), and the commands that write or remove the files they name (`tee`, `touch`, `rm`,
 * `mv`, `cp`, `sed -i`, PowerShell's `Set-Content`, `Out-File` and the like), in the command and in
 * each quoted script inside it (`bash -lc '…'`, `powershell -Command "…"`). Anything else it
 * writes isn't shown, so a change it makes counts as made outside.
 */
function commandWrites(command: string): string[] {
  const found = new Set<string>();
  const texts = [command];
  for (let at = 0; at < texts.length && at < 20; at++) {
    const text = texts[at]!;
    for (const quoted of text.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)) {
      const inner = quoted[1] ?? quoted[2] ?? '';
      if (/\s/.test(inner)) texts.push(inner);
    }
    for (const match of text.matchAll(/(?<![<>&\d])>>?\s*("[^"]+"|'[^']+'|[^\s;&|<>()'"]+)/g)) {
      const target = unquote(match[1]!);
      if (!NOT_A_FILE.test(target)) found.add(target);
    }
    // Words, quoted ones whole, split into commands at `;`, `&&`, `||`, `|` and line ends.
    const segments: string[][] = [[]];
    for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|&&|\|\||[;|\n]|[^\s;|"']+/g)) {
      if (/^(?:&&|\|\||[;|\n])$/.test(token)) segments.push([]);
      else segments.at(-1)!.push(token);
    }
    for (const words of segments) {
      const verb = unquote(words[0] ?? '')
        .replace(/^\(+/, '')
        .replace(/^.*[\\/]/, '')
        .replace(/\.exe$/i, '')
        .toLowerCase();
      const args = words.slice(1).filter((word) => !word.includes('>'));
      const files = args.filter((word) => !word.startsWith('-')).map(unquote);
      if (WRITES_EACH.has(verb)) {
        for (const file of files) found.add(file);
      } else if (WRITES_LAST.has(verb) && files.length >= 2) {
        found.add(files.at(-1)!);
      } else if ((verb === 'sed' || verb === 'perl') && args.some((a) => /^-[a-z]*i/i.test(a))) {
        if (files.length >= 2) found.add(files.at(-1)!);
      } else if (WRITES_PATH.has(verb)) {
        const option = args.findIndex((word) => PATH_OPTIONS.has(word.toLowerCase()));
        const named =
          option >= 0
            ? args[option + 1]
            : args.find((word, i) => {
                const before = args[i - 1]?.toLowerCase();
                return !word.startsWith('-') && (!before?.startsWith('-') || SWITCHES.has(before));
              });
        if (named !== undefined) found.add(unquote(named));
        if (verb === 'move-item' || verb === 'mi') {
          const to = args.findIndex((word) => word.toLowerCase() === '-destination');
          if (to >= 0 && args[to + 1]) found.add(unquote(args[to + 1]!));
        }
      }
    }
  }
  return [...found].filter((file) => file !== '');
}

/** The Antigravity CLI's tools that write the file they name (its `init` event's list). */
const WRITE_TOOLS = new Set([
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'notebook_edit',
  'sed_file',
]);

/** The file an edit or write tool call wrote, from the parameter naming it. */
function toolWrites(tool: string, parameters: Record<string, unknown>): string[] {
  if (!WRITE_TOOLS.has(tool)) return [];
  for (const key of ['TargetFile', 'AbsolutePath', 'FilePath', 'Path', 'file_path', 'path']) {
    if (typeof parameters[key] === 'string') return [parameters[key]];
  }
  return [];
}

export function parseTurn(output: TurnOutput): ParsedTurn {
  const all = events(output.stdout);
  const turn: ParsedTurn = { actions: [], refusals: [] };
  const session = all.find((e) => e.event === 'init')?.conversation_id;
  if (session) turn.session = session;
  let message = '';
  for (const event of all) {
    const step = event.step_update;
    if (event.event !== 'step_update' || !step) continue;
    if (step.step_type === 'agent_response' && step.text_delta) message += step.text_delta;
    if (step.step_type === 'agent_response' && step.state === 'DONE' && message.trim()) {
      turn.actions.push({ kind: 'message', text: clip(message.trim()) });
      message = '';
    }
    if (step.step_type === 'tool' && (step.state === 'DONE' || step.state === 'ERROR')) {
      const parameters = step.tool_info?.parameters ?? {};
      const command = typeof parameters.CommandLine === 'string';
      const action: ParsedTurn['actions'][number] = {
        kind: command ? 'command' : 'tool',
        text: clip(
          `${step.tool_name}: ${command ? String(parameters.CommandLine) : JSON.stringify(parameters)}`,
        ),
        ok: step.state === 'DONE',
      };
      const writes = command
        ? commandWrites(String(parameters.CommandLine))
        : toolWrites(step.tool_name ?? '', parameters);
      if (writes.length > 0) action.writes = writes;
      turn.actions.push(action);
    }
  }
  const result = all.findLast((e) => e.event === 'result')?.result;
  for (const denied of result?.denied_actions ?? []) {
    turn.refusals.push(`${denied.display_name ?? denied.action ?? 'action'}`);
  }
  const error = result?.error ?? '';
  // `--conversation` with one it doesn't have (1.6.1).
  if (result?.status === 'ERROR' && /^conversation "[^"]*" not found$/.test(error)) {
    turn.sessionGone = true;
  }
  if (/log ?in|sign ?in|authenticat|credential/i.test(error)) {
    turn.failure = { kind: 'login', message: clip(error) };
  } else if (all.length === 0 && /not (logged|signed) in|sign in|log in to/i.test(output.stderr)) {
    turn.failure = { kind: 'login', message: lastLine(output.stderr) };
  } else if (output.code === 2 || (all.length === 0 && (output.code ?? 0) !== 0)) {
    // Exit 2 is wrong usage, an unknown flag among them (P02 T3).
    turn.failure = {
      kind: 'adapter',
      message: lastLine(output.stderr) || `exit code ${output.code} with no output`,
    };
  } else if (result?.status === 'ERROR') {
    turn.failure = { kind: 'other', message: clip(error || 'the turn failed') };
  } else if (!result && !output.timedOut) {
    turn.failure = { kind: 'adapter', message: 'the turn ended without its result event' };
  }
  return turn;
}

export function parseReport(output: TurnOutput): ReportText {
  const result = events(output.stdout).findLast((e) => e.event === 'result')?.result;
  return { text: result?.response?.trim() ? result.response : null };
}

export function afterTurn(): ToolSteps {
  // The weekly share used and its reset come from the quota API, with no model call (~3 s).
  // `quotaCheck` runs this with no run's env, so the command sets the no-updater flag itself.
  return {
    commands: [
      {
        id: 'usage',
        args: ['usage', '--json'],
        env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        timeoutSeconds: 30,
      },
    ],
  };
}

const TOTALS: Record<string, string> = {
  input: 'input_tokens',
  output: 'output_tokens',
  thinking: 'thinking_tokens',
  cache_read: 'cache_read_tokens',
};

/** Each bucket's share used and reset, from `usage --json`. */
function windowsFrom(stdout: string): ReportedWindow[] {
  let groups: unknown[] = [];
  try {
    const parsed = JSON.parse(stdout) as { command?: { data?: { groups?: unknown } } };
    if (Array.isArray(parsed.command?.data?.groups)) groups = parsed.command.data.groups;
  } catch {
    return [];
  }
  const windows: ReportedWindow[] = [];
  for (const group of groups as { name?: unknown; buckets?: unknown }[]) {
    for (const raw of Array.isArray(group.buckets) ? group.buckets : []) {
      const bucket = raw as {
        id?: unknown;
        window?: unknown;
        remaining_fraction?: unknown;
        reset_time?: unknown;
      };
      if (typeof bucket.remaining_fraction !== 'number') continue;
      const window: ReportedWindow = {
        name: typeof bucket.id === 'string' ? bucket.id : 'quota',
        used: Math.max(0, 1 - bucket.remaining_fraction),
        pool: poolOfGroup(group.name),
      };
      const period = PERIODS[String(bucket.window)];
      if (period) window.period = period;
      if (typeof bucket.reset_time === 'string') window.resetsAt = bucket.reset_time;
      windows.push(window);
    }
  }
  return windows;
}

export function parseUsage(
  output: TurnOutput,
  after: AfterTurnInput,
  previous: Record<string, number> | null,
): Usage {
  const result = events(output.stdout).findLast((e) => e.event === 'result')?.result;
  const usage = after.outputs.usage;
  const windows = usage && usage.code === 0 ? windowsFrom(usage.stdout) : [];
  if (!result?.usage) return null;
  // `result.usage` is the conversation's running total (P02 T8): the turn is the difference.
  const totals: Record<string, number> = {};
  const amounts: Record<string, number> = {};
  for (const [name, key] of Object.entries(TOTALS)) {
    totals[name] = result.usage[key] ?? 0;
    amounts[name] = Math.max(0, totals[name]! - (previous?.[name] ?? 0));
  }
  return {
    unit: 'tokens',
    source: 'reported',
    amounts,
    totals,
    ...(windows.length > 0 ? { windows } : {}),
  };
}

const LIMIT_TEXT =
  /exhausted your quota|usage limit reached|MODEL_QUOTA_EXHAUSTED|QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED/i;

export function isLimitError(output: TurnOutput): Limit {
  const result = events(output.stdout).findLast((e) => e.event === 'result')?.result;
  const texts = [
    result?.error ?? '',
    ...output.stderr.split('\n').filter((l) => /AGY_ERROR/.test(l)),
  ];
  const text = texts.find((line) => LIMIT_TEXT.test(line));
  if (!text) return { limited: false };
  // No reset time in the error; the pool's window says when (`usage --json`).
  return { limited: true, message: clip(text) };
}

export function quotaCheck(): ToolSteps {
  // The same quota API tells whether a used-up pool is back, with no model call (ADR-0030 point 6).
  return afterTurn();
}

export function parseQuota(after: AfterTurnInput): ReportedWindow[] {
  const usage = after.outputs.usage;
  return usage && usage.code === 0 ? windowsFrom(usage.stdout) : [];
}

/**
 * An interactive session's record (P11 point 0.6): `usage --json` before and after, in the run's
 * own home. It tells window shares, not tokens.
 */
export function sessionRecord(run: RunSpec): ToolSteps {
  return {
    commands: [
      { id: 'usage', args: ['usage', '--json'], env: { ...setup(run).env }, timeoutSeconds: 30 },
    ],
  };
}

/** The session as one estimated run, with the window shares after it (P11 point 0.6). */
export function sessionUsage(run: RunSpec, input: SessionRecordInput): Usage {
  const usage = input.after.outputs.usage;
  const windows = usage && usage.code === 0 ? windowsFrom(usage.stdout) : [];
  return {
    unit: 'runs',
    source: 'estimated',
    amounts: { runs: 1 },
    ...(windows.length > 0 ? { windows } : {}),
  };
}

/** A headless turn's last answer, for `antctl ask` (P11 point 0.6). */
export function finalText(output: TurnOutput): ReportText {
  return parseReport(output);
}

export function cleanup(): ToolSteps {
  // The conversation lives in the task's own home, which goes with the task's folder.
  return {};
}

export function userFiles(): string[] {
  // The task's own home replaces yours, so none of your files is read (ADR-0020).
  return [];
}

// Its history (ADR-0017 `historySource`, FR-08.26): none. The Antigravity CLI keeps each
// conversation as a database of binary records (`~/.gemini/antigravity-cli/conversations/`, as
// found on the P16 machine), with no documented format to read the messages from, so it has no
// history source until one is.
export function historySource(): HistorySource {
  return {
    none: "its conversations are kept in a binary format that can't be read yet",
  };
}

export function parseSession(): ParsedSession {
  return { messages: [] };
}

/**
 * The Antigravity CLI keeps no per-folder trust setting antctl can write (FR-17.34, ADR-0021):
 * nothing to mark; the main session's terminal answers its question if it asks.
 */
export function trustFolder(_input: TrustInput): TrustEdit[] {
  return [];
}

// The module checked against the contract.
export default {
  ownSetup,
  detect,
  parseDetect,
  supports,
  testModel,
  startCommand,
  resumeCommand,
  interactiveCommand,
  abilityConfig,
  permissionFlags,
  askFlags,
  trim,
  parseTurn,
  parseReport,
  afterTurn,
  parseUsage,
  isLimitError,
  quotaCheck,
  parseQuota,
  cleanup,
  userFiles,
  sessionRecord,
  sessionUsage,
  finalText,
  historySource,
  parseSession,
  trustFolder,
} satisfies AdapterModule;
