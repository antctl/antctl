// `antctl here` and `antctl takeover` (P38 point 5, P46 points 2 and 3): what a session that just
// opened in a folder needs to know. `here` says, in short (`here-short.ts`), what runs in the folder,
// the project's open sessions by name, each with the questions waiting for it, what changed and the
// ready models; `--full` prints the whole tree and the start-up context instead.
// `takeover [session]` takes the open questions of the project's closed (or left, P48) sessions, or of the one
// named, into the calling session (they stay with it until it closes or another takes them over).
// Nothing is installed in any agent tool, and no other command prints a notice about either.
import type { CommandLine } from '../desk/context.js';
import { daemonAlive } from '../daemon/alive.js';
import { DAEMON_OFF, sinceYouLooked } from '../desk/since.js';
import { spaceOf } from '../desk/space.js';
import type { Ledger, SessionRow } from '../ledger/ledger.js';
import { visibleFor } from '../ledger/visible.js';
import { limitsThroughSessions, throughLines } from '../limits/through.js';
import { COMMAND } from '../name.js';
import { tokensText } from '../scorecard/tokens.js';
import { offerOnTop } from '../sync/offer.js';
import { sessionName } from '../sessions/names.js';
import { sessionOpen } from '../sessions/outside.js';
import { clockOf } from '../sessions/leave.js';
import { inScope, routedQuestions, scopeOf, takeOver, type Routed } from '../sessions/route.js';
import { buildTree, TO_YOU, type TreeData } from '../tree/build.js';
import { askerOf } from '../ui/model.js';
import { RefusedError } from '../errors.js';
import type { CommandSpec, Context } from './context.js';
import { checkupLine } from '../checkup/line.js';
import { waitingCount } from '../checkup/kept.js';
import { backlogLine } from '../goals/backlog.js';
import { partsFor } from '../flows/script/parts.js';
import { projectOfFolder } from '../sync/proposals.js';
import { askedOf, type Asked } from './asked.js';
import { learnWithoutHelper } from './here-starts.js';
import { howLines, modelLines, partsLines, shortSince, workLines } from './here-short.js';
import { shortId } from './ids.js';
import { guardedLoader, withLedger } from './open.js';
import { callingSession } from './session.js';

/** A session in a few words: `'Antctl flows overview' (claude, process 1234)`. */
function sessionWords(session: Pick<SessionRow, 'tool' | 'pid' | 'name' | 'startedAt'>): string {
  return `'${sessionName(session)}' (${session.tool}${session.pid === null ? '' : `, process ${session.pid}`})`;
}

/** A routed question with how it is asked and answered (`asked.ts`). */
type Heard = Pick<Routed, 'request'> & { asked?: Asked };

/** `routed` with each one's words and commands. */
async function heard(ledger: Ledger, routed: readonly Routed[]): Promise<(Routed & Heard)[]> {
  const out: (Routed & Heard)[] = [];
  for (const one of routed) out.push({ ...one, asked: await askedOf(ledger, one.request) });
  return out;
}

/** One question as a line: who asks (an agent, a flow or a step of one), what, and how to answer it. */
export function questionLine(one: Heard, data: TreeData): string {
  // A held flow run's question is of the run, not of a task: the tree knows which.
  const asks = data.questions.find((question) => question.id === one.request.id)?.from;
  const from = askerOf(data, asks ?? one.request.task ?? '');
  const { asked } = one;
  const text = (asked?.said ?? one.request.question).trim().split(/\r?\n/)[0] ?? '';
  const id = shortId(one.request.id);
  const how = (asked?.commands ?? [`${COMMAND} answer ${id} "<answer>"`])
    .map((command) => `\`${command}\``)
    .join(', or ');
  return `${id} from ${from}: ${text}  (${how})`;
}

/** The project's open sessions with what waits for each, the last active first. */
async function projectSessions(
  ledger: Ledger,
  folder: string,
): Promise<{ session: SessionRow; waiting: (Routed & Heard)[] }[]> {
  const scope = await scopeOf(ledger, folder);
  const routed = await heard(ledger, await routedQuestions(ledger, { pin: true }));
  return (await ledger.sessions({ live: true }))
    .filter((one) => sessionOpen(one) && inScope(scope, one.folder))
    .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt))
    .map((session) => ({ session, waiting: routed.filter((one) => one.to?.id === session.id) }));
}

/** `here`'s lines about the project's sessions: each by name with what it has waiting. */
function sessionLines(
  list: readonly { session: SessionRow; waiting: (Routed & Heard)[] }[],
  me: string | undefined,
  data: TreeData,
): string[] {
  if (list.length === 0) return ['no session is open in this project'];
  const lines = [`open session${list.length === 1 ? '' : 's'} in this project:`];
  for (const { session, waiting } of list) {
    const count = `${waiting.length} question${waiting.length === 1 ? ' waits' : 's wait'} for you`;
    lines.push(
      `  ${sessionWords(session)}${session.id === me ? ' (this session)' : ''}: ${waiting.length === 0 ? 'nothing waiting' : count}`,
    );
    for (const one of waiting) lines.push(`    ${questionLine(one, data)}`);
  }
  return lines;
}

