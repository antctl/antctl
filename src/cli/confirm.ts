// The typed confirmation (ADR-0009 §8, FR-03.07, P05 point 0.4): removing or loosening a limit you
// set needs you to type a code it prints, in your own terminal. It shows the change, prints four
// letters with no look-alikes, and gives one try within 60 seconds. "Your terminal" is stdin and
// stdout both a terminal, and a chain of parents holding no running run's agent process and no
// agent tool's program. A refusal exits 3, is recorded, and names the exact command to type in your
// own terminal; nothing is left pending. The confirmed caller is `owner:<name>`, origin `you`.
// A limit change needs no code when an agent tool's session that acts for you makes it (P44 point 1,
// `confirmChange`): `limit`, `fleet apply` and `person set` / `process set` all go through it.
import { randomInt } from 'node:crypto';
import path from 'node:path';
import { RefusedError } from '../errors.js';
import { CALL_EVENTS, type Ledger } from '../ledger/ledger.js';
import { START_TIME_TOLERANCE_MS } from '../proc/start-time.js';
import { COMMAND, PRODUCT_NAME } from '../name.js';
import { ownProcessChain, programName, runsOthers, type ProcessInfo } from '../proc/tree.js';
import { actingSession } from '../sessions/acting.js';
import { foundSession, sessionPids } from '../sessions/outside.js';
import { actorOf, coreCaller, ownerCaller, type Caller } from './caller.js';
import type { Io } from './context.js';

/** The code's letters: none that looks like another letter or a digit (B, I, L, O, Q, S, Z). */
export const CODE_LETTERS = 'ACDEFGHJKMNPRTUVWXY';
export const CODE_LENGTH = 4;
/** How long you have to type it. */
export const CONFIRM_TIMEOUT_MS = 60_000;

/** A new code: four random letters. */
export function confirmationCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_LETTERS[randomInt(CODE_LETTERS.length)];
  return code;
}

/** What a program spec names: its command and its native programs' file names (ADR-0017). */
export function agentToolPrograms(
  programs: readonly { command: string; native?: readonly string[] | undefined }[],
): string[] {
  const names = new Set<string>();
  for (const program of programs) {
    names.add(programName(program.command));
    for (const native of program.native ?? []) names.add(programName(path.basename(native)));
  }
  return [...names];
}

/** The limits that keep the typed code, also for a session that acts for you (P44 point 7). */
export const TYPED_ONLY_KEYS: readonly string[] = ['allowed_vendors', 'can_create_mods'];

/** The limit a change is about, for the scope check and the refusal (P44 points 2, 6). */
export interface ConfirmAbout {
  key: string;
  /** `person:<name>`, `process:<name>` or `project:<name>`. */
  target: string;
  /** Who set the limit now, when there is one. */
  setter?: string;
}

export interface ConfirmRequest {
  /** What changes, in a line or a few. */
  change: string;
  /** The exact command to type in your own terminal when it's refused. */
  command: string;
  /** The limit it changes; its refusal names it and who set it. */
  about?: ConfirmAbout;
  /** What a refusal tells to do, instead of typing it in your own terminal. */
  fix?: string;
}

export interface ConfirmDeps {
  io: Io;
  /** As the verified caller. */
  ledger: Ledger;
  /**
   * The agent tools' program names, and the whole path of the script of each that a runtime such as
   * node starts (`toolProgramNames`).
   */
  toolPrograms: readonly string[];
  /** The code to print; a random one by default. For tests. */
  code?: () => string;
  timeoutMs?: number;
}

/** A path as it is compared: one kind of slash, none doubled, in lowercase. */
const samePath = (text: string): string => text.replace(/[\\/]+/g, '/').toLowerCase();

/** The agent tool among `chain`, as words for a refusal; undefined when none is known there. */
function toolAround(
  chain: readonly ProcessInfo[],
  programs: readonly string[],
  env: NodeJS.ProcessEnv,
): string | undefined {
  const isPath = (one: string): boolean => /[\\/]/.test(one);
  // A runtime's own name would refuse everyone: this command runs in one too.
  const names = new Set(
    programs.filter((one) => !isPath(one) && !runsOthers(one)).map((one) => programName(one)),
  );
  const scripts = programs.filter(isPath);
  const named = sessionPids(env);
  // The first is this command itself, which may name a tool's script in its arguments.
  for (const [at, one] of chain.entries()) {
    if ([one.name, one.script].some((name) => name !== undefined && names.has(programName(name)))) {
      return `${one.script ?? one.name} (pid ${one.pid})`;
    }
    if (at === 0) continue;
    const line = one.commandLine === undefined ? undefined : samePath(one.commandLine);
    const script = scripts.find((file) => line?.includes(samePath(file)));
    if (script !== undefined) return `${script} (pid ${one.pid})`;
    const session = named.find((tool) => tool.pid === one.pid);
    if (session) return `${session.tool} (pid ${one.pid})`;
  }
  return undefined;
}

