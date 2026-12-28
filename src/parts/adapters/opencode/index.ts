// The built-in OpenCode adapter (ADR-0017): detection, the abilities it supports, a turn's command
// line, the readers of its output, and cleanup. It only describes; the harness runs every command.
// Detection makes no model call: `--version`, and
// `models --standalone` (a private server, not your background service), which lists every usable
// provider's models; it succeeding is the login check (`auth list` misses logins given by
// environment or config). OpenCode takes its project folder from PWD, so PWD is set to the folder
// the command runs in (P02 trials). This file is self-contained, so a copy in your colony's
// adapters/opencode/ works as it is.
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
  SessionCheck,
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

const INSTALL = 'install OpenCode with `npm install -g @opencode/cli`';
const LOGIN = 'log in to a model provider with `opencode auth login`';

/** OpenCode's own provider: its free models need no login, so they're offered as lanes. */
const OWN_PROVIDER = 'opencode';

/** The vendor behind a model, guessed from its id (FR-08.04); the tier stays unconfirmed. */
export const VENDORS: readonly [RegExp, string][] = [
  [/deepseek/i, 'deepseek'],
  [/claude|anthropic/i, 'anthropic'],
  [/\bgpt|openai|\bo[34]\b/i, 'openai'],
  [/gemini|gemma|google/i, 'google'],
  [/qwen/i, 'alibaba'],
  [/kimi|moonshot/i, 'moonshot'],
  [/grok|x-ai/i, 'xai'],
  [/mimo|xiaomi/i, 'xiaomi'],
  [/nemotron|nvidia/i, 'nvidia'],
  [/llama|meta-/i, 'meta'],
  [/mistral|devstral|codestral/i, 'mistral'],
  [/glm|zhipu|z-ai/i, 'zhipu'],
  [/amazon|nova/i, 'amazon'],
];

/** The models this adapter knows by id, with a starting tier (FR-08.06); none yet (may change). */
export const MODELS: readonly { match: string; tier: ModelInfo['tier']; strengths: string[] }[] =
  [];

/** The pool a provider's models bill to: the provider's own name, OpenCode's as `opencode-zen`. */
export function poolOf(provider: string): string {
  return provider === OWN_PROVIDER ? 'opencode-zen' : provider;
}

function modelInfo(id: string): ModelInfo {
  const provider = id.split('/')[0] ?? id;
  const entry = MODELS.find((m) => m.match === id);
  return {
    model: id,
    vendor: VENDORS.find(([pattern]) => pattern.test(id.slice(provider.length)))?.[1] ?? 'unknown',
    tier: entry?.tier ?? 'unconfirmed',
    strengths: [...(entry?.strengths ?? [])],
    pool: poolOf(provider),
  };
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
    program: { command: 'opencode' },
    env: { PWD: '${cwd}' },
    commands: [
      { id: 'version', args: ['--version'], timeoutSeconds: 20 },
      { id: 'models', args: ['models', '--standalone'], timeoutSeconds: 60 },
    ],
  };
}

/** `provider/model` lines from `opencode models`. */
export function modelsFrom(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[A-Za-z0-9._-]+\/\S+$/.test(line));
}

