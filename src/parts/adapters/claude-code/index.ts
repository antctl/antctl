// The built-in Claude Code adapter (ADR-0017): detection, the abilities it supports, a turn's
// command line, the readers of its output, and cleanup. It only describes; the harness runs every
// command and reads every file. Detection makes no model call and starts the tool
// twice: `auth status --json` (exit 0 or 1; it checks only that credentials exist) and the
// stream-json `initialize` control request, which lists the models and the version (P02 trials).
// This file is self-contained, so a copy in your colony's adapters/claude-code/ works as it is.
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
  OwnRun,
  ParsedSession,
  ParsedTurn,
  ReportedWindow,
  ReportText,
  Reviewer,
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

const POOL = 'claude-plan';
const VENDOR = 'anthropic';
const INSTALL = 'install Claude Code with `npm install -g @anthropic-ai/claude-code`';
const LOGIN = 'log in with `claude auth login` (or start `claude` and use /login)';

interface Known {
  match: string;
  tier: ModelInfo['tier'];
  strengths: string[];
}

/** The models this adapter knows (FR-08.06): starting guesses, corrected by the scorecard. */
export const MODELS: readonly Known[] = [
  { match: 'opus', tier: 'strong', strengths: ['coding', 'planning', 'review'] },
  { match: 'fable', tier: 'strong', strengths: ['planning', 'review', 'writing'] },
  { match: 'sonnet', tier: 'mid', strengths: ['coding', 'review'] },
  { match: 'haiku', tier: 'cheap', strengths: ['small-edits', 'summaries'] },
  { match: 'claude-opus-*', tier: 'strong', strengths: ['coding', 'planning', 'review'] },
  { match: 'claude-fable-*', tier: 'strong', strengths: ['planning', 'review', 'writing'] },
  { match: 'claude-sonnet-*', tier: 'mid', strengths: ['coding', 'review'] },
  { match: 'claude-haiku-*', tier: 'cheap', strengths: ['small-edits', 'summaries'] },
];

/** The effort scale (ADR-0017); a level the tool lists outside it isn't offered. */
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** The aliases to fall back on when the model list can't be read. */
const ALIASES = ['opus', 'sonnet', 'haiku'];

function known(model: string): Known | undefined {
  return (
    MODELS.find((entry) => entry.match === model) ??
    MODELS.find((entry) => entry.match.endsWith('*') && model.startsWith(entry.match.slice(0, -1)))
  );
}

interface Listed {
  value: string;
  name?: string;
  efforts?: ModelInfo['efforts'];
}

