// What a tool server of yours needs so that it works in a job as it does in your own session: the
// variables its settings name, and a login that is there already. Nobody watches a job, so a server
// that would open a browser to log in isn't started for it. Only what can be told from outside is
// told: a server that opens a browser in a way of its own still does.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ENV_PREFIX } from '../name.js';
import { envValue } from '../proc/env.js';
import type { Found } from './find.js';

type Config = Record<string, unknown>;

const isTable = (value: unknown): value is Config =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
}

/** Every text in a server's settings. */
function texts(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(texts);
  return isTable(value) ? Object.values(value).flatMap(texts) : [];
}

/** `${NAME}`, `${NAME:-other}`, `${env:NAME}`, `{env:NAME}`, `$NAME` and `%NAME%`. */
const NAMED =
  /\$\{(?:env:)?([A-Za-z_]\w*)(?::-[^}]*)?\}|\{env:([A-Za-z_]\w*)\}|\$([A-Z_][A-Z0-9_]*)|%([A-Za-z_]\w*)%/g;

/** Settings that hold a variable's name itself: a text, a list, or a table of them. */
const HOLD_NAMES = ['bearer_token_env_var', 'env_vars', 'env_http_headers'];

const REMOTE = /(?:^|[\\/])mcp-remote(?:@[^\\/]*)?$/;
/** Where `mcp-remote`, which logs in for a server on the web, keeps its logins. */
const REMOTE_DIR = 'MCP_REMOTE_CONFIG_DIR';

/** The command of a server with its arguments; a tool may write it as one list. */
const commandOf = (config: Config): string[] => [...texts(config.command), ...texts(config.args)];

/** The names of the variables a server's settings use. */
function namesIn(config: Config): string[] {
  const written = texts(config).flatMap((text) =>
    [...text.matchAll(NAMED)].map((match) => (match[1] ?? match[2] ?? match[3] ?? match[4])!),
  );
  const held = HOLD_NAMES.flatMap((key) => texts(config[key])).filter((one) => /^\w+$/.test(one));
  const remote = commandOf(config).some((one) => REMOTE.test(one)) ? [REMOTE_DIR] : [];
  return [...written, ...held, ...remote];
}

/** The servers a plug-in brings, from its own file. */
function pluginServers(plugin: Found): Config[] {
  if (plugin.dir === undefined) return [];
  const data = readJson(path.join(plugin.dir, '.mcp.json'));
  const table = isTable(data) && isTable(data.mcpServers) ? data.mcpServers : data;
  return isTable(table) ? Object.values(table).filter(isTable) : [];
}

/** Logins to a model's company: an agent's own login and plan stay as they are. */
const MODEL_LOGIN =
  /^(ANTHROPIC_|CLAUDE_|CODEX_|OPENAI_|OPENCODE_|GOOGLE_GENAI_|(GEMINI|GOOGLE)_API_KEY$)/i;

/**
 * The variables the servers among `loads` name, with your values. Never one antctl sets, one of a
 * credential (only a grant gives those), or a login to a model's company.
 */
export function serverVariables(
  loads: readonly Found[],
  yours: NodeJS.ProcessEnv,
  given: Readonly<Record<string, string>>,
  credentials: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  const never = new Set(credentials.map((one) => one.toUpperCase()));
  const names = loads.flatMap((one) =>
    one.kind === 'server'
      ? namesIn(one.config ?? {})
      : one.kind === 'plugin'
        ? pluginServers(one).flatMap(namesIn)
        : [],
  );
  for (const name of names) {
    const upper = name.toUpperCase();
    if (upper === 'PATH' || upper.startsWith(ENV_PREFIX.toUpperCase())) continue;
    if (never.has(upper) || MODEL_LOGIN.test(name)) continue;
    if (envValue(given, name) !== undefined) continue;
    const value = envValue(yours, name);
    if (value !== undefined && value !== '') out[name] = value;
  }
  return out;
}

/** Ways to log in without a browser, or that change which login is used: nothing is told then. */
const OTHER_LOGIN =
  /^--(header|header-file|header-command|no-oauth|device-code|client-credentials|authorize-param|client-metadata-url|token-endpoint|authorization-server|static-oauth.*)$/;

/** The saved logins of `mcp-remote` for `hashes`; older versions have a folder each. */
function savedLogins(dir: string, hashes: readonly string[]): Config[] {
  let folders: string[];
  try {
    folders = readdirSync(dir);
  } catch {
    return [];
  }
  return folders.flatMap((folder) =>
    hashes.flatMap((hash) => {
      const saved = readJson(path.join(dir, folder, `${hash}_tokens.json`));
      return isTable(saved) ? [saved] : [];
    }),
  );
}

/** What a server on the web said lately when asked with no login. */
const asked = new Map<string, { at: number; login: boolean }>();
const ASKED_MS = 10 * 60_000;
const ASK_TIMEOUT_MS = 3_000;

/** True when the server at `url` refuses who has no login; false also when it doesn't answer. */
async function refusesStrangers(url: string): Promise<boolean> {
  const before = asked.get(url);
  if (before && Date.now() - before.at < ASKED_MS) return before.login;
  try {
    const answer = await fetch(url, {
      headers: { accept: 'text/event-stream, application/json' },
      signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
    });
    void answer.body?.cancel().catch(() => undefined);
    const login = answer.status === 401;
    asked.set(url, { at: Date.now(), login });
    return login;
  } catch {
    return false;
  }
}

/** True when starting this server would open a browser to log in. */
async function opensBrowser(
  config: Config,
  env: NodeJS.ProcessEnv,
  homedir: string,
): Promise<boolean> {
  const words = commandOf(config);
  const at = words.findIndex((one) => REMOTE.test(one));
  if (at < 0) return false;
  const rest = words
    .slice(at + 1)
    .map((one) =>
      one.replace(/\$\{([A-Za-z_]\w*)\}/g, (_, name: string) => envValue(env, name) ?? ''),
    );
  const url = rest.find((one) => /^https?:\/\//i.test(one));
  if (url === undefined || rest.some((one) => OTHER_LOGIN.test(one))) return false;
  const resource = rest[rest.indexOf('--resource') + 1];
  const keys = [
    url,
    ...(rest.includes('--resource') && resource ? [`${url}|${resource.trim()}`] : []),
  ];
  const table = isTable(config.env)
    ? config.env
    : isTable(config.environment)
      ? config.environment
      : {};
  const moved = table[REMOTE_DIR];
  const dir =
    (typeof moved === 'string' && !moved.includes('$') ? moved : undefined) ??
    (envValue(env, REMOTE_DIR) || path.join(homedir, '.mcp-auth'));
  const saved = savedLogins(
    dir,
    keys.map((key) => createHash('md5').update(key).digest('hex')),
  );
  const works = saved.some(
    (one) =>
      typeof one.refresh_token === 'string' ||
      (typeof one.access_token === 'string' &&
        !(typeof one.expires_at === 'number' && one.expires_at < Date.now())),
  );
  return !works && (await refusesStrangers(url));
}

/** The names of the servers among `loads` that would open a browser to log in. */
export async function askingServers(
  loads: readonly Found[],
  env: NodeJS.ProcessEnv,
  homedir: string,
): Promise<string[]> {
  const servers = loads.filter((one) => one.kind === 'server' && one.config !== undefined);
  const asks = await Promise.all(servers.map((one) => opensBrowser(one.config!, env, homedir)));
  return servers.filter((_, i) => asks[i]).map((one) => one.name);
}