export function parseDetect(input: DetectInput): DetectResult {
  if (!input.found) return { status: 'not-installed', models: [], pools: [], fix: INSTALL };
  const { version, models } = input.outputs;
  if (!ran(version) || version.code !== 0) {
    return {
      status: 'not-installed',
      models: [],
      pools: [],
      fix: `reinstall OpenCode: \`opencode --version\` failed (${why(version)})`,
    };
  }
  const result: DetectResult = { status: 'ready', models: [], pools: [] };
  const number = /\d+\.\d+\.\d+/.exec(version.stdout)?.[0];
  if (number) result.version = number;
  // A list that didn't answer in time says nothing of the login (R05 m4): the tool stays ready, so
  // the lanes it has keep their state, and the missing models are said plainly.
  if (models?.timedOut === true) {
    return {
      ...result,
      partial: "its model list didn't answer (it timed out), so none of its models were added",
    };
  }
  const listed = ran(models) && models.code === 0 ? modelsFrom(models.stdout) : [];
  if (listed.length === 0) {
    const detail = ran(models) && models.code === 0 ? 'it lists no models' : why(models);
    return { ...result, status: 'not-logged-in', fix: `${LOGIN} (\`opencode models\`: ${detail})` };
  }
  // Every provider's models can run to hundreds; lanes are offered for OpenCode's own provider
  // and the models this adapter knows, the rest counted (may change).
  const offered = listed.filter(
    (id) => id.startsWith(`${OWN_PROVIDER}/`) || MODELS.some((m) => m.match === id),
  );
  result.models = offered.map(modelInfo);
  const others = new Map<string, number>();
  for (const id of listed) {
    if (offered.includes(id)) continue;
    const provider = id.split('/')[0]!;
    others.set(provider, (others.get(provider) ?? 0) + 1);
  }
  if (others.size > 0) {
    const counts = [...others].map(([provider, n]) => `${provider} ${n}`).join(', ');
    result.skipped = {
      count: [...others.values()].reduce((sum, n) => sum + n, 0),
      note: `other providers' models (${counts}); add a lane by hand to use one`,
    };
  }
  // OpenCode reports no limit windows: a pool starts from its models' shipped default windows, and
  // the window sizes are learned from its limit errors (ADR-0030 point 4).
  const pools = new Map<string, PoolInfo>();
  for (const model of result.models) {
    const pool = pools.get(model.pool) ?? { name: model.pool, windows: [] };
    for (const window of defaultWindows(model.model)) {
      if (!pool.windows.some((one) => one.name === window.name)) pool.windows.push(window);
    }
    pools.set(model.pool, pool);
  }
  result.pools = [...pools.values()];
  return result;
}

/**
 * The shipped windows of a model's pool (ADR-0030 point 4), for a tool that reports none: OpenCode's
 * free models one `daily` window (the free limit's error gives a reset at 00:00 UTC), with no
 * estimate until the first limit error sets it; any other model none, until its first limit error
 * adds a window of the period its reset implies.
 */
export function defaultWindows(model: string): PoolInfo['windows'] {
  return /^opencode\/.*-free$/.test(model)
    ? [{ name: 'daily', period: 'daily', source: 'default' }]
    : [];
}

/** The kinds of ability need it can turn on (FR-08.16): its own web tools too. */
export function supports(): Supports {
  return ['program', 'tool-server', 'browser', 'credential', 'web'];
}

// Running a turn (ADR-0017, ADR-0020, ADR-0021, ADR-0030; P02 trials T3–T8). `run --standalone`
// (a private server, not your background service) with the prompt on stdin and JSON events out;
// the session id chosen up front (it must start with `ses`). The config folder is the task's own
// (OPENCODE_CONFIG_DIR replaces yours), its `instructions` list names the start-up context, and
// PWD is set, since OpenCode takes its project folder from it. The login stays in OpenCode's data
// folder, so the session lives there too, and is deleted with `session delete` at the end.

/** "Don't ask": approve what isn't explicitly denied; a permission it would ask for is refused. */
const DONT_ASK = ['--auto'];

/** The test model (ADR-0017): a free model of OpenCode's own provider, a `flash` one first. */
export function testModel(models: string[]): string | null {
  const free = models.filter((m) => m.startsWith(`${OWN_PROVIDER}/`) && /-free$/.test(m));
  return (
    free.find((m) => /flash/.test(m)) ??
    free[0] ??
    models.find((m) => m.startsWith(`${OWN_PROVIDER}/`)) ??
    null
  );
}

/**
 * "Ask first" (P21 part 1): no flag, since `--auto` is its only switch and antctl's own setup
 * (ADR-0020) carries no permission override, so without `--auto` it asks. It asks by default.
 */