function modelInfo(model: Listed): ModelInfo {
  const entry = known(model.value);
  const info: ModelInfo = {
    model: model.value,
    vendor: VENDOR,
    tier: entry?.tier ?? 'unconfirmed',
    strengths: [...(entry?.strengths ?? [])],
    pool: POOL,
  };
  if (model.name) info.name = model.name;
  if (model.efforts) info.efforts = model.efforts;
  return info;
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

const INITIALIZE = `${JSON.stringify({
  type: 'control_request',
  request_id: 'models',
  request: { subtype: 'initialize' },
})}\n`;

export function detect(): DetectPlan {
  return {
    program: { command: 'claude' },
    commands: [
      { id: 'auth', args: ['auth', 'status', '--json'], timeoutSeconds: 20 },
      {
        // Lists the models without a model call; none of your settings, tool servers or sessions.
        id: 'models',
        args: [
          '-p',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          '--setting-sources',
          '',
          '--strict-mcp-config',
          '--no-session-persistence',
        ],
        stdin: INITIALIZE,
        timeoutSeconds: 30,
      },
    ],
  };
}

/**
 * The `initialize` reply: its models with their effort levels (`supportedEffortLevels`, none for a
 * model without `supportsEffort`), without the `default` alias (it names another model), and the
 * tool's version.
 */
export function initializeReply(
  stdout: string,
): { models: Listed[]; version?: string } | undefined {
  for (const line of stdout.split('\n')) {
    if (!line.includes('control_response')) continue;
    try {
      const event = JSON.parse(line) as {
        type?: string;
        response?: { response?: { models?: unknown; claude_code_version?: unknown } };
      };
      if (event.type !== 'control_response') continue;
      const reply = event.response?.response;
      if (!Array.isArray(reply?.models)) continue;
      const version = reply.claude_code_version;
      const models = reply.models
        .map(
          (m) =>
            m as {
              value?: unknown;
              displayName?: unknown;
              supportsEffort?: unknown;
              supportedEffortLevels?: unknown;
            },
        )
        .filter((m): m is typeof m & { value: string } => typeof m.value === 'string')
        .filter((m) => m.value !== 'default')
        .map((m): Listed => {
          const levels =
            m.supportsEffort === true && Array.isArray(m.supportedEffortLevels)
              ? (m.supportedEffortLevels as unknown[])
              : [];
          return {
            value: m.value,
            ...(typeof m.displayName === 'string' ? { name: m.displayName } : {}),
            efforts: EFFORTS.filter((effort) => levels.includes(effort)),
          };
        });
      return typeof version === 'string' ? { models, version } : { models };
    } catch {
      // Not a JSON line: keep looking.
    }
  }
  return undefined;
}

export function parseDetect(input: DetectInput): DetectResult {
  if (!input.found) return { status: 'not-installed', models: [], pools: [], fix: INSTALL };
  const { auth, models } = input.outputs;
  const reply = ran(models) && models.code === 0 ? initializeReply(models.stdout) : undefined;
  // `auth status` exits 0 or 1; anything else means the program itself doesn't work.
  if (!reply && (!ran(auth) || (auth.code !== 0 && auth.code !== 1))) {
    return {
      status: 'not-installed',
      models: [],
      pools: [],
      fix: `reinstall Claude Code: \`claude auth status\` failed (${why(auth)})`,
    };
  }
  const result: DetectResult = { status: 'ready', models: [], pools: [] };
  if (reply?.version) result.version = reply.version;
  let loggedIn = ran(auth) && auth.code === 0;
  try {
    if (loggedIn && auth) {
      loggedIn = (JSON.parse(auth.stdout) as { loggedIn?: unknown }).loggedIn !== false;
    }
  } catch {
    // The exit code is the signal; the JSON is extra.
  }
  if (!loggedIn) return { ...result, status: 'not-logged-in', fix: LOGIN };
  // Without the list, the aliases are offered with no levels: the tool hasn't said which.
  const fallback: Listed[] = ALIASES.map((value) => ({ value }));
  result.models = (reply?.models ?? fallback).map(modelInfo);
  // Said plainly, so a missed list doesn't leave models out unsaid (R05 m4).
  if (!reply) {
    result.partial = `its model list didn't answer (${why(models)}), so only ${ALIASES.join(', ')} were added`;
  }
  // Claude Code reports both windows on every turn (rate_limit_event), so they're `reported`.
  result.pools = [
    {
      name: POOL,
      windows: [
        { name: 'five_hour', period: '5h', source: 'reported' },
        { name: 'seven_day', period: 'weekly', source: 'reported' },
      ],
    },
  ];
  return result;
}

/** The kinds of ability need it can turn on (FR-08.16): its own web tools too. */
export function supports(): Supports {
  return ['program', 'tool-server', 'browser', 'credential', 'web'];
}

// Running a turn (ADR-0017, ADR-0020, ADR-0021, ADR-0030; P02 trials T3–T8). Headless with
// `-p`, the prompt on stdin, stream-json events out; the session id chosen up front and resumed
// by it; "don't ask" and the setup flags passed again every turn, since the session keeps neither.

/** "Don't ask": run anything not denied, and never wait for an answer (ADR-0021). */
const DONT_ASK = ['--permission-mode', 'bypassPermissions', '--permission-prompts', 'none'];

/**
 * "Don't ask" in its own interactive mode too (FR-08.14, ADR-0020), whatever mode your account
 * defaults to (e.g. `auto`); `--permission-prompts` is for `--print` only.
 */
export const DONT_ASK_INTERACTIVE = ['--permission-mode', 'bypassPermissions'];

/** The test model (ADR-0017): the `haiku` alias, else the newest full Haiku id. */
export function testModel(models: string[]): string | null {
  if (models.includes('haiku')) return 'haiku';
  const full = models.filter((model) => model.startsWith('claude-haiku-')).sort();
  return full.at(-1) ?? null;
}

/**
 * "Ask first" in its own interactive mode (P21 part 1), passed when auto-approve is off so your
 * account's default mode (e.g. `auto`) doesn't apply; its list has no `default`, `manual` asks.
 */
const ASK_INTERACTIVE = ['--permission-mode', 'manual'];

export function permissionFlags(): string[] {
  return [...DONT_ASK];
}

export function askFlags(): string[] {
  return [...ASK_INTERACTIVE];
}

/** Claude Code's own web tools, kept off unless a need says `web` (P08 point 0.4). */
const WEB_TOOLS = ['WebSearch', 'WebFetch'];

/** A run's needs; none is no abilities. */
function needsOf(run: RunSpec): RunNeeds {
  return run.needs ?? { servers: [], web: false, browser: false, adapters: {} };
}

const HOME = '${CLAUDE_CONFIG_DIR:-~/.claude}';
const PLUGINS = `${HOME}/plugins/installed_plugins.json`;
const STATE = '${CLAUDE_CONFIG_DIR:-~}/.claude.json';

/** Where Claude Code keeps what you and a project set up, and what a run can get of it. */
export function ownSetup(): OwnPlaces {
  const json = 'json';
  const loads = ['skill', 'subagent', 'command', 'server', 'hook', 'plugin'] as const;
  return {
    project: {
      skills: ['.claude/skills'],
      subagents: ['.claude/agents'],
      commands: ['.claude/commands'],
      tables: [
        { kind: 'server', file: '.mcp.json', format: json, key: 'mcpServers' },
        { kind: 'hook', file: '.claude/settings.json', format: json, key: 'hooks' },
        {
          kind: 'plugin',
          file: '.claude/settings.json',
          format: json,
          key: 'enabledPlugins',
          installed: PLUGINS,
        },
      ],
    },
    personal: {
      skills: [`${HOME}/skills`],
      subagents: [`${HOME}/agents`],
      commands: [`${HOME}/commands`],
      instructions: [`${HOME}/CLAUDE.md`],
      tables: [
        { kind: 'server', file: STATE, format: json, key: 'mcpServers' },
        { kind: 'server', file: STATE, format: json, key: 'mcpServers', byFolder: 'projects' },
        { kind: 'accounts', file: STATE, format: json, key: 'claudeAiMcpEverConnected' },
        { kind: 'hook', file: `${HOME}/settings.json`, format: json, key: 'hooks' },
        {
          kind: 'plugin',
          file: `${HOME}/settings.json`,
          format: json,
          key: 'enabledPlugins',
          installed: PLUGINS,
        },
      ],
    },
    loads: { project: [...loads], all: [...loads, 'instructions'] },
    named: ['subagent', 'command', 'server', 'plugin'],
    // `--tools` and `--strict-mcp-config` hold there, and hooks are turned off.
    belowFull: ['subagent', 'command', 'instructions'],
    skillsNeedFull: true,
    // Its settings files also hold helper commands and variables, and load as one with the rest.
    projectNeedsFull: true,
    accounts: true,
    leaves: ['skill', 'command', 'subagent', 'server', 'plugin', 'hook'],
  };
}

/**
 * Its own reviewer: the `code-review` skill, run by the agent with the change's file as its target,
 * so it needs no git and no shell (2.1.354).
 */
export function reviewer(): Reviewer {
  return {
    name: '/code-review',
    skill: 'code-review',
    ask: 'Review with your built-in code review: call the Skill tool with skill "code-review" and args "{effort} {change}", and follow what it says. That file is a unified diff and is the whole change: review it and no other diff. If the skill can\'t be opened or gives no result, answer blocked.',
  };
}

/**
 * Turning abilities on (ADR-0017, P08 point 0.4): the run's tool servers in its own `mcp.json`,
 * which `--strict-mcp-config` makes the only ones, and the tool's web tools denied with
 * `--disallowed-tools` (a comma-separated list, read from `claude --help` 2.1.299) unless a need
 * says `web`. The settings file keeps Claude Code's memory off.
 */
export function abilityConfig(needs: RunNeeds): AbilityConfig {
  const mcpServers = Object.fromEntries(
    needs.servers.map((server) => [
      server.name,
      { type: 'stdio', command: server.command, args: server.args, env: server.env },
    ]),
  );
  return {
    // Claude in Chrome stays off: the browser ability is the one browser (FR-05.09).
    args: ['--no-chrome', ...(needs.web ? [] : ['--disallowed-tools', WEB_TOOLS.join(',')])],
    files: [
      {
        path: 'claude/settings.json',
        content: `${JSON.stringify({ autoMemoryEnabled: false })}\n`,
      },
      { path: 'claude/mcp.json', content: `${JSON.stringify({ mcpServers })}\n` },
    ],
  };
}

const join = (run: RunSpec, ...parts: string[]): string =>
  [run.dir, ...parts].join(run.platform === 'win32' ? '\\' : '/');

/** What this tool can trim (P22): its base prompt, and its tools by name. */
export function trim(): Trim {
  return { base: true, tools: 'exact' };
}

/**
 * The `--tools` list per level (P22; one comma-separated argument, and `""` turns every built-in
 * tool off, read from `claude --help` 2.1.299). `full` passes no flag. Tool servers come from
 * `--mcp-config`, a separate list, so abilities stay on at every level.
 */
const TOOLS: Record<Exclude<ToolLevel, 'full'>, string> = {
  none: '',
  read: 'Read,Glob,Grep',
  edit: 'Read,Glob,Grep,Edit,Write',
  // eslint-disable-next-line no-restricted-syntax -- the "shell" tool level (P22), not a spawn option
  shell: 'Read,Glob,Grep,Edit,Write,Bash',
};

/** `--tools` for the run's level (P22); nothing at `full` or when no level is set. */
function toolArgs(run: RunSpec): string[] {
  const level = run.tools ?? 'full';
  if (level === 'full') return [];
  // A built-in review also needs the tool that opens skills; it opens no file for writing.
  return ['--tools', run.review ? `${TOOLS[level]},Skill` : TOOLS[level]];
}

/**
 * Below `shell` a run has Glob and no Bash, so the base says how to list a folder (P50): Glob
 * lists files, and shows no empty folders.
 */
const LIST_HINT =
  "To list a folder, use Glob: pattern `*` lists the folder's files and `*/*` shows its subfolders. Glob shows no empty folders.";

/** The base text of a slim run: antctl's, with the listing hint at the levels that have no shell. */
function baseOf(run: RunSpec): string {
  const level = run.tools;
  return level === 'read' || level === 'edit'
    ? [run.baseText!, LIST_HINT].join('\n')
    : run.baseText!;
}

/** On the slim base (P22) the run's whole system prompt is `baseText`, from a file of the task folder. */
const slim = (run: RunSpec): boolean => run.base === 'slim' && run.baseText !== undefined;

/**
 * The settings Claude Code reads at each level of your own setup; none without one. A settings file
 * can name programs that Claude Code starts itself, outside the tools it gives the model. So below
 * the `full` tool level a run reads yours only, never the project's.
 */
function sources(own: OwnRun | undefined): string {
  if (own?.level === 'all') return own.full ? 'user,project,local' : 'user';
  return own?.level === 'project' && own.full ? 'project' : '';
}

/** A server's tools as the deny list names them: `claude.ai Gmail` is `mcp__claude_ai_Gmail`. */
const denied = (server: string): string => `mcp__${server.replace(/[^A-Za-z0-9_-]/g, '_')}`;

/**
 * Which tool servers load: only the run's own files (`--strict-mcp-config`), unless your setup is
 * loaded whole or an online account is named, since accounts come only without that flag.
 */
function servers(run: RunSpec): string[] {
  const own = run.own;
  const strict = !own?.full || own.level === 'project' || (own.level === 'named' && !own.accounts);
  return [
    ...(strict ? ['--strict-mcp-config'] : []),
    '--mcp-config',
    join(run, 'claude', 'mcp.json'),
    ...(own?.serverFiles ?? []),
    ...((own?.servers.length ?? 0) > 0 ? [join(run, 'claude', 'own-mcp.json')] : []),
  ];
}

/** The run's ability flags, with the servers it mustn't use beside the web tools it mustn't. */
function abilityArgs(run: RunSpec): string[] {
  const needs = needsOf(run);
  const args = abilityConfig(needs).args.filter(
    (one, i, all) => one !== '--disallowed-tools' && all[i - 1] !== '--disallowed-tools',
  );
  const deny = [
    ...(needs.web ? [] : WEB_TOOLS),
    ...(run.own?.off ?? []).map(denied),
    ...(run.own?.out?.subagents ?? []).map((one) => `Agent(${one})`),
  ];
  return [...args, ...(deny.length > 0 ? ['--disallowed-tools', deny.join(',')] : [])];
}

/** Named plug-ins, and the named subagents and commands as a plug-in of their own. */
function pluginArgs(run: RunSpec): string[] {
  const own = run.own;
  if (!own) return [];
  const folders = [...own.plugins, ...(own.files.length > 0 ? [join(run, 'claude', 'own')] : [])];
  return folders.flatMap((folder) => ['--plugin-dir', folder]);
}

/**
 * The variables of your own setup: your online accounts off unless named, a limit on one tool
 * call of a server (its own is over a day, and nobody watches), and the named servers' secrets.
 */
function ownEnv(run: RunSpec): Pick<TurnCommand, 'env'> {
  const own = run.own;
  if (!own) return {};
  return {
    env: {
      ...own.env,
      MCP_TOOL_TIMEOUT: '600000',
      ...(own.accounts ? {} : { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }),
    },
  };
}

/**
 * The flags of every turn: the model and the run's effort, antctl's setup (its tool servers, its
 * own settings file with Claude Code's memory off) with as much of yours as the run gets (none by
 * default: no settings sources), and the start-up context (ADR-0008: a resumed session keeps the
 * context it started with).
 */
function turnArgs(run: RunSpec): string[] {
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    run.model,
    ...(run.effort ? ['--effort', run.effort] : []),
    ...(run.dontAskFlags ?? DONT_ASK),
    '--setting-sources',
    sources(run.own),
    ...servers(run),
    '--settings',
    join(run, 'claude', 'settings.json'),
    ...abilityArgs(run),
    ...pluginArgs(run),
    ...toolArgs(run),
    // The slim base replaces the tool's own system prompt (P22); otherwise the context is added to it.
    ...(slim(run)
      ? ['--system-prompt-file', join(run, 'claude', 'system.md')]
      : ['--append-system-prompt-file', run.context]),
  ];
}

