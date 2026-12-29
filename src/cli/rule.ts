// `antctl rule add|list|rm <who>` (FR-14.23, P39): one rule at a time in the `rules.md` of a
// person, a project or everyone, by command, so nobody writes a file for it. A change to a person's
// goes through `person set`'s checks, rights and recording; a project's and everyone's are yours
// alone to change (`agents/shared-rules.ts`).
import { currentPart } from '../agents/change-part.js';
import { addRule, plainRules, removeRule, ruleItems } from '../agents/rules-text.js';
import {
  changeSharedRules,
  readSharedRules,
  sharedLabel,
  sharedTarget,
  type SharedTarget,
} from '../agents/shared-rules.js';
import { UsageError } from '../errors.js';
import { COMMAND } from '../name.js';
import type { CommandSpec, Context } from './context.js';
import { redactionNotices, withLedger } from './open.js';
import { runPartChange } from './part-change.js';
import { withReadLedger } from './read-ledger.js';
import { textOptions } from './text-option.js';

const WHO = 'a person, `everyone` or `project:<name>`';

/** Changes a project's or everyone's rules and prints the result; `lines` is what a person reads. */
async function runSharedChange(
  ctx: Context,
  target: SharedTarget,
  command: string,
  change: (text: string) => string,
  lines: () => string[],
): Promise<void> {
  const { wrote, recorded } = await withLedger(
    ctx,
    (ledger) => changeSharedRules(ledger, ctx.home.dir, target, command, change),
    { record: true, snapshot: true, poke: true },
  );
  if (ctx.json) {
    ctx.io.stdout(`${JSON.stringify({ ...target, changes: ['rules.md changes'], wrote })}\n`);
  } else {
    const out = [...lines(), ...wrote.map((file) => `  wrote ${file}`)];
    ctx.io.stdout(out.map((line) => `${line}\n`).join(''));
  }
  for (const line of redactionNotices(recorded)) ctx.io.stderr(`${line}\n`);
}

const addCommand: CommandSpec = {
  name: 'add',
  summary: "add one rule at the end of a person's, a project's or everyone's rules",
  needsHome: true,
  configure(command) {
    command.argument('<who>', WHO).argument('<rule>', 'the rule in plain words; - reads stdin');
  },
  async run(ctx, args) {
    const name = String(args[0]);
    const { rule } = await textOptions(ctx, { rule: String(args[1]) }, { rule: '<rule>' });
    if (rule === undefined || rule.trim() === '') {
      throw new UsageError('the rule is empty', {
        fix: `e.g. \`${COMMAND} rule add ${name} "Change no files."\``,
      });
    }
    const target = sharedTarget(name);
    if (target) {
      await runSharedChange(
        ctx,
        target,
        `rule add ${name}`,
        (text) => addRule(text, rule),
        () => [`added to ${sharedLabel(target)}:`, rule.trim()],
      );
      return;
    }
    await runPartChange(ctx, 'person', name, `rule add ${name}`, (p) => {
      p.rules = addRule(p.rules ?? '', rule);
    });
  },
};

/** The start of the line `list` prints when there are none. */
function noRules(who: string, target: SharedTarget | undefined): string {
  if (!target) return `${who} has no rules`;
  return 'project' in target
    ? `there are no rules for project ${target.project}`
    : 'there are no rules for everyone';
}

const listCommand: CommandSpec = {
  name: 'list',
  summary: "a person's, a project's or everyone's rules, numbered",
  needsHome: true,
  reads: true,
  sameForAll: true,
  configure(command) {
    command.argument('<who>', WHO);
  },
  async run(ctx, args) {
    const name = String(args[0]);
    const target = sharedTarget(name);
    const text = await withReadLedger(ctx, async (ledger) =>
      target
        ? readSharedRules(ledger, ctx.home.dir, target)
        : ((await currentPart(ctx.home.dir, ledger, 'person', name)).value.rules ?? ''),
    );
    const rules = ruleItems(text);
    const plain = plainRules(text);
    if (ctx.json) {
      const found = { ...(target ?? { person: name }), rules, plainRules: plain };
      ctx.io.stdout(`${JSON.stringify(found)}\n`);
      return;
    }
    const lines =
      rules.length + plain.length === 0
        ? [`${noRules(name, target)}; add one with \`${COMMAND} rule add ${name} "<rule>"\``]
        : [...rules.map((rule, at) => `${at + 1}. ${rule}`), ...plain];
    ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  },
};

const rmCommand: CommandSpec = {
  name: 'rm',
  summary: "remove a person's, a project's or everyone's rule, by its number in `rule list`",
  needsHome: true,
  configure(command) {
    command.argument('<who>', WHO).argument('<n>', "the rule's number");
  },
  async run(ctx, args) {
    const name = String(args[0]);
    const n = Number(args[1]);
    if (!Number.isInteger(n) || n < 1) {
      throw new UsageError(`"${String(args[1])}" isn't a rule's number`, {
        fix: `\`${COMMAND} rule list ${name}\` numbers them`,
      });
    }
    const target = sharedTarget(name);
    if (target) {
      let removed = '';
      await runSharedChange(
        ctx,
        target,
        `rule rm ${name} ${n}`,
        (text) => {
          const next = removeRule(text, n);
          if (next === undefined) {
            const whose = 'project' in target ? `project ${target.project}` : 'everyone';
            throw new UsageError(`${whose} has no rule ${n}`, {
              fix: `\`${COMMAND} rule list ${name}\` numbers them`,
            });
          }
          removed = ruleItems(text)[n - 1]!;
          return next;
        },
        () => [`removed from ${sharedLabel(target)}:`, removed],
      );
      return;
    }
    await runPartChange(ctx, 'person', name, `rule rm ${name} ${n}`, (p) => {
      const next = removeRule(p.rules ?? '', n);
      if (next === undefined) {
        throw new UsageError(`${name} has no rule ${n}`, {
          fix: `\`${COMMAND} rule list ${name}\` numbers them`,
        });
      }
      p.rules = next;
    });
  },
};

export const ruleCommand: CommandSpec = {
  name: 'rule',
  summary: "add, list or remove a person's, a project's or everyone's rules, one at a time",
  needsHome: true,
  subcommands: [addCommand, listCommand, rmCommand],
  run() {
    throw new UsageError('say what to do', {
      fix: `use \`${COMMAND} rule add <who> "<rule>"\`, \`${COMMAND} rule list <who>\` or \`${COMMAND} rule rm <who> <n>\`, where <who> is ${WHO}`,
    });
  },
};