const ASK: string[] = [];

export function permissionFlags(): string[] {
  return [...DONT_ASK];
}

export function askFlags(): string[] {
  return [...ASK];
}

/**
 * What it can trim (P22): its tools, exactly, through `permission` (see `levelDenies`); not its base.
 * On 2.2.6 an agent file under the config folder's `agent/` isn't found, and an agent defined in
 * `opencode.json` with its tools off hung for 2 minutes; its default base is about 6.5k tokens and
 * caches, so it keeps its own base. A denied action is refused at once, even under `--auto`.
 */
export function trim(): Trim {
  return { base: false, tools: 'exact' };
}

/**
 * The actions a run at `level` is denied (P50): `bash` below `shell`, `edit` below `edit`, and its
 * read tools at `none`. The `permission` keys are read from OpenCode's config schema.
 */
function levelDenies(level: ToolLevel | undefined): Record<string, 'deny'> {
  const keys: string[] = [];
  if (level === 'none') keys.push('read', 'glob', 'grep', 'list');
  if (level === 'none' || level === 'read') keys.push('edit');
  if (level === 'none' || level === 'read' || level === 'edit') keys.push('bash');
  return Object.fromEntries(keys.map((key) => [key, 'deny' as const]));
}

/** The task's config file, where the run's tool servers and permissions go with its instructions. */
const CONFIG_FILE = 'opencode/opencode.json';

/**
 * Turning abilities on (ADR-0017, P08 point 0.4): each tool server under `mcp` as a local one
 * (`command` with its arguments, `environment`), and OpenCode's own web tools denied through
 * `permission` (its actions `webfetch` and `websearch`, read from opencode 2.2.6) unless a need
 * says `web`. Its config folder is the task's own, so these are the only servers.
 */
export function abilityConfig(needs: RunNeeds): AbilityConfig {
  const mcp = Object.fromEntries(
    needs.servers.map((server) => [
      server.name,
      {
        type: 'local',
        command: [server.command, ...server.args],
        environment: server.env,
        enabled: true,
      },
    ]),
  );
  const config = {
    mcp,
    ...(needs.web ? {} : { permission: { webfetch: 'deny', websearch: 'deny' } }),
  };
  return { args: [], files: [{ path: CONFIG_FILE, content: JSON.stringify(config) }] };
}

const join = (run: RunSpec, ...parts: string[]): string =>
  [run.dir, ...parts].join(run.platform === 'win32' ? '\\' : '/');

/** What `abilityConfig` puts in the config file for the run's needs. */
function abilities(run: RunSpec): Record<string, unknown> {
  const needs: RunNeeds = run.needs ?? { servers: [], web: false, browser: false, adapters: {} };
  const file = abilityConfig(needs).files?.find((one) => one.path === CONFIG_FILE);
  const config = file ? (JSON.parse(file.content) as Record<string, unknown>) : {};
  const denies = levelDenies(run.tools);
  if (Object.keys(denies).length === 0) return config;
  const permission = (config.permission ?? {}) as Record<string, unknown>;
  return { ...config, permission: { ...permission, ...denies } };
}

const HOME = '${XDG_CONFIG_HOME:-~/.config}/opencode';

