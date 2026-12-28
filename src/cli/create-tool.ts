// `antctl create tool <name>`: writes a small adapter for an agent tool into the colony's
// adapters/<name>/, filled in from the tool's ready adapter and as far as the options say, and
// records it in file history. `--list` shows the known tools. No model call and no modification
// host.
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { shippedFacts } from '../adapters/facts.js';
import { READY_TOOLS, readyTool, toolWithout, WITHOUT_ADAPTER } from '../adapters/known/index.js';
import type { KnownTool } from '../adapters/known/types.js';
import { toolScaffold } from '../adapters/scaffold.js';
import { RefusedError, UsageError } from '../errors.js';
import { writeTextFile } from '../files/write.js';
import { writeRecorded } from '../history/recorder.js';
import type { Ledger } from '../ledger/ledger.js';
import { limitActor } from '../limits/change.js';
import { currentLimits } from '../limits/limits.js';
import { setterText } from '../limits/rules.js';
import { PART_NAME } from '../mods/manifest.js';
import { COMMAND, PACKAGE_NAME, PRODUCT_NAME } from '../name.js';
import type { CommandSpec, Context } from './context.js';
import { redactionNotices, withLedger } from './open.js';

const GUIDE = `https://${PRODUCT_NAME}.com/docs/guides/add-your-own-agent-tool.md`;
/** Where a fix to a ready adapter is sent. */
const FIX_FORM = `https://github.com/${PRODUCT_NAME}/${PACKAGE_NAME}/issues/new?template=adapter.yml`;

const forward = (file: string): string => file.split(path.sep).join('/');