/**
 * The task folder's config files: the run's tool servers and settings (P08 point 0.4), and on the
 * slim base the system prompt (P22), written again on a resume so the session keeps its base.
 */
function config(run: RunSpec): NonNullable<TurnCommand['files']> {
  const own = run.own;
  const files = abilityConfig(needsOf(run)).files ?? [];
  return [
    ...(own ? files.map((file) => ownSettings(file, own)) : files),
    ...ownFiles(own),
    ...(slim(run) ? [{ path: 'claude/system.md', content: baseOf(run) }] : []),
  ];
}

/**
 * antctl's settings file for a run with your setup: the instruction files antctl loads itself are
 * not loaded again, no hook runs below the `full` level, and no online account unless named.
 */
function ownSettings(
  file: { path: string; content: string },
  own: OwnRun,
): { path: string; content: string } {
  if (file.path !== 'claude/settings.json') return file;
  const settings = {
    ...(JSON.parse(file.content) as object),
    claudeMdExcludes: own.hide.map((one) => one.replace(/\\/g, '/')),
    ...(own.full && !own.out?.hooks ? {} : { disableAllHooks: true }),
    ...(own.accounts ? {} : { disableClaudeAiConnectors: true }),
    // Denying a server's tools still starts it; on this list it doesn't start at all (2.1.354).
    ...(own.off.length > 0
      ? { deniedMcpServers: own.off.map((serverName) => ({ serverName })) }
      : {}),
    // What `own_setup` leaves out: a skill or command turned off isn't listed at all (2.1.354).
    ...(own.out?.skills.length
      ? { skillOverrides: Object.fromEntries(own.out.skills.map((name) => [name, 'off'])) }
      : {}),
    ...(own.out?.plugins.length
      ? { enabledPlugins: Object.fromEntries(own.out.plugins.map((name) => [name, false])) }
      : {}),
  };
  return { path: file.path, content: `${JSON.stringify(settings)}\n` };
}

