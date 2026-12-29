// The files `create tool` writes (src/cli/create-tool.ts): a small adapter for a tool whose command
// takes a prompt and prints an answer. Its owner fills in the constants at the top of index.js; for a
// known tool they are filled in from its docs (known/). The code is plain JavaScript with no
// imports, so the folder works as it is.
import { formatTomlValue } from '../files/toml-edit.js';
import { ADAPTER_KEYS, MANIFEST_SCHEMA, type AdapterKey } from '../mods/manifest.js';
import { COMMAND } from '../name.js';
import { ADAPTER_FUNCTIONS, type AdapterFunction } from './contract.js';
import type { KnownAdapter, KnownModel, KnownTool } from './known/types.js';

export interface ToolScaffold {
  /** The adapter's name, a lane's `tool`. */
  name: string;
  /** The tool's program, a plain command name. */
  program: string;
  /** The tool's name, for people. */
  label: string;
  /** Model ids; the first is the cheap one. None: one `default`, with no model named to the tool. */
  models: readonly string[];
  /** The tool's "don't ask" flags; with `known`, undefined keeps its own. */
  dontAsk?: readonly string[] | undefined;
  /** Who runs its models. */
  company?: string | undefined;
  /**
   * The ready adapter that fills in what isn't given here: no models keeps its list (an id it knows
   * keeps its tier and vendor), and a company given here replaces its company and vendors.
   */
  known?: KnownTool | undefined;
}

export interface ScaffoldFile {
  path: 'adapter.toml' | 'index.js';
  content: string;
}

/** The optional functions worth adding next, listed at the end of index.js. */
const NEXT_FUNCTIONS: readonly AdapterFunction[] = [
  'interactiveCommand',
  'parseUsage',
  'isLimitError',
  'sessionCheck',
  'cleanup',
  'supports',
  'ownSetup',
  'reviewer',
  'historySource',
  'parseSession',
];

/** A value as a JavaScript literal. */
const js = (value: unknown): string => JSON.stringify(value);

/** Text put in a comment: one line. */
const oneLine = (text: string): string => text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ');

/** A known tool's text or code, with the program in use. */
const filled = (tool: ToolScaffold, text: string): string =>
  text.replaceAll('{{program}}', () => tool.program);

const companyOf = (tool: ToolScaffold): string | undefined =>
  tool.company ?? tool.known?.adapter.company;

function modelsOf(tool: ToolScaffold): KnownModel[] {
  const known = tool.known?.adapter.models ?? [];
  const picked: KnownModel[] =
    tool.models.length === 0 && tool.known
      ? [...known]
      : (tool.models.length === 0 ? ['default'] : tool.models).map(
          (id, i) => known.find((one) => one.id === id) ?? { id, tier: i === 0 ? 'cheap' : 'mid' },
        );
  // A company of your own is every model's vendor.
  return tool.company === undefined ? picked : picked.map(({ id, tier }) => ({ id, tier }));
}

function loginOf(tool: ToolScaffold): string {
  if (tool.known) return filled(tool, tool.known.adapter.login);
  return `log in to ${tool.label} with its own login command (see \`${tool.program} --help\`)`;
}

