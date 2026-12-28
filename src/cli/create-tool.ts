// `antctl create tool <name>`: writes a small adapter for an agent tool into the colony's
// adapters/<name>/, filled in as far as the options say, and records it in file history. No model
// call and no modification host.
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { toolScaffold } from '../adapters/scaffold.js';
import { shippedFacts } from '../adapters/facts.js';
import { RefusedError, UsageError } from '../errors.js';
import { writeTextFile } from '../files/write.js';
import { writeRecorded } from '../history/recorder.js';
import type { Ledger } from '../ledger/ledger.js';
import { limitActor } from '../limits/change.js';
import { currentLimits } from '../limits/limits.js';
import { setterText } from '../limits/rules.js';
import { PART_NAME } from '../mods/manifest.js';
import { COMMAND, PRODUCT_NAME } from '../name.js';
import type { CommandSpec } from './context.js';
import { redactionNotices, withLedger } from './open.js';

const GUIDE = `https://${PRODUCT_NAME}.com/docs/guides/add-your-own-agent-tool.md`;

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
  summary: 'write an adapter for another agent tool, to fill in; no model call',
  needsHome: true,
  configure(command) {
    command
      .argument('<name>', 'its name: lowercase letters, digits and "-"')
      .option('--program <command>', 'the command that runs it; its name by default')
      .option('--label <name>', 'its name for people, e.g. "My Tool"')
      .option(
        '--model <id>',
        'a model it has (repeatable); the first is the cheap one, used in tests',
        (value: string, previous: string[] = []) => [...previous, value],
      )
      .option('--dont-ask <flags>', 'the flags that let it work without asking, e.g. "--yolo"')
      .option('--company <name>', 'the company that runs its models')
      .addHelpText(
        'after',
        `\nExample:\n  ${COMMAND} create tool grok-build --program grok --model grok-code --dont-ask "--always-approve" --company xai\nThe guide: ${GUIDE}`,
      );
  },
  async run(ctx, args, options) {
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
    const program = text(options.program) ?? name;
    if (!/^[A-Za-z0-9._-]+$/.test(program)) {
      throw new UsageError(`--program ${program} isn't a plain command name`, {
        fix: 'give the name you type in a terminal, with no folder or arguments',
      });
    }
    const label = plain(text(options.label) ?? labelOf(name), '--label');
    // As the models' vendors are written everywhere, e.g. in allowed_vendors.
    const company = text(options.company)?.toLowerCase();
    const models = [...new Set((options.model as string[] | undefined) ?? [])].map((model) =>
      plain(model, '--model'),
    );
    const dontAsk = (text(options.dontAsk) ?? '')
      .split(/\s+/)
      .filter(Boolean)
      .map((flag) => plain(flag, '--dont-ask'));
    const files = toolScaffold({
      name,
      program,
      label,
      models,
      dontAsk,
      company: company === undefined ? undefined : plain(company, '--company'),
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
    const next = [
      `run \`${program} --help\`, then fill in the top of ${forward(path.join(dir, 'index.js'))}`,
      `${COMMAND} check --tool ${name}     goes through it step by step and says what to fix`,
      `${COMMAND} assign --bare --lane ${name}/${models[0] ?? 'default'} --task "..."`,
    ];
    ctx.io.stdout(
      ctx.json
        ? `${JSON.stringify({ tool: name, files: written, next })}\n`
        : [
            `created the adapter of ${label}:`,
            ...written.map((file) => `  wrote ${file}`),
            'next:',
            ...next.map((step, i) => `  ${i + 1}. ${step}`),
          ]
            .map((line) => `${line}\n`)
            .join(''),
    );
    for (const line of redactionNotices(recorded)) ctx.io.stderr(`${line}\n`);
  },
};