/** The named servers' file, and the named subagents and commands as a plug-in's folder. */
function ownFiles(own: OwnRun | undefined): NonNullable<TurnCommand['files']> {
  if (!own) return [];
  const mcpServers = Object.fromEntries(own.servers.map((one) => [one.name, one.config]));
  return [
    ...(own.servers.length > 0
      ? [{ path: 'claude/own-mcp.json', content: `${JSON.stringify({ mcpServers })}\n` }]
      : []),
    ...(own.files.length > 0
      ? [
          { path: 'claude/own/.claude-plugin/plugin.json', content: '{"name":"own"}\n' },
          ...own.files.map((one) => ({ path: `claude/${one.path}`, content: one.content })),
        ]
      : []),
  ];
}

export function startCommand(run: RunSpec): TurnCommand {
  return {
    args: [...turnArgs(run), '--session-id', run.uuid],
    stdin: run.prompt,
    files: config(run),
    ...ownEnv(run),
    session: run.uuid,
  };
}

export function resumeCommand(run: RunSpec, session: string, message: string): TurnCommand {
  return {
    args: [...turnArgs(run), '--resume', session],
    stdin: message,
    files: config(run),
    ...ownEnv(run),
  };
}

/**
 * Its own interactive mode (ADR-0017, ADR-0019, P11 point 0.6), for a desk or a terminal taken over
 * by hand: a new session named up front (`--session-id`) or the given one resumed, with only
 * antctl's setup (no settings sources, its tool servers and settings file from the run's folder),
 * the start-up context appended to its system prompt from its file, and its permission mode always
 * passed, so your account's default mode doesn't apply (ADR-0020): "don't ask"
 * (`DONT_ASK_INTERACTIVE`) with auto-approve on, "ask first" (`ASK_INTERACTIVE`) with it off
 * (P21 part 1). Read from
 * `claude --help` (2.1.299); to check by hand.
 */