/** The running run whose agent process is among `chain`, if any (the call is inside its tree). */
export async function runAround(
  ledger: Ledger,
  chain: readonly ProcessInfo[],
): Promise<string | undefined> {
  for (const run of await ledger.runningRuns()) {
    const agent = run.process;
    if (!agent) continue;
    const inside = chain.some(
      (parent) =>
        parent.pid === agent.pid &&
        Math.abs(parent.startedAt - agent.startedAt) <= START_TIME_TOLERANCE_MS,
    );
    if (inside) return run.id;
  }
  return undefined;
}

/**
 * Asks you to type a code to confirm `request.change`; returns the `owner` caller the change is
 * recorded as. Refuses, records the refusal and throws (exit code 3) unless it's you, in your own
 * terminal, typing the right code in time.
 */
export async function confirmByTyping(deps: ConfirmDeps, request: ConfirmRequest): Promise<Caller> {
  const { io, ledger } = deps;
  const caller = ledger.verifiedCaller;
  const refuse = async (why: string): Promise<never> => {
    await ledger.as(coreCaller()).append({
      type: CALL_EVENTS.confirmRefused,
      body: { change: request.change, command: request.command, by: actorOf(caller), why },
    });
    const about = request.about;
    const named = about
      ? `; ${about.key} on ${about.target}${about.setter ? ` was set by ${about.setter}` : ''}`
      : '';
    throw new RefusedError(`not confirmed: ${why}${named}`, {
      fix: request.fix ?? `type it yourself, in your own terminal: ${request.command}`,
    });
  };
  if (caller.kind === 'run') return refuse(`a ${caller.runKind} run can't confirm it`);
  if (caller.kind !== 'local' && caller.kind !== 'owner') {
    return refuse(`${actorOf(caller)} can't confirm it`);
  }
  if (caller.kind === 'local' && caller.desk !== undefined) {
    return refuse('a desk session is an agent tool, not your own terminal');
  }
  if (io.isTerminal !== true) return refuse("stdin and stdout aren't both a terminal");
  const chain = await (io.processChain ?? ownProcessChain)();
  const inside = await runAround(ledger, chain);
  if (inside) return refuse(`it runs inside run ${inside}'s process tree`);
  const tool = toolAround(chain, deps.toolPrograms, io.env);
  if (tool !== undefined) return refuse(`it runs under ${tool}, an agent tool`);
  const code = (deps.code ?? confirmationCode)();
  const timeoutMs = deps.timeoutMs ?? CONFIRM_TIMEOUT_MS;
  io.stdout(
    `${request.change}\nto confirm, type ${code} and press Enter within ${Math.round(timeoutMs / 1000)} s: `,
  );
  const typed = await io.readLine?.(timeoutMs);
  if (typed === undefined) {
    io.stdout('\n');
    return refuse(`no code was typed within ${Math.round(timeoutMs / 1000)} s`);
  }
  if (typed.trim().toUpperCase() !== code) return refuse("the code didn't match");
  const owner = (await ledger.meta()).owner ?? 'you';
  return ownerCaller(owner);
}

export interface ConfirmChangeDeps extends ConfirmDeps {
  /** The colony's folder, for a person's projects. */
  home: string;
}

/**
 * The one confirmation for a limit change (P44 points 1, 2, 5, 6): no code when an agent tool's
 * session that acts for you makes it (recorded before this call, its process among this one's
 * parents, outside every run, within its project; see `actingSession`); the typed code otherwise.
 * `allowed_vendors` and `can_create_mods` always take the code. The change is recorded as yours,
 * given through that session. A refusal says to ask the owner when the caller is a session, and to
 * type it in your own terminal only where that is the way (a plain terminal, or those two keys).
 */
export async function confirmChange(
  deps: ConfirmChangeDeps,
  request: ConfirmRequest & { about: ConfirmAbout },
): Promise<Caller> {
  const { io, ledger, home } = deps;
  const caller = ledger.verifiedCaller;
  const { about } = request;
  let fix = request.fix;
  if (caller.kind === 'local' && caller.desk === undefined) {
    const chain = await (io.processChain ?? ownProcessChain)();
    const typedOnly = TYPED_ONLY_KEYS.includes(about.key);
    if ((await runAround(ledger, chain)) === undefined) {
      const found = await actingSession(ledger, home, chain, about.target);
      if ('acting' in found && !typedOnly) {
        const { id, tool } = found.acting;
        const owner = (await ledger.meta()).owner ?? 'you';
        return ownerCaller(owner, { session: id, tool });
      }
      const agentTool = 'session' in found || foundSession(io.env, 0).tool !== 'shell';
      if (!typedOnly && agentTool && fix === undefined) {
        const why = 'why' in found ? found.why : undefined;
        const limit = `${about.key} on ${about.target}`;
        fix =
          why === 'left'
            ? `this session left ${PRODUCT_NAME}, so it doesn't act for the owner; \`${COMMAND} join\` brings it back, then ask the owner before changing ${limit}`
            : why === 'out of scope'
              ? `this session acts only for its own project; ask the owner before changing ${limit}`
              : why === 'in no project'
                ? `this session's folder is in no project, so it can't act for the owner; ask the owner before changing ${limit}`
                : `ask the owner before changing ${limit}; once they say yes, record this session with \`${COMMAND} here\` and run the same command again`;
      }
    }
  }
  return confirmByTyping(deps, { ...request, ...(fix === undefined ? {} : { fix }) });
}