/** Where OpenCode keeps what you and a project set up, and what a run can get of it. */
export function ownSetup(): OwnPlaces {
  const json = 'json';
  const server = (file: string) =>
    ['mcp', 'mcp.servers'].map(
      (key) => ({ kind: 'server' as const, file, format: json, key }) as const,
    );
  const under = (dir: string) => ({
    subagents: [`${dir}/agent`, `${dir}/agents`],
    commands: [`${dir}/command`, `${dir}/commands`],
  });
  const loads = ['skill', 'subagent', 'command', 'server', 'plugin'] as const;
  return {
    project: {
      skills: ['.opencode/skill', '.opencode/skills', '.claude/skills', '.agents/skills'],
      ...under('.opencode'),
      tables: [...server('opencode.json'), ...server('opencode.jsonc')],
    },
    personal: {
      skills: [`${HOME}/skill`, `${HOME}/skills`, '~/.claude/skills', '~/.agents/skills'],
      ...under(HOME),
      instructions: [`${HOME}/AGENTS.md`],
      tables: [...server(`${HOME}/opencode.json`), ...server(`${HOME}/opencode.jsonc`)],
    },
    loads: { project: [...loads], all: [...loads, 'instructions'] },
    named: [],
    // A server or plug-in of yours can't be turned off alone, so below `full` none of it loads.
    belowFull: [],
    projectSkills: ['.opencode', '.agents'],
    // Its own loading of these can't be turned off apart from the rest of a project's setup.
    instructionFiles: ['AGENTS.md'],
  };
}

/** The task's config folder and the settings every turn needs. */
function setup(run: RunSpec): Pick<TurnCommand, 'env' | 'files'> {
  const config = { instructions: [run.context], ...abilities(run) };
  // All of yours: its folders are read as they are, and antctl's config comes on top of them.
  if (run.own?.level === 'all') {
    return { env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(config), PWD: run.cwd }, files: [] };
  }
  return {
    env: {
      OPENCODE_CONFIG_DIR: join(run, 'opencode'),
      // Claude Code's skills would load otherwise (about 2,400 tokens a turn, P02 T6).
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      // A repo's AGENTS.md files from the working folder up to the repo's root, and its
      // opencode.json: antctl loads the instruction files as project content (FR-08.25). A run
      // with the project's setup reads them itself, and antctl leaves them out.
      ...(run.own ? {} : { OPENCODE_DISABLE_PROJECT_CONFIG: '1' }),
      PWD: run.cwd,
    },
    files: [
      {
        path: CONFIG_FILE,
        content: `${JSON.stringify(config, null, 2)}\n`,
      },
    ],
  };
}

/**
 * The model, with the run's effort as its variant (`<provider>/<model>#<level>`). OpenCode lists no
 * variants, so a lane has levels only when you add them by hand; without them the model is as is.
 */
function model(run: RunSpec): string {
  return run.effort ? `${run.model}#${run.effort}` : run.model;
}

/** A session id OpenCode accepts: `ses` and letters or digits. */
function sessionId(run: RunSpec): string {
  return `ses_${run.uuid.replace(/-/g, '')}`;
}

export function startCommand(run: RunSpec): TurnCommand {
  const session = sessionId(run);
  return {
    args: [
      'run',
      '--standalone',
      ...(run.dontAskFlags ?? DONT_ASK),
      '--format',
      'json',
      '--model',
      model(run),
      '--session',
      session,
      // Kept out of your session lists.
      '--archived',
    ],
    stdin: run.prompt,
    ...setup(run),
    session,
  };
}

export function resumeCommand(run: RunSpec, session: string, message: string): TurnCommand {
  return {
    args: [
      'run',
      '--standalone',
      ...(run.dontAskFlags ?? DONT_ASK),
      '--format',
      'json',
      '--model',
      model(run),
      '--session',
      session,
    ],
    stdin: message,
    ...setup(run),
  };
}

/**
 * Its own interface (ADR-0017, ADR-0019, P11 point 0.6), on the session given or a new one named
 * up front (`--session` creates it when it doesn't exist), with the run's config folder holding the
 * context as its instructions, and "don't ask" (`DONT_ASK`) with auto-approve on; with it off it
 * passes `ASK`, none, since it asks by default (P21 part 1). Read from `opencode --help` (2.2.6);
 * to check by hand.
 */