/** Refuses a value that can't be written plainly into the adapter's files. */
function plain(value: string, option: string): string {
  if (value === '' || /["\\\p{Cc}\u2028\u2029]|\$\{/u.test(value)) {
    throw new UsageError(
      `${option} can't be empty or hold quotes, backslashes, \`\${\` or line breaks`,
    );
  }
  return value;
}

/** `my-tool` as `My Tool`. */
function labelOf(name: string): string {
  return name
    .split('-')
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(' ');
}

/** `text` behind `head`, wrapped at its spaces to 80 columns, the next lines indented as `head`. */
function hang(head: string, text: string): string[] {
  const out: string[] = [];
  let line = head;
  let empty = true;
  for (const word of text.split(' ')) {
    if (!empty && line.length + 1 + word.length > 80) {
      out.push(line);
      line = ' '.repeat(head.length) + word;
    } else {
      line += empty ? word : ` ${word}`;
    }
    empty = false;
  }
  return [...out, line];
}

/** `create tool --list`: the known tools, with and without a ready adapter. */
function list(ctx: Context): void {
  const ready = READY_TOOLS;
  if (ctx.json) {
    const json = {
      builtIn: shippedFacts().map((one) => ({ name: one.tool, label: one.label })),
      ready: ready.map(({ name, label, program, version, read, docs, tried }) => ({
        ...{ name, label, program, version, read, docs },
        tried: tried ?? null,
      })),
      withoutAdapter: WITHOUT_ADAPTER.map(({ name, label, docs, why }) => ({
        ...{ name, label, docs, why },
      })),
    };
    ctx.io.stdout(`${JSON.stringify(json, null, 2)}\n`);
    return;
  }
  const rows = (tools: readonly KnownTool[]): string[] =>
    tools.map(
      (one) =>
        `  ${one.name.padEnd(12)}${one.label.padEnd(20)}${one.version.padEnd(10)}` +
        (one.tried === undefined ? `docs read ${one.read}` : `tried ${one.tried}`),
    );
  const untried = ready.filter((one) => one.tried === undefined);
  const tried = ready.filter((one) => one.tried !== undefined);
  const lines = [
    ...(tried.length > 0 ? ['ready adapters someone tried:', ...rows(tried)] : []),
    ...(untried.length > 0
      ? ['ready adapters for known tools, each from its docs, not tried by us:', ...rows(untried)]
      : []),
    'known, but its docs leave something out (you get an adapter to fill in):',
    ...WITHOUT_ADAPTER.flatMap((one) =>
      hang(`  ${one.name.padEnd(12)}`, `${one.label}: ${one.why}`),
    ),
    `create one: ${COMMAND} create tool <name>`,
    'any other tool with a command line works too:',
    `  ${GUIDE}`,
  ];
  ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
}

/** A run of an agent with `can_create_mods = false` writes no adapter: it wouldn't load. */
async function mayCreate(ledger: Ledger, name: string): Promise<void> {
  const actor = limitActor(ledger.verifiedCaller);
  if (actor === null || actor === 'you') return;
  const limit = (await currentLimits(ledger, actor)).get('can_create_mods');
  if (limit?.value !== false) return;
  const why = `${actor} may not create or change modifications (can_create_mods = false, set by ${setterText(limit.setter)})`;
  await ledger.recordLimitRefusal({
    target: actor,
    key: 'can_create_mods',
    attempted: `create tool ${name}`,
    why,
  });
  throw new RefusedError(why);
}

export const toolCommand: CommandSpec = {
  name: 'tool',
  summary:
    'write an adapter for another agent tool: ready for a known one, else to fill in; no model call',
  needsHome: true,
  configure(command) {
    command
      .argument('[name]', 'its name: lowercase letters, digits and "-"')
      .option('--list', 'the known tools, and which have a ready adapter')
      .option(
        '--program <command>',
        'the command that runs it; by default its name, or what a known tool is run with',
      )
      .option('--label <name>', 'its name for people, e.g. "My Tool"')
      .option(
        '--model <id>',
        'a model it has (repeatable); the first counts as cheap, unless it is known as something else',
        (value: string, previous: string[] = []) => [...previous, value],
      )
      .option('--dont-ask <flags>', 'the flags that let it work without asking, e.g. "--yolo"')
      .option('--company <name>', 'the company that runs its models')
      .addHelpText(
        'after',
        `\nExamples:\n  ${COMMAND} create tool --list\n  ${COMMAND} create tool copilot\n  ${COMMAND} create tool my-tool --program mt --model mt-small --dont-ask "--yolo" --company acme\nThe guide: ${GUIDE}`,
      );
  },
  async run(ctx, args, options) {
    if (options.list === true) {
      const more = ['program', 'label', 'model', 'dontAsk', 'company'];
      if (args[0] !== undefined || more.some((one) => options[one] !== undefined)) {
        throw new UsageError('--list only shows the known tools', {
          fix: `leave out --list to create one: \`${COMMAND} create tool <name>\``,
        });
      }
      return list(ctx);
    }
    if (args[0] === undefined) {
      throw new UsageError(
        `name the tool: \`${COMMAND} create tool <name>\`, or see the known ones: \`${COMMAND} create tool --list\``,
      );
    }
    const name = String(args[0]);
    if (!PART_NAME.test(name)) {
      throw new UsageError(
        `can't name a tool "${name}": use lowercase letters, digits and "-", e.g. my-tool`,
      );
    }
    if (shippedFacts().some((one) => one.tool === name)) {
      throw new RefusedError(`${name} is a tool that comes with ${COMMAND}`, {
        fix: `copy its shipped adapter's folder to your colony's adapters/${name}/ to replace it; to change only its "don't ask" flags, use \`${COMMAND} lane flags ${name}\``,
      });
    }
    const text = (value: unknown): string | undefined =>
      typeof value === 'string' ? value : undefined;
    const known = readyTool(name);
    const gap = toolWithout(name);
    const program = text(options.program) ?? known?.program ?? name;
    if (!/^[A-Za-z0-9._-]+$/.test(program)) {
      throw new UsageError(`--program ${program} isn't a plain command name`, {
        fix: 'give the name you type in a terminal, with no folder or arguments',
      });
    }
    const label = plain(
      text(options.label) ?? known?.label ?? gap?.label ?? labelOf(name),
      '--label',
    );
    // As the models' vendors are written everywhere, e.g. in allowed_vendors.
    const company = text(options.company)?.toLowerCase();
    const models = [...new Set((options.model as string[] | undefined) ?? [])].map((model) =>
      plain(model, '--model'),
    );
    const dontAsk = text(options.dontAsk)
      ?.split(/\s+/)
      .filter(Boolean)
      .map((flag) => plain(flag, '--dont-ask'));
    const files = toolScaffold({
      name,
      program,
      label,
      models,
      dontAsk,
      company: company === undefined ? undefined : plain(company, '--company'),
      known,
    });

    const dir = path.join(ctx.home.dir, 'adapters', name);
    const recorded = await withLedger(ctx, async (ledger) => {
      await mayCreate(ledger, name);
      return writeRecorded(ledger, ctx.home.dir, async () => {
        if (existsSync(dir) && readdirSync(dir).length > 0) {
          throw new RefusedError(`there's an adapter in ${forward(dir)} already`, {
            fix: 'change its files, move the folder away, or pick another name',
          });
        }
        for (const file of files) await writeTextFile(path.join(dir, file.path), file.content);
        return files.map((file) => `adapters/${name}/${file.path}`);
      });
    });

    const written = files.map((file) => forward(path.join(dir, file.path)));
    const index = forward(path.join(dir, 'index.js'));
    const from =
      known &&
      `from its docs (version ${known.version}, ${known.read}), ${known.tried === undefined ? 'not tried by us' : `tried on ${known.tried}`}`;
    const next = known
      ? [
          `${COMMAND} check --tool ${name}     goes through it step by step and says what to fix`,
          `if a step fails, fix ${index} with the guide: ${GUIDE}`,
          `send the fix with the form ${FIX_FORM}`,
        ]
      : [
          `run \`${program} --help\`, then fill in the top of ${index}`,
          `${COMMAND} check --tool ${name}     goes through it step by step and says what to fix`,
          `${COMMAND} assign --bare --lane ${name}/${models[0] ?? 'default'} --task "..."`,
        ];
    ctx.io.stdout(
      ctx.json
        ? `${JSON.stringify({
            tool: name,
            files: written,
            next,
            ...(from === undefined ? {} : { from }),
            ...(gap === undefined ? {} : { leftOut: { why: gap.why, docs: gap.docs } }),
          })}\n`
        : [
            `created the adapter of ${label}:`,
            ...written.map((file) => `  wrote ${file}`),
            ...(from === undefined ? [] : [from]),
            ...(gap === undefined
              ? []
              : [`no ready adapter for ${gap.label}: ${gap.why}`, `  see ${gap.docs}`]),
            'next:',
            ...next.map((step, i) => `  ${i + 1}. ${step}`),
          ]
            .map((line) => `${line}\n`)
            .join(''),
    );
    for (const line of redactionNotices(recorded)) ctx.io.stderr(`${line}\n`);
  },
};