function manifest(tool: ToolScaffold): string {
  const toml = formatTomlValue;
  const variable = tool.name.toUpperCase().replace(/-/g, '_').replace(/^\d/, '_$&');
  const session: [AdapterKey, string | string[]][] = [
    ['session.name', tool.name],
    ['session.env', [variable]],
    ['session.id', `${variable}_SESSION_ID`],
    ['session.pid', `${variable}_PID`],
    ['session.program', [tool.program]],
  ];
  return [
    `# The adapter of ${oneLine(tool.label)}: what ${COMMAND} knows about the tool. Its code is index.js.`,
    `schema = ${MANIFEST_SCHEMA}`,
    `name = ${toml(tool.name)}`,
    'kind = "adapter"',
    'version = "1.0.0"',
    `description = ${toml(`${tool.label}: runs it and reads its answer`)}`,
    `# The ${COMMAND} versions it works with.`,
    `${COMMAND} = ">=0.0.0"`,
    'entry = "index.js"',
    '',
    '[adapter]',
    `tool = ${toml(tool.label)}`,
    '# The name in a few letters, for lists.',
    `short = ${toml(tool.label)}`,
    '# The company that runs its models, so who gets the text you send; in lowercase.',
    ...(companyOf(tool) === undefined
      ? [
          ...(tool.known?.adapter.companyOpen === undefined
            ? []
            : [`# ${oneLine(filled(tool, tool.known.adapter.companyOpen))}`]),
          '# runs_models = "company"',
        ]
      : [`runs_models = ${toml(companyOf(tool)!)}`]),
    '# How to log in, said when a run finds the tool logged out.',
    `login = ${toml(loginOf(tool))}`,
    ...(tool.known?.adapter.printsAtEnd === false
      ? []
      : [
          '# The tool prints nothing until it is done. Remove this line when it prints as it works: then a',
          '# turn that hangs from the start is stopped after 60 seconds, not only at its time limit.',
          'prints_at_end = true',
        ]),
    '',
    `# Optional: lets ${COMMAND} tell that a shell runs inside this tool. Remove the "# " before each`,
    '# line and put in the variables the tool really sets.',
    '# [adapter.session]',
    ...session.map(
      ([key, value]) =>
        `# ${key.slice('session.'.length)} = ${toml(value)}  # ${ADAPTER_KEYS[key].meaning}`,
    ),
    '',
  ].join('\n');
}

function constants(tool: ToolScaffold): string {
  const vendor = (companyOf(tool) ?? tool.name).toLowerCase();
  const known = tool.known;
  const adapter = known?.adapter;
  return [
    `// The adapter of ${oneLine(tool.label)}. It tells {{command}} how to run the tool and how to read what it`,
    '// prints. It only describes: {{command}} itself starts the program, without a shell, and hands',
    '// back what it printed. So this code reads no files and uses no network.',
    '//',
    ...(known
      ? [
          `// Filled in from ${known.docs}, version ${known.version}, read ${known.read}, ${known.tried === undefined ? 'not tried by us' : `tried on ${known.tried}`}.`,
          "// The file is yours to change; {{command}} doesn't update it. Then run: {{command}} check --tool " +
            tool.name,
          ...(known.adapter.notes.length === 0 ? [] : ['//']),
          ...known.adapter.notes.map((note) => `// ${oneLine(filled(tool, note))}`),
        ]
      : ['// Fill in the constants below. Then run: {{command}} check --tool ' + tool.name]),
    '',
    known ? '// ---- What the tool takes ----' : '// ---- Fill these in ----',
    '',
    "// The program's command name, as you type it in a terminal.",
    `const PROGRAM = ${js(tool.program)};`,
    '',
    '// The arguments that make it print its version.',
    "const VERSION_ARGS = ['--version'];",
    '',
    '// Its models. tier is cheap, mid or strong; the first of the cheapest tier is tried in tests.',
    '// The id "default" means: name no model, the tool uses its own choice. Add others by the name the',
    "// tool gives them, e.g. { id: 'name', tier: 'cheap' }.",
    'const MODELS = [',
    ...modelsOf(tool).map(
      ({ id, tier, vendor }) =>
        `  { id: ${js(id)}, tier: ${js(tier)}${vendor === undefined ? '' : `, vendor: ${js(vendor)}`} },`,
    ),
    '];',
    '',
    "// Optional: the arguments that list the models, one id on a line, e.g. ['models']. null: none.",
    'const LIST_MODELS_ARGS = null;',
    '',
    '// Who makes or runs the models.',
    `const VENDOR = ${js(vendor)};`,
    '',
    '// The flags that let the tool work without asking you. [] if it never asks. Look in the output of',
    "// its --help for words like yolo, auto-approve or skip permissions. Don't leave them out of",
    "// turnArgs: an owner's own flags (set with '{{command}} lane flags') arrive there too.",
    `const DONT_ASK = ${js(tool.dontAsk ?? adapter?.dontAsk ?? [])};`,
    '',
    ...(adapter ? knownCode(tool, adapter) : blankCode()),
    '',
    '// The arguments of a command that fails, or prints LOGGED_OUT, when the tool is logged out, and',
    "// costs nothing, e.g. ['auth', 'status']. null: there is none; only a turn shows it then.",
    `const LOGIN_ARGS = ${adapter?.loginArgs ? js(adapter.loginArgs) : 'null'};`,
    '',
    "// What it prints when it is logged out: add the tool's own words. And what to tell the person.",
    'const LOGGED_OUT =',
    '  /not (logged|signed) in|please (log|sign) ?in|log ?in required|unauthorized|not authenticated|(invalid|missing|no) (api key|auth|credentials)|authentication (failed|required)/i;',
    `const LOGIN = ${js(loginOf(tool))};`,
    '',
    '// What to tell the person when the program is not found.',
    `const INSTALL = ${js(adapter ? filled(tool, adapter.install) : `install ${tool.label}, so that \`${tool.program}\` runs in your terminal`)};`,
    '',
    `// The adapter's name: the pool its models are counted in.`,
    `const NAME = ${js(tool.name)};`,
  ].join('\n');
}

