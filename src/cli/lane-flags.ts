// `antctl lane flags [tool] [-- <flags...>]`: the "don't ask" flags of an agent tool. Its adapter
// has its own; you can set others in their place, kept in the ledger. Changing them always takes
// the typed confirmation in your own terminal, also from a session that acts for you.
import { addToolHint } from '../adapters/facts.js';
import type { Command } from 'commander';
import { PermissionFlagsSchema } from '../adapters/contract.js';
import { AppError, UsageError } from '../errors.js';
import { callChecked } from '../host/client.js';
import type { Ledger } from '../ledger/ledger.js';
import type { LoadedPart } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import { shellWord } from '../sync/proposals.js';
import { confirmByTyping } from './confirm.js';
import type { CommandSpec, Context } from './context.js';
import { withHost } from './host.js';
import { guardedLoader, withLedger } from './open.js';
import { toolProgramNames } from './tools.js';

/** The adapter's own flags, or why it couldn't say. */
type Own = { flags: string[] } | { why: string };

interface ToolFlags {
  tool: string;
  /** Yours; undefined when the adapter's own hold. */
  yours: string[] | undefined;
  own: Own;
}

const words = (flags: readonly string[]): string =>
  flags.length === 0 ? 'none' : flags.map(shellWord).join(' ');

const ownWords = (own: Own): string =>
  'flags' in own ? words(own.flags) : `unknown, its adapter couldn't say: ${own.why}`;

/** The command that sets `tool`'s flags this way, to paste in PowerShell or bash. */
function commandFor(tool: string, flags: string[] | undefined): string {
  const rest =
    flags === undefined
      ? '--reset'
      : flags.length === 0
        ? '--none'
        : // Quoted: PowerShell takes a bare `--` for itself when it starts a script.
          `'--' ${flags.map(shellWord).join(' ')}`;
  return `${COMMAND} lane flags ${shellWord(tool)} ${rest}`;
}

function line({ tool, yours, own }: ToolFlags): string {
  if (yours === undefined) {
    return 'flags' in own
      ? `${tool}: ${words(own.flags)} (its adapter's own)`
      : `${tool}: ${ownWords(own)}`;
  }
  return `${tool}: ${words(yours)} (yours; its adapter's own: ${ownWords(own)}; \`${commandFor(tool, undefined)}\` goes back)`;
}

function json({ tool, yours, own }: ToolFlags): Record<string, unknown> {
  const adapters = 'flags' in own ? own.flags : null;
  return { tool, flags: yours ?? adapters, set: yours !== undefined, own: adapters };
}

/** What each of `parts` says its own flags are, and yours beside them. */
async function readFlags(
  ctx: Context,
  ledger: Ledger,
  parts: readonly [string, LoadedPart][],
): Promise<ToolFlags[]> {
  const set = await ledger.allToolFlags();
  const settings = await ctx.settings();
  return withHost(
    ctx,
    async (host) => {
      const out: ToolFlags[] = [];
      for (const [tool, part] of parts) {
        let own: Own;
        try {
          own = {
            flags: [
              ...(await callChecked(host, part, 'permissionFlags', [], PermissionFlagsSchema)),
            ],
          };
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error);
          own = { why: why.split(/\r?\n/)[0]! };
        }
        out.push({ tool, yours: set.get(tool), own });
      }
      return out;
    },
    settings,
  );
}

/** Every tool that has an adapter, with it. */
async function adapterParts(ctx: Context, ledger: Ledger): Promise<Map<string, LoadedPart>> {
  const adapters = await guardedLoader(ctx, ledger).effective('adapter');
  return new Map([...adapters].map(([tool, resolution]) => [tool, resolution.part]));
}

/** True when the command line has `--` with nothing after it, which the parser drops. */
function endsAtDashes(command: Command | undefined): boolean {
  let top = command;
  while (top?.parent) top = top.parent;
  const raw = (top as { rawArgs?: string[] } | undefined)?.rawArgs ?? [];
  return raw.length > 0 && raw.indexOf('--') === raw.length - 1;
}

const changes = (args: readonly unknown[], options: Readonly<Record<string, unknown>>): boolean =>
  (args[1] as string[] | undefined)?.length !== 0 || Boolean(options.none || options.reset);