export function interactiveCommand(
  run: RunSpec,
  options: InteractiveOptions,
): NonNullable<InteractiveCommand> {
  const session = options.session ?? sessionId(run);
  const { env, files } = setup({ ...run, context: options.contextFile });
  return {
    args: [
      '--standalone',
      ...(options.dontAsk !== false ? (run.dontAskFlags ?? DONT_ASK) : ASK),
      '--session',
      session,
    ],
    ...(env ? { env } : {}),
    ...(files ? { files } : {}),
    ...(options.session === undefined ? { session } : {}),
  };
}

interface Event {
  type?: string;
  timestamp?: number;
  sessionID?: string;
  part?: {
    text?: string;
    tool?: string;
    state?: { status?: string; input?: { command?: unknown }; error?: string };
    cost?: number;
    tokens?: {
      input?: number;
      output?: number;
      reasoning?: number;
      cache?: { read?: number; write?: number };
    };
  };
  error?: { type?: string; message?: string; retryAfterMs?: number };
}

function events(stdout: string): Event[] {
  const out: Event[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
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

/** A refused permission's messages (P02 T4): an explicit deny, and an ask in a headless run. */
const REFUSED = /permission denied|cannot ask the user for permission|was rejected/i;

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

/** OpenCode's tools under its `edit` permission, which write the files they name (P05 point 0.14). */
const WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'patch', 'apply_patch']);