/** How a blank adapter's turns are made: for its owner to change. */
function blankCode(): string[] {
  return [
    '// The arguments of one turn, and what is written to the input of the program.',
    '// The prompt goes in on stdin (the input), since Windows cuts a command line at about 32,000',
    "// letters. A tool that only takes it as an argument: add it to args, e.g. args.push('-p', prompt),",
    "// and return stdin: ''.",
    "// session is the conversation's id (see below); resume is true when it goes on in one.",
    'function turnArgs({ model, prompt, session, resume, dontAsk }) {',
    '  const args = [...dontAsk];',
    "  if (model !== 'default') args.push('--model', model);",
    "  // e.g. if (session) args.push(resume ? '--resume' : '--session-id', session);",
    '  return { args, stdin: prompt };',
    '}',
    '',
    '// The answer in what it printed. For JSON output, e.g.: return JSON.parse(stdout).result;',
    "// or, for a list of events: return JSON.parse(stdout).findLast((one) => one.type === 'result')?.result ?? '';",
    'function answerIn(stdout) {',
    '  return stdout.trim();',
    '}',
    '',
    '// How a later message goes on in the same conversation. {{command}} needs it, e.g. to ask an agent',
    '// again for its report. Pick one, and pass session on in turnArgs:',
    "//   'chosen'   the tool takes an id that we make up (look for --session-id or the like)",
    "//   'printed'  the tool makes its own id and prints it: sessionIn below finds it",
    '//   null       neither: each run gets one turn, and a second one is refused',
    'const SESSION = null;',
    'const sessionIn = (stdout) => /session[ _-]?id"?[:=]\\s*"?([\\w-]+)/i.exec(stdout)?.[1];',
  ];
}

const SESSION_MEANS = {
  chosen: 'the tool takes an id that we make up',
  printed: 'the tool makes its own id and prints it: sessionIn finds it',
  none: 'neither: each run gets one turn, and a second one is refused',
};

/** A known tool's functions, with the blank adapter's where it has none of its own. */
function knownCode(tool: ToolScaffold, adapter: KnownAdapter): string[] {
  const { helpers, turnArgs, answerIn, sessionIn, errorIn } = adapter.code;
  const blank = blankCode();
  const from = (start: string, end: string): string[] =>
    blank.slice(
      blank.findIndex((line) => line.startsWith(start)),
      blank.findIndex((line) => line.startsWith(end)),
    );
  const own = (code: string): string => filled(tool, code.trim());
  return [
    ...(helpers === undefined ? [] : [own(helpers), '']),
    own(turnArgs),
    '',
    ...(answerIn === undefined
      ? from('// The answer in', '// How a later message')
      : [own(answerIn), '']),
    `// How a later message goes on in the same conversation: ${SESSION_MEANS[adapter.session ?? 'none']}.`,
    `const SESSION = ${adapter.session === null ? 'null' : `'${adapter.session}'`};`,
    sessionIn === undefined ? blank.at(-1)! : own(sessionIn),
    ...(errorIn === undefined ? [] : ['', own(errorIn)]),
  ];
}

/** `text` with `from`, which it must hold, replaced. */
function swap(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`the adapter's code has no "${from}"`);
  return text.replace(from, () => to);
}