export function interactiveCommand(
  run: RunSpec,
  options: InteractiveOptions,
): NonNullable<InteractiveCommand> {
  const session = options.session;
  return {
    args: [
      ...(session === undefined ? ['--session-id', run.uuid] : ['--resume', session]),
      '--model',
      run.model,
      ...(run.effort ? ['--effort', run.effort] : []),
      ...(options.dontAsk !== false ? (run.dontAskFlags ?? DONT_ASK_INTERACTIVE) : ASK_INTERACTIVE),
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--mcp-config',
      join(run, 'claude', 'mcp.json'),
      '--settings',
      join(run, 'claude', 'settings.json'),
      ...abilityConfig(needsOf(run)).args,
      '--append-system-prompt-file',
      options.contextFile,
    ],
    files: config(run),
    ...(session === undefined ? { session: run.uuid } : {}),
  };
}

interface Event {
  type?: string;
  subtype?: string;
  session_id?: string;
  message?: { content?: unknown };
  error?: string;
  apiError?: string;
  is_error?: boolean;
  result?: string;
  startup_failure_reason?: string;
  /** At the start: the tool servers, each with whether it started. */
  mcp_servers?: { name?: string; status?: string }[];
  /** A hook's answer, of the start of a session. */
  hook_name?: string;
  exit_code?: number;
  permission_denials?: { tool_name?: string; tool_input?: { command?: string } }[];
  total_cost_usd?: number;
  modelUsage?: Record<string, Record<string, number>>;
  /** This turn's own tokens, without those of its own helpers. */
  usage?: Record<string, number>;
  rate_limit_info?: {
    status?: string;
    isUsingOverage?: boolean;
    resetsAt?: number;
    unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }>;
  };
}

/** The JSON events in `stdout`; other lines are skipped. */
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

/** Claude Code's tools that write the file they name (P05 point 0.14). */
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/** The file an edit or write tool call wrote. */
function toolWrites(name: string, input: Record<string, unknown>): string[] {
  if (!WRITE_TOOLS.has(name)) return [];
  const file = input.file_path ?? input.notebook_path;
  return typeof file === 'string' ? [file] : [];
}

/** A tool server that didn't start, or a hook that failed: the job went on without it, said. */
function ownFailures(all: readonly Event[]): ParsedTurn['actions'] {
  const failed = (text: string) => ({ kind: 'other' as const, text: clip(text), ok: false });
  return all.flatMap((event) => {
    if (event.type !== 'system') return [];
    if (event.subtype === 'init') {
      return (event.mcp_servers ?? [])
        .filter((one) => one.status === 'failed')
        .map((one) => failed(`tool server ${one.name} didn't start; the job went on without it`));
    }
    if (event.subtype === 'hook_response' && (event.exit_code ?? 0) !== 0) {
      return [failed(`hook ${event.hook_name} failed with exit code ${event.exit_code}`)];
    }
    return [];
  });
}