/** The files an edit, write or patch tool call wrote: its file, or each file its patch names. */
function toolWrites(tool: string, input: Record<string, unknown>): string[] {
  if (!WRITE_TOOLS.has(tool)) return [];
  const file = input.filePath ?? input.file_path ?? input.path;
  if (typeof file === 'string') return [file];
  const patch = input.patchText ?? input.patch;
  if (typeof patch !== 'string') return [];
  return [...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map((m) =>
    m[1]!.trim(),
  );
}

export function parseTurn(output: TurnOutput): ParsedTurn {
  const all = events(output.stdout);
  const turn: ParsedTurn = { actions: [], refusals: [] };
  const session = all.find((e) => typeof e.sessionID === 'string')?.sessionID;
  if (session) turn.session = session;
  for (const event of all) {
    const part = event.part;
    if (event.type === 'tool_use' && part) {
      const input = part.state?.input ?? {};
      const command = typeof input.command === 'string' ? input.command : JSON.stringify(input);
      const ok = part.state?.status === 'completed';
      const action: ParsedTurn['actions'][number] = {
        kind: part.tool === 'shell' ? 'command' : 'tool',
        text: clip(`${part.tool}: ${command}`),
        ok,
      };
      const writes =
        typeof input.command === 'string'
          ? commandWrites(input.command)
          : toolWrites(part.tool ?? '', input);
      if (writes.length > 0) action.writes = writes;
      turn.actions.push(action);
      if (!ok && REFUSED.test(part.state?.error ?? '')) {
        turn.refusals.push(clip(`${part.tool}: ${command}`));
      }
    } else if (event.type === 'text' && part?.text) {
      turn.actions.push({ kind: 'message', text: clip(part.text) });
    }
  }
  const error = all.findLast((e) => e.type === 'error')?.error;
  if (error?.type === 'provider.auth') {
    turn.failure = { kind: 'login', message: clip(error.message ?? 'not logged in') };
  } else if (
    /Unrecognized flag|unknown (option|flag)|You must provide a message/i.test(
      `${output.stderr}\n${output.stdout}`,
    ) &&
    (output.code ?? 0) !== 0
  ) {
    turn.failure = {
      kind: 'adapter',
      message: clip(lastLine(output.stderr) || lastLine(output.stdout)),
    };
  } else if (all.length === 0 && (output.code ?? 0) !== 0) {
    turn.failure = {
      kind: 'adapter',
      message: lastLine(output.stderr) || `exit code ${output.code} with no output`,
    };
  } else if (error) {
    turn.failure = {
      kind: 'other',
      message: clip(error.message ?? error.type ?? 'the turn failed'),
    };
  }
  return turn;
}

export function parseReport(output: TurnOutput): ReportText {
  // The last step's text: what the agent said last.
  const all = events(output.stdout);
  const start = all.findLastIndex((e) => e.type === 'step_start');
  const texts = all
    .slice(Math.max(0, start))
    .filter((e) => e.type === 'text' && typeof e.part?.text === 'string')
    .map((e) => e.part!.text!);
  if (texts.length > 0) return { text: texts.join('') };
  const last = all.findLast((e) => e.type === 'text' && typeof e.part?.text === 'string');
  return { text: last?.part?.text ?? null };
}

export function afterTurn(): ToolSteps {
  // OpenCode reports no limit windows (ADR-0030).
  return {};
}

export function parseUsage(output: TurnOutput): Usage {
  // One `step_finish` per model step, each with that step's cost and tokens (P02 T8).
  const steps = events(output.stdout).filter((e) => e.type === 'step_finish' && e.part?.tokens);
  if (steps.length === 0) return null;
  const amounts: Record<string, number> = {
    input: 0,
    output: 0,
    reasoning: 0,
    cache_read: 0,
    cache_write: 0,
    cost_usd: 0,
  };
  for (const { part } of steps) {
    const tokens = part!.tokens!;
    amounts.input! += tokens.input ?? 0;
    amounts.output! += tokens.output ?? 0;
    amounts.reasoning! += tokens.reasoning ?? 0;
    amounts.cache_read! += tokens.cache?.read ?? 0;
    amounts.cache_write! += tokens.cache?.write ?? 0;
    amounts.cost_usd! += part!.cost ?? 0;
  }
  const last = steps.at(-1)!.part!.tokens!;
  const context =
    (last.input ?? 0) + (last.cache?.read ?? 0) + (last.cache?.write ?? 0) + (last.output ?? 0);
  return {
    unit: 'tokens',
    source: 'reported',
    amounts,
    ...(context > 0 ? { context } : {}),
  };
}

/**
 * `--session` makes a new session of that very id when there is none, and says nothing, so whether
 * it is there is asked first.
 */
export function sessionCheck(run: RunSpec, session: string): SessionCheck {
  const command = sessionRecord(run, session).commands![0]!;
  return { command: { ...command, id: 'session' }, gone: 'Session not found' };
}

/** A provider's limit, as OpenCode names it; plain rate limits are retried by OpenCode itself. */
const LIMITS = new Set([
  'provider.free-limit',
  'provider.quota',
  'provider.budget-limit',
  'provider.model-budget-limit',
  'provider.go-limit',
  'provider.chatgpt-limit',
]);

export function isLimitError(output: TurnOutput): Limit {
  const event = events(output.stdout).findLast(
    (e) => e.type === 'error' && LIMITS.has(e.error?.type ?? ''),
  );
  if (!event) return { limited: false };
  const limit: Limit = { limited: true };
  if (event.error?.message) limit.message = clip(event.error.message);
  if (typeof event.error?.retryAfterMs === 'number') {
    const from = typeof event.timestamp === 'number' ? event.timestamp : Date.now();
    limit.resetAt = new Date(from + event.error.retryAfterMs).toISOString();
  }
  return limit;
}

export function quotaCheck(): ToolSteps {
  // OpenCode reports no limit windows: the first real run is the reset check.
  return {};
}

export function parseQuota(): ReportedWindow[] {
  return [];
}

export function cleanup(run: RunSpec): ToolSteps {
  if (!run.session) return {};
  return {
    commands: [
      {
        id: 'delete',
        args: ['session', 'delete', '--standalone', run.session],
        env: { ...setup(run).env },
        timeoutSeconds: 60,
      },
    ],
  };
}

/**
 * An interactive session's record (P11 point 0.6): `opencode session export`, beside its `session
 * delete`, in the run's config folder; to check by hand.
 */
export function sessionRecord(run: RunSpec, session: string): ToolSteps {
  return {
    commands: [
      {
        id: 'export',
        args: ['session', 'export', '--standalone', session],
        env: { ...setup(run).env },
        timeoutSeconds: 60,
      },
    ],
  };
}

/** Every message's tokens and cost in an export, wherever they sit in it. */
function exportTokens(stdout: string): Record<string, number> | undefined {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const amounts = { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, cost_usd: 0 };
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const one of value) walk(one);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    const node = value as {
      tokens?: {
        input?: number;
        output?: number;
        reasoning?: number;
        cache?: { read?: number; write?: number };
      };
      cost?: number;
    };
    if (node.tokens && typeof node.tokens === 'object') {
      amounts.input += node.tokens.input ?? 0;
      amounts.output += node.tokens.output ?? 0;
      amounts.reasoning += node.tokens.reasoning ?? 0;
      amounts.cache_read += node.tokens.cache?.read ?? 0;
      amounts.cache_write += node.tokens.cache?.write ?? 0;
      if (typeof node.cost === 'number') amounts.cost_usd += node.cost;
      return;
    }
    for (const inner of Object.values(node)) walk(inner);
  };
  walk(data);
  return amounts;
}

