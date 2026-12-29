// What a person that is on does by itself (P57): it looks around every so often (`--check-every`),
// after a command said there's something new when it has one (`--check-if`), or goes on finding work
// until its tokens for the day are used (`--find-work --budget`). Each time is a notice in its inbox,
// so it's its conversation's next turn like any other, and a `kept.checked` row says when it was.
// Nothing comes while it is busy, waits for its helpers, or has something else to do first.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { shortId } from '../cli/ids.js';
import { KEPT_EVENTS, type KeptRow, type Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { NO_PROMPT_ENV, allowedEnvironment, systemProgram } from '../proc/env.js';
import { runProgram } from '../proc/run.js';
import { projectFolder } from '../history/project.js';
import { dayStart, keptTokens, nextOwn } from '../runs/kept-own.js';
import { keptItems, keptOfTask, keptWait } from '../runs/kept.js';
import { restingTask } from '../runs/rest.js';
import { tokensText } from '../scorecard/tokens.js';
import type { Settings } from '../settings/settings.js';

/** How long a `--check-if` command may take. */
const COMMAND_MS = 60_000;
/** How much of what it printed goes along. */
const OUTPUT_CHARS = 2_000;

/** True when something else is there for it first, or it does something now. */
async function taken(ledger: Ledger, kept: KeptRow): Promise<boolean> {
  if ((await keptWait(ledger, kept)) || (await restingTask(ledger, kept))) return true;
  if ((await keptItems(ledger, kept)).length > 0) return true;
  for (const task of await ledger.tasksIn(['queued', 'waiting-quota'])) {
    if (task.owner === kept.agent && (await keptOfTask(ledger, task))?.id === kept.id) return true;
  }
  return false;
}

/** Runs a `--check-if` command in `cwd`: what it printed when it says there's something new. */
async function somethingNew(
  command: string,
  cwd: string,
  env: Record<string, string>,
): Promise<{ found: boolean; text: string }> {
  const windows = process.platform === 'win32';
  const dir = mkdtempSync(path.join(tmpdir(), `${COMMAND}-check-`));
  try {
    const script = path.join(dir, windows ? 'check.cmd' : 'check.sh');
    writeFileSync(script, windows ? `@echo off\r\n${command}\r\n` : `${command}\n`, 'utf8');
    const ran = await runProgram({
      program: windows ? (process.env['ComSpec'] ?? systemProgram('cmd.exe')) : '/bin/sh',
      args: windows ? ['/d', '/c', script] : [script],
      env,
      cwd,
      timeoutMs: COMMAND_MS,
    });
    const text = `${ran.stdout}${ran.stderr}`.trim().slice(-OUTPUT_CHARS);
    return { found: ran.code === 0 && !ran.timedOut && ran.error === undefined, text };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What it is told when it's time to look for work. */
function workText(kept: KeptRow, used: number, settings: Pick<Settings, 'on'>): string {
  const name = kept.agent.slice(kept.agent.indexOf(':') + 1);
  const goal = kept.goal === null ? undefined : shortId(kept.goal);
  const where = goal ? `goal ${goal}` : kept.project ? `project ${kept.project}` : 'your work';
  const place = goal ? ` --goal ${goal}` : kept.project ? ` --project ${kept.project}` : '';
  return [
    `Nothing waits for you, so look for the next useful piece of work in ${where}, by your rules and what was agreed here, and do that one piece. You're asked again when it's done.`,
    `Anything that changes the project's files, give yourself as a task: \`${COMMAND} assign ${name}${place} --task "<what>" --done-when "<how to tell>"\`, then end your turn; it's your next one.`,
    `If nothing is worth doing, do nothing and end your turn: you're asked again in ${Math.round(settings.on.lookAgainMs / 60_000)} minutes. Used today: ${tokensText(used)} of ${tokensText(kept.check?.budget ?? 0)} tokens.`,
  ].join('\n  ');
}

export interface OwnDeps {
  ledger: Ledger;
  settings: Settings;
  env: NodeJS.ProcessEnv;
  /** The kept conversations whose command runs now: it goes on beside the cycle. */
  asking: Set<string>;
  /** Called when a command beside the cycle ended. */
  done: () => void;
  log: (line: string) => void;
}

/** Tells each person that is on what it is due to do by itself; when the next one is due (ms). */
export async function ownChecks(deps: OwnDeps, now: number): Promise<{ nextAt?: number }> {
  const { ledger, settings } = deps;
  let nextAt: number | undefined;
  for (const kept of await ledger.kept()) {
    if (!kept.check || kept.state !== 'on' || deps.asking.has(kept.id)) continue;
    const next = await nextOwn(ledger, kept, settings, now);
    if (!next) continue;
    if (next.at > now) {
      nextAt = Math.min(nextAt ?? next.at, next.at);
      continue;
    }
    if (await taken(ledger, kept)) continue;
    const tell = async (found: boolean, text: string): Promise<void> => {
      await ledger.recordHarness(
        KEPT_EVENTS.checked,
        { kept: kept.id, agent: kept.agent, kind: next.kind, found, text },
        {
          project: kept.project,
          goal: kept.goal,
          ...(found ? { tell: kept.agent as `person:${string}` } : {}),
        },
      );
    };
    if (next.kind === 'work') {
      const used = await keptTokens(ledger, kept, dayStart(now).toISOString());
      await tell(true, workText(kept, used, settings));
      continue;
    }
    const what = `Time to look: ${kept.check.what ?? 'is there anything new for you to do?'} If there's nothing to do, just end your turn.`;
    const command = kept.check.if;
    if (command === undefined) {
      await tell(true, what);
      continue;
    }
    deps.asking.add(kept.id);
    const cwd =
      (kept.project ? await projectFolder(ledger, kept.project) : undefined) ?? process.cwd();
    void somethingNew(command, cwd, {
      ...NO_PROMPT_ENV,
      ...allowedEnvironment(settings.runs.baseEnvironment, deps.env),
    })
      .then(({ found, text }) =>
        tell(found, found && text ? `${what}\n  Its check printed:\n${text}` : found ? what : text),
      )
      .catch((error: unknown) =>
        deps.log(
          `the check of ${kept.agent} failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
      .finally(() => {
        deps.asking.delete(kept.id);
        deps.done();
      });
  }
  return nextAt === undefined ? {} : { nextAt };
}
