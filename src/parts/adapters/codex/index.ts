// The built-in Codex adapter (ADR-0017): detection, the abilities it supports, a turn's command
// line, the readers of its output, and cleanup. It only describes; the harness runs every command
// and reads every file. Detection makes no model call and no network call:
// `--version`, `login status` (exit 0 or 1, text on stderr) and `debug models`, which prints the
// list Codex saved on its last run (or its bundled catalog before the first run) (P02 trials).
// This file is self-contained, so a copy in your colony's adapters/codex/ works as it is.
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
  ReportedWindow,
  ReportText,
  Reviewer,
  ReviewResult,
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

const POOL = 'chatgpt-plan';
const VENDOR = 'openai';
const INSTALL = 'install Codex with `npm install -g @openai/codex`';
const LOGIN = 'log in with `codex login`';

interface Known {
  match: string;
  tier: ModelInfo['tier'];
  strengths: string[];
}

/** The models this adapter knows (FR-08.06), by family: starting guesses from Codex's own descriptions. */
export const MODELS: readonly Known[] = [
  { match: 'gpt-*-astra', tier: 'strong', strengths: ['coding', 'planning', 'review'] },
  { match: 'gpt-*-sol', tier: 'mid', strengths: ['coding', 'review'] },
  { match: 'gpt-*-terra', tier: 'mid', strengths: ['coding', 'computer-use'] },
  { match: 'gpt-*-luna', tier: 'cheap', strengths: ['small-edits', 'summaries'] },
  { match: 'gpt-reserve', tier: 'cheap', strengths: ['coding'] },
];

/** The effort scale (ADR-0017); a level Codex lists outside it (e.g. `ultra`) isn't offered. */
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Its fast, cheap family: a test task's model, and the one offered when Codex lists nothing. */
const CHEAP = /-luna$/;

function known(model: string): Known | undefined {
  return (
    MODELS.find((entry) => entry.match === model) ??
    MODELS.find((entry) => {
      const [head, tail] = entry.match.split('*');
      return (
        tail !== undefined &&
        model.length > head!.length + tail.length &&
        model.startsWith(head!) &&
        model.endsWith(tail)
      );
    })
  );
}