/** What the session added (P11 point 0.6): the export after less the one before. */
export function sessionUsage(run: RunSpec, input: SessionRecordInput): Usage {
  const read = (side: AfterTurnInput): Record<string, number> | undefined => {
    const output = side.outputs.export;
    return output && output.code === 0 ? exportTokens(output.stdout) : undefined;
  };
  const after = read(input.after);
  if (!after) return null;
  const before = read(input.before) ?? {};
  const amounts: Record<string, number> = {};
  for (const [key, value] of Object.entries(after)) {
    amounts[key] = Math.max(0, value - (before[key] ?? 0));
  }
  return { unit: 'tokens', source: 'reported', amounts };
}

/** A headless turn's last answer, for `antctl ask` (P11 point 0.6). */
export function finalText(output: TurnOutput): ReportText {
  return parseReport(output);
}

export function userFiles(): string[] {
  // The task's own config folder replaces yours, so none of your files is read (ADR-0020).
  return [];
}

// Its history (ADR-0017 `historySource`, FR-08.26): OpenCode keeps its sessions in its own
// database, `opencode.db` in its data folder (`~/.local/share/opencode/` on every OS, or under
// `XDG_DATA_HOME`), each session with the folder it ran in (`directory`); its messages and their
// parts are rows holding JSON. The harness opens it read only and runs only these queries. A
// subagent's session (one with a parent) isn't a session of its own. OpenCode keeps no instruction
// or memory files per folder.
const DATA_DIRS = [
  '${XDG_DATA_HOME}/opencode',
  '${USERPROFILE}/.local/share/opencode',
  '${HOME}/.local/share/opencode',
];

export function historySource(): HistorySource {
  return {
    roots: DATA_DIRS.map((dir) => `${dir}/opencode.db`),
    sessions: [
      {
        kind: 'sqlite',
        files: DATA_DIRS.map((dir) => `${dir}/opencode.db`),
        sessions: `select s.id as id, s.directory as folder, s.time_created as start,
  s.time_updated as "end",
  (select coalesce(sum(length(m.data)), 0) from message m where m.session_id = s.id)
  + (select coalesce(sum(length(p.data)), 0) from part p where p.session_id = s.id) as bytes
from session s where s.parent_id is null`,
        read: [
          {
            name: 'session',
            sql: 'select id, directory, time_created, time_updated from session where id = :id',
          },
          {
            name: 'message',
            sql: 'select id, time_created, data from message where session_id = :id order by time_created, id',
          },
          {
            name: 'part',
            sql: 'select message_id, time_created, data from part where session_id = :id order by time_created, id',
          },
        ],
      },
    ],
    files: [],
  };
}

interface Row {
  query?: string;
  row?: {
    id?: string;
    message_id?: string;
    directory?: string;
    time_created?: number;
    time_updated?: number;
    data?: string;
  };
}