export function parseTurn(output: TurnOutput): ParsedTurn {
  const all = events(output.stdout);
  const turn: ParsedTurn = { actions: [], refusals: [] };
  const session = all.find((e) => typeof e.session_id === 'string')?.session_id;
  if (session) turn.session = session;
  for (const event of all) {
    if (event.type !== 'assistant' && event.type !== 'user') continue;
    const content = Array.isArray(event.message?.content) ? event.message.content : [];
    for (const item of content as Record<string, unknown>[]) {
      if (item.type === 'tool_use') {
        const name = String(item.name);
        const input = (item.input ?? {}) as Record<string, unknown>;
        const command = typeof input.command === 'string';
        const action: ParsedTurn['actions'][number] = {
          kind: command ? 'command' : 'tool',
          text: clip(`${name}: ${command ? String(input.command) : JSON.stringify(input)}`),
        };
        const writes = command ? commandWrites(String(input.command)) : toolWrites(name, input);
        if (writes.length > 0) action.writes = writes;
        turn.actions.push(action);
      } else if (item.type === 'text' && event.type === 'assistant') {
        turn.actions.push({ kind: 'message', text: clip(String(item.text)) });
      } else if (item.type === 'tool_result' && item.is_error === true) {
        turn.actions.push({ kind: 'other', text: clip(String(item.content)), ok: false });
      }
    }
  }
  const result = all.find((e) => e.type === 'result');
  for (const denial of result?.permission_denials ?? []) {
    turn.refusals.push(clip(`${denial.tool_name}: ${denial.tool_input?.command ?? ''}`.trim()));
  }
  const auth = all.some((e) => e.error === 'authentication_failed');
  // A `--resume` of a session it never saved (2.1.299) ends before the model is called.
  const gone =
    result?.startup_failure_reason === 'resume_target_not_found' ||
    (turn.actions.length === 0 &&
      (output.code ?? 0) !== 0 &&
      /^No conversation found with session ID:/m.test(output.stderr));
  if (gone) {
    turn.sessionGone = true;
    turn.failure = { kind: 'other', message: 'the session to resume is gone' };
  } else if (
    auth ||
    // Only a failed turn's text: a report about logins may hold these words too.
    (result?.is_error === true && /not logged in/i.test(result.result ?? ''))
  ) {
    turn.failure = { kind: 'login', message: result?.result ?? 'not logged in' };
  } else if (all.length === 0 && /not logged in|run \/login|auth login/i.test(output.stderr)) {
    turn.failure = { kind: 'login', message: lastLine(output.stderr) };
  } else if (all.length === 0 && (output.code ?? 0) !== 0) {
    // Bad flags end before any event, with the reason on stderr (P02 T3).
    turn.failure = {
      kind: 'adapter',
      message: lastLine(output.stderr) || `exit code ${output.code} with no output`,
    };
  } else if (result?.is_error) {
    turn.failure = { kind: 'other', message: clip(result.result ?? 'the turn failed') };
  } else if (!result && !output.timedOut) {
    turn.failure = { kind: 'adapter', message: 'the turn ended without its result event' };
  }
  if (!gone) turn.actions.push(...ownFailures(all));
  return turn;
}

export function parseReport(output: TurnOutput): ReportText {
  const all = events(output.stdout);
  const result = all.findLast((e) => e.type === 'result');
  if (typeof result?.result === 'string' && result.result.trim()) return { text: result.result };
  for (const event of all.toReversed()) {
    if (event.type !== 'assistant' || !Array.isArray(event.message?.content)) continue;
    const texts = (event.message.content as Record<string, unknown>[])
      .filter((item) => item.type === 'text')
      .map((item) => String(item.text));
    if (texts.length > 0) return { text: texts.join('\n') };
  }
  return { text: null };
}

export function afterTurn(): ToolSteps {
  // Claude Code reports its windows in the stream of every turn.
  return {};
}

const WINDOWS: Record<string, ReportedWindow['period']> = { five_hour: '5h', seven_day: 'weekly' };

const iso = (seconds: number | undefined): string | undefined =>
  typeof seconds === 'number' ? new Date(seconds * 1000).toISOString() : undefined;

export function parseUsage(
  output: TurnOutput,
  _after?: AfterTurnInput,
  previous?: Record<string, number> | null,
): Usage {
  const all = events(output.stdout);
  const result = all.findLast((e) => e.type === 'result');
  const limits = all.findLast((e) => e.type === 'rate_limit_event')?.rate_limit_info;
  const windows: ReportedWindow[] = [];
  for (const [name, window] of Object.entries(limits?.unifiedWindows ?? {})) {
    if (typeof window.utilization !== 'number') continue;
    const reported: ReportedWindow = { name, used: window.utilization };
    const period = WINDOWS[name];
    if (period) reported.period = period;
    const resets = iso(window.resetsAt);
    if (resets) reported.resetsAt = resets;
    windows.push(reported);
  }
  if (!result) return null;
  // `modelUsage` has the tokens per model, those of its own helpers included (P02 T8). In a session
  // that was resumed it is the session's running total, as `total_cost_usd` is; `usage` is always
  // this turn's own, so what came before is taken off when the total holds it.
  const totals: Record<string, number> = {
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
  };
  for (const model of Object.values(result.modelUsage ?? {})) {
    totals.input! += model.inputTokens ?? 0;
    totals.output! += model.outputTokens ?? 0;
    totals.cache_read! += model.cacheReadInputTokens ?? 0;
    totals.cache_write! += model.cacheCreationInputTokens ?? 0;
  }
  if (typeof result.total_cost_usd === 'number') totals.cost_usd = result.total_cost_usd;
  const own: Record<string, number | undefined> = {
    input: result.usage?.input_tokens,
    output: result.usage?.output_tokens,
    cache_read: result.usage?.cache_read_input_tokens,
    cache_write: result.usage?.cache_creation_input_tokens,
  };
  const running =
    previous != null &&
    Object.entries(own).every(
      ([key, value]) => (totals[key] ?? 0) >= (previous[key] ?? 0) + (value ?? 0),
    );
  const amounts = running
    ? Object.fromEntries(
        Object.entries(totals).map(([key, value]) => [key, value - (previous[key] ?? 0)]),
      )
    : totals;
  // The turn's last model call holds the whole conversation; its own helpers' calls don't count.
  const calls = all as {
    type?: string;
    parent_tool_use_id?: string | null;
    message?: { usage?: Record<string, number> };
  }[];
  const last = calls.findLast(
    (e) => e.type === 'assistant' && !e.parent_tool_use_id && e.message?.usage,
  )?.message?.usage;
  const context =
    (last?.input_tokens ?? 0) +
    (last?.cache_read_input_tokens ?? 0) +
    (last?.cache_creation_input_tokens ?? 0) +
    (last?.output_tokens ?? 0);
  return {
    unit: 'tokens',
    source: 'reported',
    amounts,
    totals,
    ...(context > 0 ? { context } : {}),
    ...(windows.length > 0 ? { windows } : {}),
  };
}