/** The functions of a known tool's adapter: CODE, with what its turns and failures need more. */
function knownFunctions(adapter: KnownAdapter, flagsGiven: boolean): string {
  let code = swap(
    CODE,
    'return turnArgs({ model: run.model, prompt, session, resume, dontAsk });',
    `${flagsGiven ? '// DONT_ASK was chosen when this file was written: it counts as flags of your own.\n  const ownFlags = true;' : 'const ownFlags = run.dontAskFlags !== undefined;'}
  const { model, dir } = run;
  return turnArgs({ model, prompt, session, resume, dontAsk, dir, ownFlags });`,
  );
  code = swap(code, 'vendor: VENDOR,', 'vendor: one.vendor ?? VENDOR,');
  code = swap(
    code,
    "const session = SESSION === 'printed' ? sessionIn(output.stdout) : undefined;",
    `let session;
  try {
    if (SESSION === 'printed') session = sessionIn(output.stdout);
  } catch {
    // Not what it prints after all: no session.
  }`,
  );
  // Not in the events it printed: they hold the agent's own words too.
  code = swap(
    code,
    '// The session id, when the tool prints',
    `// What it printed that is no JSON: its events left out.
function plainText(stdout) {
  const isJson = (text) => {
    try {
      return typeof JSON.parse(text) === 'object';
    } catch {
      return false;
    }
  };
  if (isJson(stdout)) return '';
  return stdout.split('\\n').filter((line) => !isJson(line)).join('\\n');
}

// The session id, when the tool prints`,
  );
  const said = (own: string): string =>
    `LOGGED_OUT.test([output.stderr, ${own}plainText(output.stdout)].join('\\n'))`;
  const everything = "LOGGED_OUT.test(output.stderr + '\\n' + output.stdout)";
  if (adapter.code.errorIn === undefined) return swap(code, everything, said(''));
  code = swap(
    code,
    'if (!output.timedOut && output.error === undefined && output.code === 0) return result;',
    `let own;
  try {
    own = errorIn(output);
  } catch {
    // Not what it prints after all: no error of its own.
  }
  if (!own && !output.timedOut && output.error === undefined && output.code === 0) return result;`,
  );
  code = swap(code, 'const line = lastLine', 'const line = own || (lastLine');
  code = swap(code, 'lastLine(output.stdout);', 'lastLine(output.stdout));');
  return swap(code, everything, said("own ?? '', "));
}