interface MessageData {
  role?: string;
  modelID?: string;
  providerID?: string;
  model?: { modelID?: string; providerID?: string };
}

interface PartData {
  type?: string;
  text?: string;
  synthetic?: boolean;
  tool?: string;
  state?: { input?: Record<string, unknown> };
}

const atOf = (ms: unknown): { at?: string } =>
  typeof ms === 'number' && Number.isFinite(ms) ? { at: new Date(ms).toISOString() } : {};

/** A tool call as one line: its name and the input that says most. */
function partToolLine(name: string, input: Record<string, unknown> = {}): string {
  const key = ['command', 'filePath', 'path', 'pattern', 'url', 'query', 'description'].find(
    (one) => typeof input[one] === 'string',
  );
  return clip(`${name}: ${key ? String(input[key]) : JSON.stringify(input)}`);
}

/** One session from its rows, as the harness hands them over: one JSON line per row. */
export function parseSession(text: string): ParsedSession {
  const session: ParsedSession = { messages: [] };
  const messages: {
    id: string;
    role: string;
    time?: number;
    parts: { time?: number; data: PartData }[];
  }[] = [];
  const byId = new Map<string, (typeof messages)[number]>();
  let provider: string | undefined;
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let entry: Row;
    try {
      entry = JSON.parse(line) as Row;
    } catch {
      continue;
    }
    const row = entry.row ?? {};
    let data: unknown;
    try {
      data = row.data === undefined ? {} : JSON.parse(row.data);
    } catch {
      continue;
    }
    if (entry.query === 'session') {
      if (row.id) session.id = row.id;
      if (row.directory) session.folder = row.directory;
      if (typeof row.time_created === 'number')
        session.start = new Date(row.time_created).toISOString();
      if (typeof row.time_updated === 'number')
        session.end = new Date(row.time_updated).toISOString();
    } else if (entry.query === 'message' && row.id) {
      const one = data as MessageData;
      const message = {
        id: row.id,
        role: one.role ?? '',
        ...(typeof row.time_created === 'number' ? { time: row.time_created } : {}),
        parts: [],
      };
      messages.push(message);
      byId.set(row.id, message);
      const model = one.modelID ?? one.model?.modelID;
      if (one.role === 'assistant' && model && !session.model) {
        session.model = model;
        provider = one.providerID ?? one.model?.providerID;
      }
    } else if (entry.query === 'part' && row.message_id) {
      byId.get(row.message_id)?.parts.push({
        ...(typeof row.time_created === 'number' ? { time: row.time_created } : {}),
        data: data as PartData,
      });
    }
  }
  for (const message of messages) {
    if (message.role === 'user') {
      const said = message.parts
        .filter((part) => part.data.type === 'text' && !part.data.synthetic && part.data.text)
        .map((part) => part.data.text)
        .join('\n')
        .trim();
      if (said) session.messages.push({ role: 'user', text: said, ...atOf(message.time) });
    } else if (message.role === 'assistant') {
      for (const part of message.parts) {
        if (part.data.type === 'text' && part.data.text?.trim() && !part.data.synthetic) {
          session.messages.push({ role: 'agent', text: part.data.text.trim(), ...atOf(part.time) });
        } else if (part.data.type === 'tool' && part.data.tool) {
          session.messages.push({
            role: 'tool',
            text: partToolLine(part.data.tool, part.data.state?.input),
            ...atOf(part.time),
          });
        }
      }
    }
  }
  if (session.model) {
    const vendor =
      VENDORS.find(([pattern]) => pattern.test(session.model ?? ''))?.[1] ??
      VENDORS.find(([pattern]) => pattern.test(provider ?? ''))?.[1];
    if (vendor) session.vendor = vendor;
  }
  return session;
}

/** OpenCode never asks whether to trust a folder (FR-17.34, ADR-0021): nothing to mark. */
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