const LIMIT_TEXT = /^(You've hit your|You've reached your|Usage limit reached)/i;

export function isLimitError(output: TurnOutput): Limit {
  const all = events(output.stdout);
  const rejected = all.findLast(
    (e) => e.type === 'rate_limit_event' && e.rate_limit_info?.status === 'rejected',
  );
  const errored = all.find((e) => e.error === 'rate_limit' || e.apiError === 'usage_limit_reached');
  const result = all.findLast((e) => e.type === 'result');
  const text = result?.is_error ? (result.result ?? '') : '';
  // On extra usage it says so (`isUsingOverage`), the plan's own window used up.
  const over = all.findLast(
    (e) => e.type === 'rate_limit_event' && e.rate_limit_info?.isUsingOverage === true,
  );
  const paid: Pick<Limit, 'paid' | 'resetAt'> = {};
  if (over) {
    paid.paid = true;
    const until = iso(over.rate_limit_info?.resetsAt);
    if (until) paid.resetAt = until;
  }
  if (!rejected && !errored && !LIMIT_TEXT.test(text)) return { limited: false, ...paid };
  const limit: Limit = { limited: true, ...paid };
  const resets = iso(rejected?.rate_limit_info?.resetsAt);
  if (resets) limit.resetAt = resets;
  if (text) limit.message = clip(text);
  return limit;
}

/** Session transcripts live in your Claude Code folder, under a folder named after the cwd. */
const PROJECTS = ['${USERPROFILE}/.claude/projects', '${HOME}/.claude/projects'];

export function quotaCheck(): ToolSteps {
  // Its windows come only in a turn's stream: the first real run is the reset check.
  return {};
}

export function parseQuota(): ReportedWindow[] {
  return [];
}

export function cleanup(run: RunSpec): ToolSteps {
  if (!run.session) return {};
  // The transcript `<session>.jsonl` (and a `<session>/` folder) in `projects/<cwd>/`, and that
  // folder too once nothing is left in it.
  return { files: PROJECTS.map((dir) => ({ dir, depth: 2, removeEmpty: true })) };
}

/** An interactive session's record (P11 point 0.6): its transcript, named after the session. */
export function sessionRecord(): ToolSteps {
  return { files: PROJECTS.map((dir) => ({ dir, depth: 2 })) };
}

/** Tokens per assistant message in a transcript; one message's lines repeat its usage. */
function transcriptUsage(files: AfterTurnInput['files']): Record<string, number> {
  const amounts = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  const seen = new Set<string>();
  for (const file of files.filter((one) => one.path.endsWith('.jsonl'))) {
    for (const line of file.content.split('\n')) {
      if (!line.startsWith('{')) continue;
      let entry: { type?: string; message?: { id?: string; usage?: Record<string, number> } };
      try {
        entry = JSON.parse(line) as typeof entry;
      } catch {
        continue;
      }
      const usage = entry.message?.usage;
      if (entry.type !== 'assistant' || !usage) continue;
      const id = entry.message?.id ?? line;
      if (seen.has(id)) continue;
      seen.add(id);
      amounts.input += usage.input_tokens ?? 0;
      amounts.output += usage.output_tokens ?? 0;
      amounts.cache_read += usage.cache_read_input_tokens ?? 0;
      amounts.cache_write += usage.cache_creation_input_tokens ?? 0;
    }
  }
  return amounts;
}

/** What the session added to its transcript (P11 point 0.6); none when there's none. */
export function sessionUsage(run: RunSpec, input: SessionRecordInput): Usage {
  if (!input.after.files.some((one) => one.path.endsWith('.jsonl'))) return null;
  const after = transcriptUsage(input.after.files);
  const before = transcriptUsage(input.before.files);
  const amounts: Record<string, number> = {};
  for (const [key, value] of Object.entries(after)) {
    amounts[key] = Math.max(0, value - (before[key as keyof typeof before] ?? 0));
  }
  return { unit: 'tokens', source: 'reported', amounts };
}

/** A headless turn's last answer, for `antctl ask` (P11 point 0.6). */
export function finalText(output: TurnOutput): ReportText {
  return parseReport(output);
}

export function userFiles(): string[] {
  return ['settings.json', 'CLAUDE.md'].flatMap((file) => [
    `\${USERPROFILE}/.claude/${file}`,
    `\${HOME}/.claude/${file}`,
  ]);
}

// Its history (ADR-0017 `historySource`, FR-08.26): one transcript per session, `<session>.jsonl`,
// in `projects/<the folder's path, each character that isn't a letter or digit as ->/` of your
// Claude Code folder, and the folder's project memory in `memory/` there. Subagents' transcripts sit
// in a folder per session and aren't sessions of their own.
const CLAUDE_HOMES = ['${CLAUDE_CONFIG_DIR}', '${USERPROFILE}/.claude', '${HOME}/.claude'];
/** Claude Code cuts a longer folder name and adds a hash of the path (may change). */
const MAX_PROJECT_NAME = 200;

/** The folder in `projects/` that holds a folder's transcripts. */
export function projectFolderName(folder: string): string {
  return folder.replace(/[^A-Za-z0-9]/g, '-');
}

