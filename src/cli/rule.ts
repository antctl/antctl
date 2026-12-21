// `antctl rule add|list|rm <person>` (FR-14.23, P39): one rule at a time in a person's `rules.md`,
// by command, so nobody writes a file for it. A change goes through `person set`'s checks, rights
// and recording.
import { currentPart } from '../agents/change-part.js';
import { addRule, removeRule, ruleItems } from '../agents/rules-text.js';
import { UsageError } from '../errors.js';
import { COMMAND } from '../name.js';
import type { CommandSpec } from './context.js';
import { runPartChange } from './part-change.js';
import { withReadLedger } from './read-ledger.js';
import { textOptions } from './text-option.js';

const addCommand: CommandSpec = {
  name: 'add',
  summary: "add one rule at the end of a person's rules",
  needsHome: true,
  configure(command) {
    command
      .argument('<person>', 'the person')
      .argument('<rule>', 'the rule in plain words; - reads stdin');
  },
  async run(ctx, args) {
    const name = String(args[0]);
    const { rule } = await textOptions(ctx, { rule: String(args[1]) }, { rule: '<rule>' });
    if (rule === undefined || rule.trim() === '') {
      throw new UsageError('the rule is empty', {
        fix: `e.g. \`${COMMAND} rule add ${name} "Change no files."\``,
      });
    }
    await runPartChange(ctx, 'person', name, `rule add ${name}`, (p) => {
      p.rules = addRule(p.rules ?? '', rule);
    });
  },
};

const listCommand: CommandSpec = {
  name: 'list',
  summary: "a person's rules, numbered",
  needsHome: true,
  reads: true,
  configure(command) {
    command.argument('<person>', 'the person');
  },
  async run(ctx, args) {
    const name = String(args[0]);
    const part = await withReadLedger(ctx, (ledger) =>
      currentPart(ctx.home.dir, ledger, 'person', name),
    );
    const rules = ruleItems(part.value.rules ?? '');
    if (ctx.json) {
      ctx.io.stdout(`${JSON.stringify({ person: name, rules })}\n`);
      return;
    }
    const lines =
      rules.length === 0
        ? [`${name} has no rules; add one with \`${COMMAND} rule add ${name} "<rule>"\``]
        : rules.map((rule, at) => `${at + 1}. ${rule}`);
    ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  },
};

const rmCommand: CommandSpec = {
  name: 'rm',
  summary: "remove one of a person's rules, by its number in `rule list`",
  needsHome: true,
  configure(command) {
    command.argument('<person>', 'the person').argument('<n>', "the rule's number");
  },
  async run(ctx, args) {
    const name = String(args[0]);
    const n = Number(args[1]);
    if (!Number.isInteger(n) || n < 1) {
      throw new UsageError(`"${String(args[1])}" isn't a rule's number`, {
        fix: `\`${COMMAND} rule list ${name}\` numbers them`,
      });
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
  summary: "add, list or remove a person's rules, one at a time",
  needsHome: true,
  subcommands: [addCommand, listCommand, rmCommand],
  run() {
    throw new UsageError('say what to do', {
      fix: `use \`${COMMAND} rule add <person> "<rule>"\`, \`${COMMAND} rule list <person>\` or \`${COMMAND} rule rm <person> <n>\``,
    });
  },
};