/** Every command as its definition names it, read when a context is built. */
async function commandLines(): Promise<CommandLine[]> {
  const { COMMANDS } = await import('./main.js');
  const line = (spec: CommandSpec): CommandLine => ({
    name: spec.name,
    summary: spec.summary,
    ...(spec.subcommands ? { subcommands: spec.subcommands.map(line) } : {}),
  });
  return COMMANDS.map(line);
}

/** The start-up context for the session that asked, printed; its look at the ledger moved. */
async function printContext(ctx: Context): Promise<void> {
  const commands = await commandLines();
  const { deskContext } = await import('../desk/context.js');
  const text = await withLedger(ctx, async (ledger) => {
    const visible = await visibleFor(ledger, ctx.home.dir);
    const built = await deskContext({
      ledger,
      home: ctx.home.dir,
      loader: guardedLoader(ctx, ledger),
      commands,
      visible,
      examplesDir: ctx.io.examplesDir,
      space: spaceOf(ctx.io.cwd),
    });
    await ledger.markLooked(built.since.place);
    return built.text;
  });
  ctx.io.stdout(text);
}

async function here(ctx: Context, full: boolean): Promise<void> {
  const short = !full && !ctx.json;
  const { data, noted, list, limitChanges, news, models, parts, backlog, offer, checkup } =
    await withLedger(
      ctx,
      async (ledger) => {
        await learnWithoutHelper(ctx.home.dir, ledger, ctx.io.cwd);
        const noted = await callingSession(ctx, ledger);
        const data = await buildTree(ledger, {
          home: ctx.home.dir,
          folder: ctx.io.cwd,
          viewer: noted?.session.id,
        });
        const out = {
          data,
          noted,
          list: await projectSessions(ledger, ctx.io.cwd),
          limitChanges: await limitsThroughSessions(ledger),
          offer: ctx.json ? '' : await offerOnTop(ctx, ledger),
          checkup:
            ledger.verifiedCaller.kind === 'run'
              ? 0
              : await waitingCount(ledger, await ctx.settings()),
        };
        if (!short) return { ...out, news: undefined, models: [], parts: [], backlog: undefined };
        const visible = await visibleFor(ledger, ctx.home.dir);
        // A pong from the daemon's pipe: walking the process list takes half a second on Windows.
        const { alive } = await daemonAlive(ctx.home.dir, ledger);
        const since = await sinceYouLooked(ledger, visible, alive);
        await ledger.markLooked(since.place);
        return {
          ...out,
          news: { off: since.daemonOff, lines: shortSince(since, visible) },
          backlog: await backlogLine(ledger),
          models: await modelLines(ledger, ctx.home.dir),
          parts: partsFor(
            ctx.home.dir,
            projectOfFolder(await ledger.projects(), ctx.io.cwd) ?? null,
          ),
        };
      },
      { snapshot: short },
    );
  const working = data.nodes.filter((node) => node.state === 'working').length;
  if (ctx.json) {
    ctx.io.stdout(
      `${JSON.stringify({
        folder: data.folder,
        session: noted
          ? {
              id: noted.session.id,
              name: sessionName(noted.session),
              left: noted.session.leftAt,
            }
          : null,
        sessions: list.map(({ session, waiting }) => ({
          id: session.id,
          name: sessionName(session),
          tool: session.tool,
          pid: session.pid,
          you: session.id === noted?.session.id,
          questions: waiting.map((one) => one.request.id),
        })),
        working,
        agents: data.nodes.length,
        questions: data.questions.filter((one) => one.to === TO_YOU),
        toDecide: data.toDecide,
        limitChanges,
        checkup,
      })}\n`,
    );
    return;
  }
  const lines = [`Folder ${data.folder}`];
  if (news?.off) lines.unshift(DAEMON_OFF);
  // A session that left antctl is told so first (P48 point 5, 6).
  if (noted?.session.leftAt) {
    lines.unshift(
      `this session left ${COMMAND} at ${clockOf(noted.session.leftAt)}; \`${COMMAND} join\` brings it back`,
    );
  }
  if (news) {
    // A session alone in its project with nothing waiting needs one line, not three.
    const alone =
      noted !== undefined &&
      list.length === 1 &&
      list[0]!.session.id === noted.session.id &&
      list[0]!.waiting.length === 0;
    lines.push(
      noted
        ? `your session: ${sessionWords(noted.session)}${alone ? ', the only open one; nothing waits for it' : ''}`
        : 'your session: not known from here',
      ...(alone ? [] : sessionLines(list, noted?.session.id, data)),
      ...workLines(data),
      ...throughLines(limitChanges, new Date().toISOString()),
      '',
      ...news.lines,
      ...(backlog === undefined ? [] : [backlog]),
      ...(checkup > 0 ? [checkupLine(checkup)] : []),
      '',
      ...models,
      '',
      ...partsLines(parts),
      ...howLines(),
    );
    ctx.io.stdout(`${offer}${lines.join('\n')}\n`);
    return;
  }
  const { treeText } = await import('../ui/tree-text.js');
  lines.push(
    noted ? `your session: ${sessionWords(noted.session)}` : 'your session: not known from here',
    ...sessionLines(list, noted?.session.id, data),
    ...(data.nodes.length === 0 ? [] : [`${working} of ${data.nodes.length} agents working here`]),
    ...treeText(data, (count) => `${tokensText(count)} tokens`).slice(1),
    ...throughLines(limitChanges, new Date().toISOString()),
    ...(checkup > 0 ? [checkupLine(checkup)] : []),
    '',
  );
  ctx.io.stdout(`${offer}${lines.join('\n')}\n`);
  await printContext(ctx);
}