const CODE = String.raw`
// ---- The functions {{command}} calls. They work as they are for a simple tool. ----

// What to run to learn whether the tool is there.
export function detect() {
  const commands = [{ id: 'version', args: VERSION_ARGS, timeoutSeconds: 20 }];
  if (LIST_MODELS_ARGS) commands.push({ id: 'models', args: LIST_MODELS_ARGS, timeoutSeconds: 60 });
  if (LOGIN_ARGS) commands.push({ id: 'login', args: LOGIN_ARGS, timeoutSeconds: 30 });
  return { program: { command: PROGRAM }, commands };
}

// The last line that isn't empty; of a long line of JSON, only its error message.
function lastLine(text) {
  const line = text.split('\n').map((one) => one.trim()).filter(Boolean).pop();
  if (!line || line.length <= 300) return line;
  const found = /"message"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(line);
  let message = line;
  try {
    if (found) message = JSON.parse(found[1]) || line;
  } catch {
    // Not valid JSON after all: the line as it is.
  }
  return message.length > 300 ? message.slice(0, 300) + '...' : message;
}

// What detect's commands printed, as the tool's state and models.
export function parseDetect(input) {
  const none = { models: [], pools: [] };
  if (!input.found) return { status: 'not-installed', ...none, fix: INSTALL };
  const { version, models, login } = input.outputs;
  if (!version || version.code !== 0) {
    const fix = "'" + [PROGRAM, ...VERSION_ARGS].join(' ') + "' failed: " + INSTALL;
    return { status: 'not-installed', ...none, fix };
  }
  const saysLoggedOut = (one) => LOGGED_OUT.test(one.stdout + '\n' + one.stderr);
  if (login && (login.code !== 0 || saysLoggedOut(login))) {
    return { status: 'not-logged-in', ...none, fix: LOGIN };
  }
  if (models && models.code !== 0 && saysLoggedOut(models)) {
    return { status: 'not-logged-in', ...none, fix: LOGIN };
  }
  const list = [...MODELS];
  if (models && models.code === 0) {
    for (const line of models.stdout.split('\n')) {
      const id = line.trim();
      if (/^[A-Za-z0-9][^\s]*$/.test(id) && !list.some((one) => one.id === id)) {
        list.push({ id, tier: 'mid' });
      }
    }
  }
  const result = {
    status: 'ready',
    models: list.map((one) => ({
      model: one.id,
      vendor: VENDOR,
      tier: one.tier,
      strengths: [],
      pool: NAME,
    })),
    pools: [{ name: NAME, windows: [] }],
  };
  if (!login) result.loginUnchecked = true;
  const number = /\d+\.\d+(\.\d+)?/.exec(version.stdout);
  if (number) result.version = number[0];
  return result;
}

// One turn's command. The owner's own flags win over DONT_ASK.
function turn(run, prompt, session, resume) {
  const dontAsk = run.dontAskFlags ?? DONT_ASK;
  return turnArgs({ model: run.model, prompt, session, resume, dontAsk });
}

// The first turn. The start-up context (who the agent is, its rules) goes before the task. If the
// tool has a flag for instructions, pass run.context (a file with the same text) there instead.
const firstPrompt = (run) => [run.contextText, run.prompt].filter(Boolean).join('\n\n');

export function startCommand(run) {
  if (SESSION !== 'chosen') return turn(run, firstPrompt(run), undefined, false);
  return { ...turn(run, firstPrompt(run), run.uuid, false), session: run.uuid };
}

// A later turn in the same conversation, with a new message.
export function resumeCommand(run, session, message) {
  return turn(run, message, session, true);
}

// The answer, where {{command}} looks for the agent's report.
export function parseReport(output) {
  try {
    return { text: answerIn(output.stdout) || null };
  } catch {
    return { text: null };
  }
}

export function permissionFlags() {
  return [...DONT_ASK];
}

// The session id, when the tool prints its own, and why a turn failed.
export function parseTurn(output) {
  const result = { actions: [], refusals: [] };
  const session = SESSION === 'printed' ? sessionIn(output.stdout) : undefined;
  if (session) result.session = session;
  if (!output.timedOut && output.error === undefined && output.code === 0) return result;
  const what = output.timedOut
    ? 'timed out'
    : output.error !== undefined
      ? "couldn't start: " + output.error
      : 'failed';
  const line = lastLine(output.stderr) ?? lastLine(output.stdout);
  const exit = 'exit code ' + (output.code ?? output.signal ?? 'none');
  const loggedOut = LOGGED_OUT.test(output.stderr + '\n' + output.stdout);
  result.failure = {
    kind: loggedOut ? 'login' : 'other',
    message: 'the turn ' + what + ' (' + exit + ')' + (line ? ': ' + line : '') +
      (loggedOut ? '; ' + LOGIN : ''),
  };
  return result;
}
`;

/** The commented list of what else the adapter can do. */
function nextSteps(): string {
  return [
    '// ---- More it can do ----',
    '// Each is one more exported function. What is missing without it:',
    ...NEXT_FUNCTIONS.flatMap((name) => {
      const one = ADAPTER_FUNCTIONS[name];
      return 'without' in one ? [`// ${name}: ${one.without}`] : [];
    }),
    '',
  ].join('\n');
}

/** The files of a new adapter for `tool`, in its own folder. */
export function toolScaffold(tool: ToolScaffold): ScaffoldFile[] {
  const functions = tool.known
    ? knownFunctions(tool.known.adapter, tool.dontAsk !== undefined)
    : CODE;
  const code = `${constants(tool)}\n${functions}\n${nextSteps()}`;
  return [
    { path: 'adapter.toml', content: manifest(tool) },
    // A function, so a `$` in a name isn't taken for a pattern.
    { path: 'index.js', content: code.replaceAll('{{command}}', () => COMMAND) },
  ];
}