function modelInfo(model: string, name?: string, efforts?: ModelInfo['efforts']): ModelInfo {
  const entry = known(model);
  const info: ModelInfo = {
    model,
    vendor: VENDOR,
    tier: entry?.tier ?? 'unconfirmed',
    strengths: [...(entry?.strengths ?? [])],
    pool: POOL,
  };
  if (name) info.name = name;
  if (efforts) info.efforts = efforts;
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

export function detect(): DetectPlan {
  return {
    program: {
      command: 'codex',
      // codex.js only starts this native program, so the harness starts it directly (ADR-0020).
      native: [
        'node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe',
        'node_modules/@openai/codex-win32-arm64/vendor/aarch64-pc-windows-msvc/bin/codex.exe',
        'node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex',
        'node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex',
        'node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex',
        'node_modules/@openai/codex-darwin-x64/vendor/x86_64-apple-darwin/bin/codex',
      ],
    },
    commands: [
      { id: 'version', args: ['--version'], timeoutSeconds: 20 },
      { id: 'login', args: ['login', 'status'], timeoutSeconds: 20 },
      { id: 'models', args: ['debug', 'models'], timeoutSeconds: 20 },
      // The list that ships with it, for when the other one is empty (before its first run) or doesn't answer.
      { id: 'bundled', args: ['debug', 'models', '--bundled'], timeoutSeconds: 20 },
    ],
  };
}

interface CodexModel {
  slug: string;
  name?: string;
  hidden: boolean;
  /** Its `supported_reasoning_levels` on the scale. */
  efforts: NonNullable<ModelInfo['efforts']>;
}

/** The models in `debug models` output; undefined when it can't be read. */
export function modelsFrom(stdout: string): CodexModel[] | undefined {
  try {
    const parsed = JSON.parse(stdout) as { models?: unknown };
    if (!Array.isArray(parsed.models)) return undefined;
    return parsed.models
      .map(
        (m) =>
          m as {
            slug?: unknown;
            display_name?: unknown;
            visibility?: unknown;
            supported_reasoning_levels?: unknown;
          },
      )
      .filter((m): m is typeof m & { slug: string } => typeof m.slug === 'string')
      .map((m) => {
        const levels = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((level) => (level as { effort?: unknown }).effort)
          : [];
        return {
          slug: m.slug,
          ...(typeof m.display_name === 'string' ? { name: m.display_name } : {}),
          hidden: m.visibility === 'hide',
          efforts: EFFORTS.filter((effort) => levels.includes(effort)),
        };
      });
  } catch {
    return undefined;
  }
}

export function parseDetect(input: DetectInput): DetectResult {
  if (!input.found) return { status: 'not-installed', models: [], pools: [], fix: INSTALL };
  const { version, login, models, bundled } = input.outputs;
  if (!ran(version) || version.code !== 0) {
    return {
      status: 'not-installed',
      models: [],
      pools: [],
      fix: `reinstall Codex: \`codex --version\` failed (${why(version)})`,
    };
  }
  const result: DetectResult = { status: 'ready', models: [], pools: [] };
  const number = /\d+\.\d+\.\d+/.exec(version.stdout)?.[0];
  if (number) result.version = number;
  // The exit code is the signal: the text goes to stderr and its wording may change.
  if (!ran(login) || login.code !== 0) return { ...result, status: 'not-logged-in', fix: LOGIN };
  const listed = ran(models) && models.code === 0 ? modelsFrom(models.stdout) : undefined;
  // Only the models Codex's picker shows; hidden ones are reviewers and special variants.
  const shown = (listed ?? []).filter((m) => !m.hidden);
  const hidden = (listed ?? []).length - shown.length;
  // Nothing listed: only the newest cheap one of the list it ships with.
  const shipped = ran(bundled) && bundled.code === 0 ? modelsFrom(bundled.stdout) : undefined;
  const cheap = (shipped ?? [])
    .filter((m) => !m.hidden && CHEAP.test(m.slug))
    .sort((a, b) => b.slug.localeCompare(a.slug, 'en', { numeric: true }))
    .slice(0, 1);
  result.models = (shown.length > 0 ? shown : cheap).map((m) =>
    modelInfo(m.slug, m.name, m.efforts),
  );
  // A list that didn't answer, or is empty (Codex before its first run), is said plainly (R05 m4).
  const added = cheap[0] ? `only ${cheap[0].slug} was added` : 'none of its models were added';
  if (listed === undefined) {
    result.partial = `its model list didn't answer (${why(models)}), so ${added}`;
  } else if (shown.length === 0) {
    result.partial = `it lists no models yet, so ${added}; start \`codex\` once`;
  }
  if (hidden > 0) {
    result.skipped = {
      count: hidden,
      note: "hidden in Codex's model picker; add a lane by hand to use one",
    };
  }
  // Codex reports its windows (length and reset) in its session file after a run; their length
  // is known only then. Its first window there is `primary`.
  result.pools = [{ name: POOL, windows: [{ name: 'primary', source: 'reported' }] }];
  return result;
}

/** The kinds of ability need it can turn on (FR-08.16): its own web search too. */
export function supports(): Supports {
  return ['program', 'tool-server', 'browser', 'credential', 'web'];
}

// Running a turn (ADR-0017, ADR-0020, ADR-0021, ADR-0030; P02 trials T3–T8). `exec --json` with
// the prompt on stdin; the session id is the `thread_id` of the first event, resumed with `exec
// resume`; no option adds a context file on top of Codex's own prompt, so the start-up context
// goes in the first message (ADR-0008). Usage in the stream is the session's running total, and
// the window shares are only in Codex's session file, read after the turn.

/** "Don't ask" (ADR-0021), on `exec`, `exec resume` and the interactive `resume` alike. */
const DONT_ASK = ['--dangerously-bypass-approvals-and-sandbox'];

/** "Ask first" (P21 part 1), on the interactive `resume` when auto-approve is off. */
const ASK = ['--ask-for-approval', 'on-request'];

/**
 * Only antctl's setup (ADR-0020): none of your config, profiles, tool servers, rules or skills.
 * A task's folder isn't a git repo, so the repo check is skipped.
 */
const SETUP = [
  '--ignore-user-config',
  '--ignore-rules',
  '-c',
  'skills.include_instructions=false',
  // A repo's AGENTS.md files: antctl loads them as project content (FR-08.25, ADR-0008 point 2).
  '-c',
  'project_doc_max_bytes=0',
  // Codex's own question tools, `request_user_input` and `request_user_input_async`: nobody sees what they
  // ask in a background run. The first is refused; the second says "accepted", and the agent then waits for
  // an answer that can't come. Without them it asks as antctl tells it to (`antctl request`, or its report).
  // Read from codex 0.172.0 and 0.180.0, where this one setting turns both off.
  '-c',
  'tools.experimental_request_user_input.enabled=false',
  '--skip-git-repo-check',
];

const HOME = '${CODEX_HOME:-~/.codex}';

/** Where Codex keeps what you and a project set up, and what a run can get of it. */
export function ownSetup(): OwnPlaces {
  const toml = 'toml';
  return {
    project: {
      skills: ['.agents/skills'],
      tables: [
        { kind: 'server', file: '.codex/config.toml', format: toml, key: 'mcp_servers' },
        { kind: 'hook', file: '.codex/hooks.json', format: 'json', key: 'hooks' },
      ],
    },
    personal: {
      skills: ['~/.agents/skills', `${HOME}/skills`],
      commands: [`${HOME}/prompts`],
      instructions: [`${HOME}/AGENTS.md`],
      tables: [
        { kind: 'server', file: `${HOME}/config.toml`, format: toml, key: 'mcp_servers' },
        { kind: 'plugin', file: `${HOME}/config.toml`, format: toml, key: 'plugins' },
        { kind: 'hook', file: `${HOME}/hooks.json`, format: 'json', key: 'hooks' },
      ],
    },
    // At `project` your config isn't read, so a project's hooks have no record of your trust.
    loads: { project: ['server'], all: ['skill', 'server', 'hook', 'plugin', 'instructions'] },
    named: ['server'],
    belowFull: ['skill', 'instructions'],
    accounts: true,
    leaves: ['skill', 'server', 'hook'],
    leavesByListing: true,
  };
}

/** Its own reviewer, `codex exec review`, whose findings antctl reads (0.172.0). */
export function reviewer(): Reviewer {
  return { name: 'codex exec review', reads: true };
}

/** A project's folders as ones Codex trusts, for this run only: nothing is written to your config. */
function trusted(folders: readonly string[]): string {
  const literal = (text: string): string => (text.includes("'") ? toml(text) : `'${text}'`);
  const tables = folders.map((folder) => `${literal(folder)} = { trust_level = 'trusted' }`);
  return `projects={ ${tables.join(', ')} }`;
}

/**
 * The setup flags of a run: antctl's alone (`SETUP`), or with as much of yours as it gets. Your
 * config is read for `all` and for a named server, and antctl's own values still win over it.
 */
function setupArgs(run: RunSpec): string[] {
  const own = run.own;
  if (!own) return SETUP;
  const off = (name: string): string[] => ['-c', `features.${name}=false`];
  // Below `full` a `project` run reads none of the project's config: nothing of it may load then.
  const trust = own.folders.length > 0 && (own.full || own.level !== 'project');
  return [
    ...(own.level === 'project' ? ['--ignore-user-config'] : []),
    ...(own.level === 'all' ? [] : ['--ignore-rules']),
    ...(own.level === 'all' && !own.out?.allSkills
      ? []
      : ['-c', 'skills.include_instructions=false']),
    // What antctl needs, whatever your config says.
    ...SETUP.slice(SETUP.indexOf('project_doc_max_bytes=0') - 1),
    '-c',
    `model_provider=${toml('openai')}`,
    ...(trust ? ['-c', trusted(own.folders)] : []),
    ...(own.accounts ? [] : off('apps')),
    ...(own.full && own.level === 'all'
      ? own.out?.hooks
        ? off('hooks')
        : []
      : [...off('hooks'), ...off('plugins')]),
    // At `project` your servers aren't read at all, so only what is left out needs saying.
    ...(own.level === 'project' ? (own.out?.servers ?? []) : own.off).flatMap((name) => [
      '-c',
      `mcp_servers.${tomlKey(name)}.enabled=false`,
    ]),
  ];
}

/** The test model (ADR-0017): the first `*-luna` its list shows, its fast and cheap kind. */
export function testModel(models: string[]): string | null {
  return models.find((model) => CHEAP.test(model)) ?? null;
}

export function permissionFlags(): string[] {
  return [...DONT_ASK];
}

export function askFlags(): string[] {
  return [...ASK];
}

/** A TOML basic string: JSON's escapes are TOML's. */
const toml = (text: string): string => JSON.stringify(text);

/** A TOML key: bare when it can be, quoted otherwise. */
const tomlKey = (key: string): string => (/^[A-Za-z0-9_-]+$/.test(key) ? key : toml(key));

/**
 * Turning abilities on (ADR-0017, P08 point 0.4): each tool server as `-c mcp_servers.<name>.…`
 * overrides (your config isn't read, so these are the only ones), and Codex's own web search
 * `disabled` unless a need says `web` (then `live`). The modes `disabled`, `cached`, `indexed` and
 * `live` are read from codex 0.172.0's program, since its help shows only `--search`.
 */
export function abilityConfig(needs: RunNeeds): AbilityConfig {
  const args = ['-c', `web_search=${toml(needs.web ? 'live' : 'disabled')}`];
  for (const server of needs.servers) {
    const key = `mcp_servers.${tomlKey(server.name)}`;
    args.push('-c', `${key}.command=${toml(server.command)}`);
    args.push('-c', `${key}.args=[${server.args.map(toml).join(', ')}]`);
    const env = Object.entries(server.env);
    if (env.length > 0) {
      const table = env.map(([name, value]) => `${tomlKey(name)} = ${toml(value)}`).join(', ');
      args.push('-c', `${key}.env={ ${table} }`);
    }
  }
  return { args };
}

/** The run's tool servers and web search, on every turn (P08 point 0.4). */
function abilities(run: RunSpec): string[] {
  return abilityConfig(run.needs ?? { servers: [], web: false, browser: false, adapters: {} }).args;
}

/** The model and the run's effort, on every turn, resumes included (ADR-0017). */
function model(run: RunSpec): string[] {
  return ['-m', run.model, ...(run.effort ? ['-c', `model_reasoning_effort="${run.effort}"`] : [])];
}

/**
 * What this tool can trim (P22): its base prompt, and its tools coarsely, by sandbox. On Windows a
 * level that writes runs without the sandbox (`permissions`), so it has every tool there.
 */
export function trim(platform: string): Trim {
  return {
    base: true,
    tools: 'coarse',
    ...(platform === 'win32' ? { allTools: ['edit', 'shell'] as ToolLevel[] } : {}),
  };
}

/** The sandbox per level below `full` (P22): reading only, or writing in the workspace. */
const SANDBOX: Record<Exclude<ToolLevel, 'full'>, 'read-only' | 'workspace-write'> = {
  none: 'read-only',
  read: 'read-only',
  edit: 'workspace-write',
  // eslint-disable-next-line no-restricted-syntax -- the "shell" tool level (P22), not a spawn option
  shell: 'workspace-write',
};

/**
 * The permission flags of a headless turn. At `full` (or no level) they're "don't ask"; below it
 * `--dangerously-bypass-approvals-and-sandbox` would switch the sandbox off, so the level's sandbox
 * is set and approvals are never asked for (P22). `exec` takes `-s` but no `-a`, and `exec resume`
 * takes neither (`codex exec --help`, 0.172.0), so approvals and the resume's sandbox go as `-c`.
 */
function permissions(run: RunSpec, resume: boolean): string[] {
  const level = run.tools ?? 'full';
  if (level === 'full') return [...(run.dontAskFlags ?? DONT_ASK)];
  const sandbox = SANDBOX[level];
  // On Windows `workspace-write` left the run unable to write anything (P22's measured runs, 0.172.0),
  // so a level that writes runs there without the sandbox: every tool, the slim base kept.
  if (sandbox === 'workspace-write' && run.platform === 'win32') {
    return [...(run.dontAskFlags ?? DONT_ASK)];
  }
  return [
    ...(resume ? ['-c', `sandbox_mode=${toml(sandbox)}`] : ['-s', sandbox]),
    '-c',
    `approval_policy=${toml('never')}`,
    // Without a sandbox of its own there, a read-only run on Windows is refused every command, even
    // listing a folder. This one needs no set-up and still denies every write (0.172.0).
    ...(run.platform === 'win32' ? ['-c', `windows.sandbox=${toml('unelevated')}`] : []),
  ];
}

/**
 * Windows doesn't start the Microsoft Store's PowerShell in the `unelevated` sandbox ("Access is
 * denied"), and Codex looks for another copy only in its other sandboxes (0.180.0, openai/codex#35871).
 * Without it on the PATH, Codex takes an installed PowerShell 7, else the one Windows comes with.
 */
function shells(run: RunSpec): Pick<TurnCommand, 'notFromStore'> {
  const level = run.tools ?? 'full';
  const sandboxed = level !== 'full' && SANDBOX[level] === 'read-only';
  return run.platform === 'win32' && sandboxed ? { notFromStore: ['pwsh'] } : {};
}

/** On the slim base (P22) `baseText` replaces Codex's own instructions, from a file of the task folder. */
const slim = (run: RunSpec): boolean => run.base === 'slim' && run.baseText !== undefined;

const BASE_FILE = 'codex/base.md';

/**
 * Its stronger models also have `send_message_to_user_async`, offered for "the concise question or
 * update", and no setting turns it off (0.180.0). A question sent with it reaches nobody, so the agent
 * is told how one is asked here.
 */
const ASK_HINT =
  "Nobody reads a message you send during your turn, and no reply can come before the turn ends, so never wait or sleep for one. If you need an answer to go on, ask the way your instructions say and end your turn. Where you end with a report or an answer block, that is 'needs-decision', with the question itself in full.";

/** The slim base's file as a `-c` override, and the file itself (P22); none on the full base. */
function base(run: RunSpec): { args: string[]; files: NonNullable<TurnCommand['files']> } {
  if (!slim(run)) return { args: [], files: [] };
  const sep = run.platform === 'win32' ? '\\' : '/';
  const path = [run.dir, ...BASE_FILE.split('/')].join(sep);
  // `toml` escapes a Windows path's backslashes.
  return {
    args: ['-c', `model_instructions_file=${toml(path)}`],
    files: [{ path: BASE_FILE, content: `${run.baseText!.trimEnd()}\n${ASK_HINT}\n` }],
  };
}

/**
 * A turn of `codex exec review`, with what to look at as its instructions: it can't take them
 * together with `--uncommitted`, `--base` or `--commit`. It takes no `-C`, and its sandbox as `-c`;
 * `review_model` keeps your config from moving it to another model.
 */
function reviewCommand(run: RunSpec): TurnCommand {
  return {
    args: [
      'exec',
      'review',
      '--json',
      ...permissions(run, true),
      ...setupArgs(run),
      ...abilities(run),
      '-c',
      `review_model=${toml(run.model)}`,
      ...model(run),
      '-',
    ],
    stdin: `${run.contextText.trimEnd()}\n\n${run.prompt}`,
    ...shells(run),
  };
}

export function startCommand(run: RunSpec): TurnCommand {
  if (run.review) return reviewCommand(run);
  const { args, files } = base(run);
  return {
    args: [
      'exec',
      '--json',
      ...permissions(run, false),
      ...setupArgs(run),
      ...abilities(run),
      ...args,
      '-C',
      run.cwd,
      ...model(run),
      '-',
    ],
    // On the slim base the context is already in `baseText`; otherwise it leads the first message.
    stdin: slim(run) ? run.prompt : `${run.contextText.trimEnd()}\n\n${ASK_HINT}\n\n${run.prompt}`,
    ...shells(run),
    ...(files.length > 0 ? { files } : {}),
  };
}

export function resumeCommand(run: RunSpec, session: string, message: string): TurnCommand {
  // `exec resume` takes no -C: the session keeps its folder (P02 T4).
  const { args, files } = base(run);
  return {
    args: [
      'exec',
      'resume',
      '--json',
      ...permissions(run, true),
      ...setupArgs(run),
      ...abilities(run),
      ...args,
      ...model(run),
      session,
      '-',
    ],
    stdin: message,
    ...shells(run),
    ...(files.length > 0 ? { files } : {}),
  };
}

/**
 * Its own interactive mode (ADR-0017, ADR-0019, P11 point 0.6): `resume` on the session, in "don't
 * ask" (`DONT_ASK`) with auto-approve on, in "ask first" (`ASK`) with it off, whatever your config
 * sets (P21 part 1). The headless first turn stays in "don't ask": it only reads the context and
 * answers one word. Its interactive mode has no
 * `--ignore-user-config` or `--ignore-rules` (`codex resume --help`, 0.172.0), so only the overrides
 * it takes keep skills' and a repo's instructions out; your Codex config loads. Codex takes the
 * context only as a first message, so a new session opens with a headless first turn
 * (`firstTurn`). To check by hand.
 */
export function interactiveCommand(
  run: RunSpec,
  options: InteractiveOptions,
): NonNullable<InteractiveCommand> {
  const session = options.session;
  if (session === undefined) return { firstTurn: true };
  return {
    args: [
      'resume',
      ...(options.dontAsk !== false ? (run.dontAskFlags ?? DONT_ASK) : ASK),
      '-c',
      'skills.include_instructions=false',
      '-c',
      'project_doc_max_bytes=0',
      ...abilities(run),
      ...model(run),
      session,
    ],
  };
}

interface Event {
  type?: string;
  thread_id?: string;
  message?: string;
  error?: { message?: string };
  item?: {
    type?: string;
    command?: string;
    exit_code?: number | null;
    status?: string;
    changes?: { path?: string; kind?: string }[];
    text?: string;
    message?: string;
  };
  usage?: Record<string, number>;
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

/** Errors in the stream: retries, and the turn's failure. */
function errorTexts(all: Event[]): string[] {
  return all
    .map((e) => (e.type === 'error' ? e.message : e.type === 'turn.failed' ? e.error?.message : ''))
    .filter((text): text is string => typeof text === 'string' && text !== '');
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

export function parseTurn(output: TurnOutput): ParsedTurn {
  const all = events(output.stdout);
  const turn: ParsedTurn = { actions: [], refusals: [] };
  const session = all.find((e) => e.type === 'thread.started')?.thread_id;
  if (session) turn.session = session;
  for (const event of all) {
    const item = event.item;
    if (event.type !== 'item.completed' || !item) continue;
    if (item.type === 'command_execution') {
      const action: ParsedTurn['actions'][number] = {
        kind: 'command',
        text: clip(item.command ?? ''),
        ok: item.exit_code === 0,
      };
      const writes = commandWrites(item.command ?? '');
      if (writes.length > 0) action.writes = writes;
      turn.actions.push(action);
    } else if (item.type === 'file_change') {
      // Its own patch tool: each file added, updated or deleted (P05 point 0.14).
      const changes = (item.changes ?? []).filter((change) => typeof change.path === 'string');
      turn.actions.push({
        kind: 'tool',
        text: clip(
          `file_change: ${changes.map((change) => `${change.kind ?? 'update'} ${change.path}`).join(', ')}`,
        ),
        ok: item.status !== 'failed',
        writes: changes.map((change) => change.path!),
      });
    } else if (item.type === 'agent_message') {
      turn.actions.push({ kind: 'message', text: clip(item.text ?? '') });
    } else if (item.type === 'error') {
      turn.actions.push({ kind: 'other', text: clip(item.message ?? ''), ok: false });
    }
  }
  // A refused command shows only as an ERROR line on stderr (P02 T4).
  for (const line of output.stderr.split('\n')) {
    if (/\bERROR\b/.test(line) && /rejected|blocked by policy/i.test(line)) {
      turn.refusals.push(clip(line.trim()));
    }
  }
  const errors = errorTexts(all);
  // `exec resume` of a session it doesn't have ends before any event (0.172.0).
  const gone =
    all.length === 0 &&
    (output.code ?? 0) !== 0 &&
    /no rollout found for thread id/.test(output.stderr);
  if (gone) {
    turn.sessionGone = true;
    turn.failure = { kind: 'other', message: 'the session to resume is gone' };
  } else if (errors.some((text) => /401|unauthorized|not logged in|log in/i.test(text))) {
    turn.failure = { kind: 'login', message: clip(errors.at(-1)!) };
  } else if (
    all.length === 0 &&
    /not logged in|401 unauthorized|codex login/i.test(output.stderr)
  ) {
    turn.failure = { kind: 'login', message: lastLine(output.stderr) };
  } else if (all.length === 0 && (output.code ?? 0) !== 0) {
    // An unknown flag or command ends before any event, with clap's message on stderr.
    turn.failure = {
      kind: 'adapter',
      message: lastLine(output.stderr) || `exit code ${output.code} with no output`,
    };
  } else if (all.some((e) => e.type === 'turn.failed')) {
    turn.failure = { kind: 'other', message: clip(errors.at(-1) ?? 'the turn failed') };
  } else if (!all.some((e) => e.type === 'turn.completed') && !output.timedOut) {
    turn.failure = { kind: 'adapter', message: 'the turn ended without turn.completed' };
  }
  return turn;
}

export function parseReport(output: TurnOutput): ReportText {
  const message = events(output.stdout).findLast(
    (e) => e.type === 'item.completed' && e.item?.type === 'agent_message',
  );
  return { text: message?.item?.text ?? null };
}

/** Codex's session files: `sessions/YYYY/MM/DD/rollout-<time>-<thread_id>.jsonl`. */
const SESSIONS = ['${USERPROFILE}/.codex/sessions', '${HOME}/.codex/sessions'];

export function afterTurn(run: RunSpec): ToolSteps {
  if (!run.session) return {};
  // A review runs in a session of its own, under another id: among the newest files.
  return {
    files: SESSIONS.map((dir) => ({ dir, depth: 4, ...(run.review ? { newest: 10 } : {}) })),
  };
}

/** The session file of the review that the thread `thread` started. */
function reviewFile(after: AfterTurnInput, thread: string | undefined): string | undefined {
  if (thread === undefined) return undefined;
  return after.files.find((file) => {
    const first = file.content.slice(0, file.content.indexOf('\n'));
    return first.includes(`"parent_thread_id":"${thread}"`);
  })?.content;
}

const threadOf = (output: TurnOutput): string | undefined =>
  events(output.stdout).find((e) => e.type === 'thread.started')?.thread_id;

interface ReviewFinding {
  title?: string;
  body?: string;
  code_location?: { absolute_file_path?: string; line_range?: { start?: number } };
}

/** The findings in the review's own last message, which is JSON; undefined when it isn't. */
function findingsIn(content: string): ReviewFinding[] | undefined {
  const line = content.split('\n').findLast((one) => one.includes('"task_complete"'));
  if (line === undefined) return undefined;
  try {
    const event = JSON.parse(line) as { payload?: { last_agent_message?: unknown } };
    const said = JSON.parse(String(event.payload?.last_agent_message)) as { findings?: unknown };
    return Array.isArray(said.findings) ? (said.findings as ReviewFinding[]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the review found. Its own session holds the findings as data. Without that file, only the
 * printed list of findings counts: text with no list can't be told from an answer it couldn't
 * read, so it is no result, never a pass.
 */
export function reviewResult(output: TurnOutput, after: AfterTurnInput): ReviewResult {
  const content = reviewFile(after, threadOf(output));
  const found = content === undefined ? undefined : findingsIn(content);
  if (found !== undefined) {
    return {
      findings: found.map((one) => {
        const line = one.code_location?.line_range?.start;
        const title = (one.title ?? '').replace(/^\[P\d\]\s*/, '');
        return {
          file: one.code_location?.absolute_file_path ?? '',
          ...(line === undefined ? {} : { line }),
          what: [title, one.body ?? ''].filter((part) => part !== '').join(': '),
        };
      }),
    };
  }
  const said = parseReport(output).text ?? '';
  const printed = [...said.matchAll(/^- (.+) — (.+):(\d+)-\d+\r?\n((?: {2}.*(?:\r?\n|$))*)/gm)];
  if (printed.length === 0) return null;
  return {
    findings: printed.map(([, title, file, line, body]) => ({
      file: file!,
      line: Number(line),
      what: `${title!.replace(/^\[P\d\]\s*/, '')}: ${body!.replace(/^ {2}/gm, '').trim()}`,
    })),
  };
}

const PERIODS_BY_MINUTES: Record<number, ReportedWindow['period']> = {
  300: '5h',
  1440: 'daily',
  10080: 'weekly',
  43200: 'monthly',
};

interface RateLimits {
  primary?: { used_percent?: number; window_minutes?: number; resets_at?: number } | null;
  secondary?: { used_percent?: number; window_minutes?: number; resets_at?: number } | null;
}

/** The last window shares in a session file's `token_count` lines. */
function windowsFrom(content: string): ReportedWindow[] {
  let limits: RateLimits | undefined;
  for (const line of content.split('\n')) {
    if (!line.includes('"rate_limits"')) continue;
    try {
      const event = JSON.parse(line) as { payload?: { rate_limits?: RateLimits } };
      if (event.payload?.rate_limits) limits = event.payload.rate_limits;
    } catch {
      // A line cut short while Codex was writing it.
    }
  }
  const windows: ReportedWindow[] = [];
  for (const name of ['primary', 'secondary'] as const) {
    const window = limits?.[name];
    if (!window || typeof window.used_percent !== 'number') continue;
    const reported: ReportedWindow = { name, used: window.used_percent / 100 };
    if (typeof window.window_minutes === 'number') {
      reported.minutes = window.window_minutes;
      const period = PERIODS_BY_MINUTES[window.window_minutes];
      if (period) reported.period = period;
    }
    if (typeof window.resets_at === 'number') {
      reported.resetsAt = new Date(window.resets_at * 1000).toISOString();
    }
    windows.push(reported);
  }
  return windows;
}

/** The conversation's size: the last model call's tokens in a session file's `token_count` lines. */
function contextFrom(content: string): number | undefined {
  const line = content.split('\n').findLast((one) => one.includes('"last_token_usage"'));
  if (line === undefined) return undefined;
  try {
    const event = JSON.parse(line) as {
      payload?: { info?: { last_token_usage?: { total_tokens?: number } } };
    };
    return event.payload?.info?.last_token_usage?.total_tokens;
  } catch {
    return undefined;
  }
}

const TOTALS: Record<string, string> = {
  input: 'input_tokens',
  cache_read: 'cached_input_tokens',
  output: 'output_tokens',
  reasoning: 'reasoning_output_tokens',
};

/** Codex counts what it read from its cache in `input` too: there it's only what was new. */
function takeCachedOff(amounts: Record<string, number>): void {
  amounts.input = Math.max(0, (amounts.input ?? 0) - (amounts.cache_read ?? 0));
}

export function parseUsage(
  output: TurnOutput,
  after: AfterTurnInput,
  previous: Record<string, number> | null,
): Usage {
  const completed = events(output.stdout).findLast((e) => e.type === 'turn.completed');
  // A review's tokens are in its own session; the thread that started it reports none.
  const review = reviewFile(after, threadOf(output));
  const file = review === undefined ? after.files.at(-1) : { content: review };
  const windows = file ? windowsFrom(file.content) : [];
  const spent =
    review === undefined ? completed?.usage : lastTotal([{ path: '', content: review }]);
  if (!spent) return null;
  // `turn.completed.usage` is the session's running total (P02 T8): the turn is the difference.
  const totals: Record<string, number> = {};
  const amounts: Record<string, number> = {};
  for (const [name, key] of Object.entries(TOTALS)) {
    totals[name] = spent[key] ?? 0;
    amounts[name] = Math.max(0, totals[name]! - (previous?.[name] ?? 0));
  }
  takeCachedOff(amounts);
  const context = file ? contextFrom(file.content) : undefined;
  return {
    unit: 'tokens',
    source: 'reported',
    amounts,
    totals,
    ...(context === undefined ? {} : { context }),
    ...(windows.length > 0 ? { windows } : {}),
  };
}

const LIMIT_TEXT =
  /You've hit your usage limit|usage_limit_reached|rate_limit_reached|quota_exceeded|credits_depleted/i;

export function isLimitError(output: TurnOutput): Limit {
  const text = errorTexts(events(output.stdout)).find((message) => LIMIT_TEXT.test(message));
  if (!text) return { limited: false };
  const limit: Limit = { limited: true, message: clip(text) };
  const at = /try again at (.+?)\.?$/i.exec(text.trim())?.[1];
  const time = at === undefined ? NaN : Date.parse(at);
  if (Number.isFinite(time)) limit.resetAt = new Date(time).toISOString();
  return limit;
}

/** How many of the newest session files a limit check looks through (P32). */
const QUOTA_FILES = 5;

export function quotaCheck(): ToolSteps {
  // Every session file, yours outside antctl too, has the account's window shares in its
  // `token_count` lines; the newest files hold the latest (P32), with no model call.
  return { files: SESSIONS.map((dir) => ({ dir, depth: 4, newest: QUOTA_FILES })) };
}

/** The last window shares in the newest session file that has any (files come newest first). */
export function parseQuota(after: AfterTurnInput): ReportedWindow[] {
  for (const file of after.files) {
    const windows = windowsFrom(file.content);
    if (windows.length > 0) return windows;
  }
  return [];
}

export function cleanup(run: RunSpec): ToolSteps {
  if (!run.session) return {};
  return {
    // Codex removes its own record of the session; its session file goes too if one is left.
    commands: [{ id: 'delete', args: ['delete', '--force', run.session], timeoutSeconds: 30 }],
    files: SESSIONS.map((dir) => ({ dir, depth: 4 })),
  };
}

/** An interactive session's record (P11 point 0.6): its session file. */
export function sessionRecord(): ToolSteps {
  return { files: SESSIONS.map((dir) => ({ dir, depth: 4 })) };
}

/** The last running total in a session file's `token_count` lines. */
function lastTotal(files: AfterTurnInput['files']): Record<string, number> | undefined {
  let total: Record<string, number> | undefined;
  for (const file of files) {
    for (const line of file.content.split('\n')) {
      if (!line.includes('"total_token_usage"')) continue;
      try {
        const event = JSON.parse(line) as {
          payload?: { info?: { total_token_usage?: Record<string, number> } };
        };
        total = event.payload?.info?.total_token_usage ?? total;
      } catch {
        // A line cut short while Codex was writing it.
      }
    }
  }
  return total;
}

/** What the session added to its running total (P11 point 0.6), with the window shares. */
export function sessionUsage(run: RunSpec, input: SessionRecordInput): Usage {
  const after = lastTotal(input.after.files);
  if (!after) return null;
  const before = lastTotal(input.before.files);
  const totals: Record<string, number> = {};
  const amounts: Record<string, number> = {};
  for (const [name, key] of Object.entries(TOTALS)) {
    totals[name] = after[key] ?? 0;
    amounts[name] = Math.max(0, totals[name]! - (before?.[key] ?? 0));
  }
  takeCachedOff(amounts);
  const file = input.after.files.at(-1);
  const windows = file ? windowsFrom(file.content) : [];
  return {
    unit: 'tokens',
    source: 'reported',
    amounts,
    totals,
    ...(windows.length > 0 ? { windows } : {}),
  };
}

/** A headless turn's last answer, for `antctl ask` (P11 point 0.6). */
export function finalText(output: TurnOutput): ReportText {
  return parseReport(output);
}

export function userFiles(): string[] {
  return ['config.toml', 'AGENTS.md', 'hooks.json'].flatMap((file) => [
    `\${USERPROFILE}/.codex/${file}`,
    `\${HOME}/.codex/${file}`,
  ]);
}

// Its history (ADR-0017 `historySource`, FR-08.26): one file per session,
// `sessions/<yyyy>/<mm>/<dd>/rollout-*.jsonl` in your Codex folder (and `archived_sessions/`),
// matched to the folder by the `cwd` in its first line. Codex keeps no instruction or memory files
// per folder; a folder's AGENTS.md is the harness's to find.
const CODEX_HOMES = ['${CODEX_HOME}', '${USERPROFILE}/.codex', '${HOME}/.codex'];

export function historySource(): HistorySource {
  return {
    roots: CODEX_HOMES.map((home) => `${home}/sessions`),
    sessions: [
      {
        kind: 'files',
        dirs: CODEX_HOMES.map((home) => `${home}/sessions`),
        depth: 4,
        name: '^rollout-.*\\.jsonl$',
        match: 'field',
      },
      {
        kind: 'files',
        dirs: CODEX_HOMES.map((home) => `${home}/archived_sessions`),
        name: '^rollout-.*\\.jsonl$',
        match: 'field',
      },
    ],
    files: [],
  };
}

interface RolloutLine {
  timestamp?: string;
  type?: string;
  payload?: {
    type?: string;
    id?: string;
    cwd?: string;
    timestamp?: string;
    model?: string;
    model_provider?: string;
    role?: string;
    message?: string;
    name?: string;
    arguments?: string;
    input?: string;
    content?: { type?: string; text?: string }[];
  };
}

/** A function call as one line: a shell command as its command, another call with its input. */
function callLine(name: string, args: string | undefined): string {
  let input: unknown = args;
  try {
    input = JSON.parse(args ?? '');
  } catch {
    // Plain text input.
  }
  const command = (input as { command?: unknown } | null)?.command;
  if (Array.isArray(command)) return clip(`${name}: ${command.map(String).join(' ')}`);
  if (typeof command === 'string') return clip(`${name}: ${command}`);
  return clip(`${name}: ${typeof input === 'string' ? input : JSON.stringify(input)}`);
}

/** Context Codex adds as a user message (the environment, AGENTS.md), not something you said. */
const ADDED =
  /^\s*(?:<environment_context>|<user_instructions>|<permissions|# AGENTS\.md instructions)/;

const isTime = (text: unknown): text is string =>
  typeof text === 'string' && !Number.isNaN(Date.parse(text));

export function parseSession(text: string): ParsedSession {
  const session: ParsedSession = { messages: [] };
  let provider: string | undefined;
  let first: number | undefined;
  let last: number | undefined;
  // Codex writes your messages and its answers twice, as events and as items, depending on its
  // version: each kind from one of them, events first for yours, items first for its.
  const found: { from: 'event' | 'item'; message: ParsedSession['messages'][number] }[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let entry: RolloutLine;
    try {
      entry = JSON.parse(line) as RolloutLine;
    } catch {
      continue;
    }
    const at = isTime(entry.timestamp) ? Date.parse(entry.timestamp) : undefined;
    if (at !== undefined) {
      first = Math.min(first ?? at, at);
      last = Math.max(last ?? at, at);
    }
    const when = at !== undefined ? { at: new Date(at).toISOString() } : {};
    const payload = entry.payload ?? {};
    if (entry.type === 'session_meta') {
      if (payload.id && !session.id) session.id = payload.id;
      if (payload.cwd && !session.folder) session.folder = payload.cwd;
      if (isTime(payload.timestamp))
        first = Math.min(first ?? Infinity, Date.parse(payload.timestamp));
      if (payload.model_provider) provider = payload.model_provider;
    } else if (entry.type === 'turn_context') {
      if (payload.model && !session.model) session.model = payload.model;
    } else if (entry.type === 'event_msg') {
      if (payload.type === 'user_message' && payload.message?.trim()) {
        found.push({
          from: 'event',
          message: { role: 'user', text: payload.message.trim(), ...when },
        });
      } else if (payload.type === 'agent_message' && payload.message?.trim()) {
        found.push({
          from: 'event',
          message: { role: 'agent', text: payload.message.trim(), ...when },
        });
      }
    } else if (entry.type === 'response_item') {
      if (payload.type === 'message' && (payload.role === 'user' || payload.role === 'assistant')) {
        const said = (payload.content ?? [])
          .filter((part) => typeof part.text === 'string')
          .map((part) => part.text)
          .join('\n')
          .trim();
        if (!said || (payload.role === 'user' && ADDED.test(said))) continue;
        const role = payload.role === 'user' ? 'user' : 'agent';
        found.push({ from: 'item', message: { role, text: said, ...when } });
      } else if (payload.type === 'function_call' && payload.name) {
        found.push({
          from: 'item',
          message: { role: 'tool', text: callLine(payload.name, payload.arguments), ...when },
        });
      } else if (payload.type === 'custom_tool_call' && payload.name) {
        found.push({
          from: 'item',
          message: { role: 'tool', text: clip(`${payload.name}: ${payload.input ?? ''}`), ...when },
        });
      }
    }
  }
  const has = (from: 'event' | 'item', role: 'user' | 'agent'): boolean =>
    found.some((one) => one.from === from && one.message.role === role);
  const userFrom = has('event', 'user') ? 'event' : 'item';
  const agentFrom = has('item', 'agent') ? 'item' : 'event';
  session.messages = found
    .filter(
      ({ from, message }) =>
        message.role === 'tool' ||
        (message.role === 'user' ? from === userFrom : from === agentFrom),
    )
    .map(({ message }) => message);
  if (first !== undefined) session.start = new Date(first).toISOString();
  if (last !== undefined) session.end = new Date(last).toISOString();
  if (
    provider === VENDOR ||
    (!provider && session.model && /gpt|codex|\bo\d/i.test(session.model))
  ) {
    session.vendor = VENDOR;
  }
  return session;
}

/**
 * The main session's folder marked trusted (FR-17.34, ADR-0021): Codex asks in a folder that isn't one of
 * its trusted projects, kept in its config (`config.toml` under `CODEX_HOME`, else `~/.codex`) as
 * `[projects."<folder>"] trust_level = "trusted"`.
 */
export function trustFolder(input: TrustInput): TrustEdit[] {
  const sep = input.platform === 'win32' ? '\\' : '/';
  const dir = input.env.CODEX_HOME || `${input.homedir.replace(/[\\/]+$/, '')}${sep}.codex`;
  const file = `${dir.replace(/[\\/]+$/, '')}${sep}config.toml`;
  return [
    { file, format: 'toml', path: ['projects', input.folder, 'trust_level'], value: 'trusted' },
  ];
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
  trim,
  abilityConfig,
  permissionFlags,
  askFlags,
  parseTurn,
  reviewer,
  reviewResult,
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