export function historySource(folder: string): HistorySource {
  const name = projectFolderName(folder);
  // A cut name ends in a hash antctl can't make: any folder starting with it, matched by the cwd
  // its transcripts name.
  const long = name.length > MAX_PROJECT_NAME;
  const level = long ? `${name.slice(0, MAX_PROJECT_NAME)}-*` : name;
  const dirs = CLAUDE_HOMES.map((home) => `${home}/projects/${level}`);
  return {
    roots: CLAUDE_HOMES.map((home) => `${home}/projects`),
    sessions: [{ kind: 'files', dirs, name: '\\.jsonl$', match: long ? 'field' : 'place' }],
    files: [{ kind: 'memory', dirs: dirs.map((dir) => `${dir}/memory`), depth: 2, name: '\\.md$' }],
  };
}

interface TranscriptEntry {
  type?: string;
  sessionId?: string;
  cwd?: string;
  timestamp?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  message?: {
    model?: string;
    content?:
      | string
      | {
          type?: string;
          text?: string;
          name?: string;
          input?: Record<string, unknown>;
        }[];
  };
}

/** A tool call as one line: its name and the input that says most. */
function toolLine(name: string, input: Record<string, unknown> = {}): string {
  const key = [
    'command',
    'file_path',
    'path',
    'pattern',
    'url',
    'query',
    'description',
    'prompt',
  ].find((one) => typeof input[one] === 'string');
  return clip(`${name}: ${key ? String(input[key]) : JSON.stringify(input)}`);
}

/** A slash command's wrapper as the command typed; a command's own output left out. */
function userText(text: string): string {
  if (/<local-command-stdout>|<local-command-stderr>/.test(text)) return '';
  const command = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (command) {
    const args = /<command-args>([^<]*)<\/command-args>/.exec(text)?.[1]?.trim();
    return args ? `${command[1]} ${args}` : (command[1] ?? '');
  }
  return text.trim();
}

const isTime = (text: unknown): text is string =>
  typeof text === 'string' && !Number.isNaN(Date.parse(text));

export function parseSession(text: string): ParsedSession {
  const session: ParsedSession = { messages: [] };
  let first: number | undefined;
  let last: number | undefined;
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let entry: TranscriptEntry;
    try {
      entry = JSON.parse(line) as TranscriptEntry;
    } catch {
      continue;
    }
    if (typeof entry.sessionId === 'string' && entry.sessionId && !session.id) {
      session.id = entry.sessionId;
    }
    if (typeof entry.cwd === 'string' && entry.cwd && !session.folder) session.folder = entry.cwd;
    const at = isTime(entry.timestamp) ? Date.parse(entry.timestamp) : undefined;
    if (at !== undefined) {
      first = Math.min(first ?? at, at);
      last = Math.max(last ?? at, at);
    }
    if (entry.isSidechain || entry.isMeta || entry.isCompactSummary) continue;
    const when = at !== undefined ? { at: new Date(at).toISOString() } : {};
    const content = entry.message?.content;
    if (entry.type === 'user') {
      const said =
        typeof content === 'string'
          ? userText(content)
          : (content ?? [])
              .filter((block) => block.type === 'text' && typeof block.text === 'string')
              .map((block) => userText(block.text ?? ''))
              .join('\n')
              .trim();
      if (said) session.messages.push({ role: 'user', text: said, ...when });
    } else if (entry.type === 'assistant' && Array.isArray(content)) {
      const model = entry.message?.model;
      if (model && !model.startsWith('<') && !session.model) session.model = model;
      for (const block of content) {
        if (block.type === 'text' && block.text?.trim()) {
          session.messages.push({ role: 'agent', text: block.text.trim(), ...when });
        } else if (block.type === 'tool_use' && block.name) {
          session.messages.push({ role: 'tool', text: toolLine(block.name, block.input), ...when });
        }
      }
    }
  }
  if (first !== undefined) session.start = new Date(first).toISOString();
  if (last !== undefined) session.end = new Date(last).toISOString();
  // Its own models are Anthropic's; another model behind it says nothing about its vendor here.
  if (session.model && /claude|opus|sonnet|haiku|anthropic/i.test(session.model)) {
    session.vendor = VENDOR;
  }
  return session;
}

/**
 * The main session's folder marked trusted (FR-17.34, ADR-0021): Claude Code asks in a folder it hasn't
 * been told to trust, "No, exit" first. It keeps that per folder in its user config
 * (`~/.claude.json`, under `CLAUDE_CONFIG_DIR` when that's set): `projects.<folder>
 * .hasTrustDialogAccepted`, the folder with forward slashes on Windows (2.1.299).
 */
export function trustFolder(input: TrustInput): TrustEdit[] {
  const win = input.platform === 'win32';
  const sep = win ? '\\' : '/';
  const dir = input.env.CLAUDE_CONFIG_DIR || input.homedir;
  const file = `${dir.replace(/[\\/]+$/, '')}${sep}.claude.json`;
  const folder = win ? input.folder.replace(/\\/g, '/') : input.folder;
  return [
    { file, format: 'json', path: ['projects', folder, 'hasTrustDialogAccepted'], value: true },
  ];
}

// The module checked against the contract.
export default {
  ownSetup,
  reviewer,
  detect,
  parseDetect,
  supports,
  testModel,
  startCommand,
  resumeCommand,
  interactiveCommand,
  trim,
  abilityConfig,
  permissionFlags,
  askFlags,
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