export const flagsCommand: CommandSpec = {
  name: 'flags',
  summary: `show or set a tool's "don't ask" flags; only you can change them`,
  needsHome: true,
  yours: changes,
  hardToUndo: changes,
  terminal: (args, options) => (changes(args, options) ? { kind: 'prompt' } : undefined),
  configure(command) {
    command
      .argument('[tool]', 'an agent tool (claude-code); without it, every tool and its flags')
      .argument('[flags...]', 'the flags to use in place of its adapter\'s own, after "--"')
      .option('--none', 'use no flags at all')
      .option('--reset', "go back to its adapter's own flags")
      .addHelpText(
        'after',
        `\nThese are the flags that let a tool work without asking, used by every run and take-over on it.\nOnly the owner can change them, typing a code in their own terminal; an agent can't.\n\nExample:\n  ${COMMAND} lane flags claude-code '--' --permission-mode acceptEdits\n(the quotes keep PowerShell from taking the "--" for itself)`,
      );
  },
  async run(ctx, args, options, command) {
    const tool = args[0] === undefined ? undefined : String(args[0]);
    const given = ((args[1] as string[] | undefined) ?? []).map(String);
    if (given.length === 0 && endsAtDashes(command)) {
      throw new UsageError('there are no flags after "--"', {
        fix: `use \`${COMMAND} lane flags <tool> --none\` for no flags at all`,
      });
    }
    const asked = [given.length > 0, options.none === true, options.reset === true];
    const count = asked.filter(Boolean).length;
    if (count > 1) {
      throw new UsageError('give only one of flags, --none and --reset');
    }
    if (count > 0 && tool === undefined) {
      throw new UsageError('say which tool', {
        fix: `see the tools with \`${COMMAND} lane flags\``,
      });
    }
    if (given.some((flag) => flag === '' || /[\r\n]/.test(flag))) {
      throw new UsageError("a flag can't be empty or hold a line break", {
        fix: `use \`${COMMAND} lane flags <tool> --none\` for no flags at all`,
      });
    }
    await withLedger(ctx, async (ledger) => {
      const parts = await adapterParts(ctx, ledger);
      if (tool !== undefined && !parts.has(tool)) {
        throw new AppError(`there's no adapter for a tool named "${tool}"`, {
          fix: `see the tools with \`${COMMAND} lane flags\`${addToolHint(tool)}`,
        });
      }
      const shown = await readFlags(
        ctx,
        ledger,
        tool === undefined ? [...parts] : [[tool, parts.get(tool)!]],
      );
      const print = (value: unknown, text: string): void =>
        ctx.io.stdout(ctx.json ? `${JSON.stringify(value, null, 2)}\n` : text);
      if (tool === undefined) {
        print(
          shown.map(json),
          shown.length === 0
            ? 'no agent tools with an adapter\n'
            : shown.map((one) => `${line(one)}\n`).join(''),
        );
        return;
      }
      const now = shown[0]!;
      if (count === 0) {
        print(json(now), `${line(now)}\n`);
        return;
      }

      const next = options.reset === true ? undefined : given;
      const same =
        next === undefined
          ? now.yours === undefined
          : now.yours !== undefined && JSON.stringify(now.yours) === JSON.stringify(next);
      if (same) {
        print(json(now), `nothing to change: ${line(now)}\n`);
        return;
      }
      const was =
        now.yours === undefined
          ? `${ownWords(now.own)} (its adapter's own)`
          : `${words(now.yours)} (yours)`;
      const becomes =
        next === undefined ? `${ownWords(now.own)} (its adapter's own)` : `${words(next)} (yours)`;
      const owner = await confirmByTyping(
        { io: ctx.io, ledger, toolPrograms: await toolProgramNames(ctx, ledger) },
        {
          change: `the "don't ask" flags of ${tool}\n  now:     ${was}\n  becomes: ${becomes}\nevery run and take-over on ${tool} uses them`,
          command: commandFor(tool, next),
        },
      );
      await ledger.as(owner).setToolFlags(tool, next);
      print(
        json({ ...now, yours: next }),
        next === undefined
          ? `${tool} is back to its adapter's own flags: ${ownWords(now.own)}\n`
          : `${tool} now runs with ${next.length === 0 ? 'no flags' : words(next)}; \`${commandFor(tool, undefined)}\` goes back to its adapter's own\n`,
      );
    });
  },
};