/** The session `word` names among `sessions`: the end of its id, or its name (whole, else a part of it). */
function findSession(sessions: readonly SessionRow[], word: string): SessionRow {
  const text = word.trim().toLowerCase();
  const exact = sessions.filter(
    (one) =>
      (text.length >= 6 && one.id.toLowerCase().endsWith(text)) ||
      sessionName(one).toLowerCase() === text,
  );
  const found =
    exact.length > 0
      ? exact
      : sessions.filter((one) => sessionName(one).toLowerCase().includes(text));
  if (found.length === 1) return found[0]!;
  throw new RefusedError(
    found.length === 0
      ? `no session of this project is named '${word}'`
      : `'${word}' names ${found.length} sessions: ${found.map((one) => `'${sessionName(one)}'`).join(', ')}`,
    {
      fix: `give more of the name, or the end of the session's id (\`${COMMAND} here\` lists the open ones)`,
    },
  );
}

async function takeover(ctx: Context, which: string | undefined): Promise<void> {
  const out = await withLedger(
    ctx,
    async (ledger) => {
      ledger.onlyYou('takeover');
      // A left session joins first (P48 point 7): it takes work, so it is one again.
      const noted = await callingSession(ctx, ledger, { join: true });
      if (!noted) {
        throw new RefusedError('this call comes from no session of yours that can take over');
      }
      let only: SessionRow | undefined;
      if (which !== undefined) {
        const scope = await scopeOf(ledger, noted.session.folder);
        only = findSession(
          (await ledger.sessions()).filter(
            (one) => inScope(scope, one.folder) && one.id !== noted.session.id,
          ),
          which,
        );
      }
      const taken = await heard(ledger, await takeOver(ledger, noted.session, only));
      return {
        session: noted.session,
        only,
        taken,
        data: await buildTree(ledger, {
          home: ctx.home.dir,
          folder: ctx.io.cwd,
          viewer: noted.session.id,
        }),
      };
    },
    { poke: true },
  );
  if (ctx.json) {
    ctx.io.stdout(
      `${JSON.stringify({
        session: out.session.id,
        from: out.only?.id ?? null,
        questions: out.taken.map((one) => one.request.id),
      })}\n`,
    );
    return;
  }
  const from = out.only
    ? `session ${sessionWords(out.only)}`
    : 'the sessions of this project that closed or left';
  const count = `${out.taken.length} question${out.taken.length === 1 ? '' : 's'}`;
  const lines = [
    out.taken.length === 0
      ? `nothing of ${from} waits for you`
      : `this session ${sessionWords(out.session)} took ${count} of ${from}; they stay with it until it closes or another session takes them over:`,
    ...out.taken.map((one) => `  ${questionLine(one, out.data)}`),
  ];
  ctx.io.stdout(`${lines.join('\n')}\n`);
}

export const hereCommand: CommandSpec = {
  name: 'here',
  summary: 'what runs in this folder, which sessions are open, and what waits for each',
  needsHome: true,
  configure(command) {
    command.option(
      '--full',
      'everything: the whole tree, and every command, ability, example, model and person',
    );
  },
  async run(ctx, _args, options) {
    await here(ctx, options.full === true);
  },
};

export const takeoverCommand: CommandSpec = {
  name: 'takeover',
  summary:
    "take the open questions of the project's closed or left sessions, or of the session you name",
  needsHome: true,
  configure(command) {
    command.argument(
      '[session]',
      "a session's name or the end of its id (default: every closed or left one)",
    );
  },
  async run(ctx, args) {
    await takeover(ctx, typeof args[0] === 'string' && args[0] !== '' ? args[0] : undefined);
  },
};
