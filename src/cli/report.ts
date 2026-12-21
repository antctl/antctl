// `antctl report` (ADR-0025, FR-10.11–FR-10.14): an agent hands in its run's report, five fields
// as options. The fields are checked at once, every problem named, so the agent fixes them in the
// same turn. The report goes to the pipe serving the run (ANTCTL_PIPE, ADR-0012), which checks it
// again, hides secrets and stores it against the calling run, whatever task the agent names. A call
// without a token from inside a run's process tree is the run's (P05 point 0.3): it goes to the pipe
// recorded on the run's start, with the run's id and this process's pid, and the serving process
// checks the tree itself. From outside every run, a `desk` included, it's refused.
import { Option } from 'commander';
import { RefusedError, UsageError } from '../errors.js';
import { homeIsSetUp, ledgerFile } from '../home/home.js';
import { openLedger } from '../ledger/ledger.js';
import { COMMAND, PIPE_ENV } from '../name.js';
import { sendToPipe } from '../pipe/client.js';
import { PIPE_INTERFACE, type ReportRequest } from '../pipe/protocol.js';
import { REPORT_USAGE, STATUSES, checkReport, type ReportFields } from '../reports/report.js';
import type { CommandSpec, Context } from './context.js';

const FIELDS = ['status', 'summary', 'outputs', 'unsure', 'next', 'answer', 'ask'] as const;

/** The options beyond the five fields (ADR-0025 point 5), by their field name. */
const EXTRAS = [
  ['waitsFor', 'waits_for'],
  ['to', 'to'],
] as const;

/** Every problem in one line, and the whole call to run again. */
function invalid(problems: string[]): UsageError {
  return new UsageError(`the report isn't valid: ${problems.join('; ')}`, {
    fix: `fix ${problems.length > 1 ? 'them' : 'it'} and run again: ${REPORT_USAGE}`,
  });
}

/** The run whose process tree this call without a token comes from, with its pipe; else refused. */
async function callingRun(ctx: Context): Promise<{ id: string; pipe: string }> {
  const noRun = new RefusedError(
    `\`${COMMAND} report\` hands in a run's report, and this call comes from outside every run`,
    { fix: 'only an agent on a run reports' },
  );
  if (!homeIsSetUp(ctx.home.dir)) throw noRun;
  const ledger = await openLedger(ledgerFile(ctx.home.dir), {
    caller: ctx.caller(),
    processChain: ctx.io.processChain,
  });
  try {
    const caller = ledger.verifiedCaller;
    if (caller.kind !== 'run') throw noRun;
    const pipe = (await ledger.run(caller.run))?.pipe;
    if (!pipe) {
      throw new RefusedError(`nothing serves run ${caller.run}'s calls: it has no pipe`, {
        fix: `run \`${COMMAND} report\` from the run's own shell`,
      });
    }
    return { id: caller.run, pipe };
  } finally {
    await ledger.close();
  }
}

export const reportCommand: CommandSpec = {
  name: 'report',
  summary:
    "agent: hand in this run's report (STATUS, SUMMARY, OUTPUTS, UNSURE, NEXT; or --answer for a flow step)",
  needsHome: false,
  configure(command) {
    command
      .option('--status <status>', STATUSES.join(', '))
      .option('--summary <text>', 'what was done, in a few lines')
      .option('--outputs <outputs>', 'typed outputs, e.g. "file notes.md; url https://…", or none')
      .option('--unsure <text>', "anything you weren't sure about, or none")
      .option('--next <text>', 'what should happen next, and who should do it, or none')
      .option(
        '--waits-for <what>',
        'with blocked: task <id>, request <id>, message <person|you>, or time <ISO time|+<n>m|h|d>',
      )
      .option('--to <person|you>', 'with needs-decision: who decides (its assigner by default)')
      .option(
        '--answer <answer>',
        "a flow step's answer (with --summary, --outputs name=path, --unsure, --ask); it replaces STATUS, NEXT",
      )
      .option(
        '--ask <question>',
        'with --answer needs-decision: "<you, a person or a session> | <the question>"',
      )
      // A task named here is ignored: a report always goes to the calling run's own task.
      .addOption(new Option('--task <id>').hideHelp());
  },
  async run(ctx, _args, options) {
    const caller = ctx.caller();
    const fields: ReportFields = {};
    for (const name of FIELDS) {
      if (typeof options[name] === 'string') fields[name] = options[name];
    }
    for (const [option, name] of EXTRAS) {
      if (typeof options[option] === 'string') fields[name] = options[option];
    }
    const checked = checkReport(fields);
    if (!checked.ok) throw invalid(checked.problems);
    let address: string | undefined;
    let request: ReportRequest;
    if (caller.kind === 'token') {
      address = ctx.io.env[PIPE_ENV];
      if (!address) {
        throw new RefusedError(`nothing serves this run's calls: ${PIPE_ENV} isn't set`, {
          fix: `run \`${COMMAND} report\` from the run's own shell`,
        });
      }
      request = { v: PIPE_INTERFACE, type: 'report', token: caller.token, fields };
    } else {
      const run = await callingRun(ctx);
      address = run.pipe;
      request = { v: PIPE_INTERFACE, type: 'report', run: run.id, pid: process.pid, fields };
    }
    const reply = await sendToPipe(address, request);
    if (!reply.ok) {
      if (reply.problems) throw invalid(reply.problems);
      throw new RefusedError(reply.refused);
    }
    if (typeof options.task === 'string' && options.task !== reply.task) {
      ctx.io.stderr(
        `note: --task ${options.task} is ignored; a report goes to your run's own task (${reply.task})\n`,
      );
    }
    ctx.io.stdout(
      `recorded your report (${reply.status}) for task ${reply.task}; your run ends with this turn, so stop here\n`,
    );
  },
};
