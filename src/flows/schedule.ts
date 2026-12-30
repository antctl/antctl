// Flows that start by themselves (P63): `when = { schedule = "0 7 * * 1-5", project = "shop" }` in a
// flow's file. The daemon starts one when its time has come, as `flow start` would: a time missed
// while the daemon was off or the fleet held starts it once, and while the run its schedule started
// still goes on, the next one waits. A schedule counts from when the daemon first sees it, so saving
// a flow never starts it at once. What it counts from is bookkeeping; the runs are history.
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { FLOWS_FOLDER } from '../agents/files.js';
import { nextTime } from '../agents/schedule.js';
import { AppError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { FLOW_EVENTS, type Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { parseFlow } from './parse.js';
import { flowSchedule, type FlowSchedule } from './when.js';

/** The schedule in a flow's file. A script says it at its top: `// starts: 0 7 * * 1-5 in shop` (P74). */
async function scheduleIn(file: string, text: string): Promise<FlowSchedule | undefined> {
  if (!file.endsWith('.js')) return flowSchedule(parseFlow(text, file).flow['when']);
  // Reading a script brings the whole check of flows with it, so only when there is one.
  const { headerOf } = await import('./script/header.js');
  return flowSchedule(headerOf(text).header.starts);
}

/** What a flow's schedule counts from, and what it did last. */
interface Kept {
  /** The schedule and project it holds for: another one counts from anew. */
  key: string;
  from: string;
  /** The last run it started. */
  run?: string;
  /** Why its last start failed, told once. */
  problem?: string;
}

const cursorOf = (name: string): string => `flow.when:${name}`;
const keyOf = (one: FlowSchedule): string => `${one.schedule}\n${one.project ?? ''}`;

async function kept(ledger: Ledger, name: string): Promise<Kept | undefined> {
  try {
    return JSON.parse((await ledger.cursor(cursorOf(name))) ?? '') as Kept;
  } catch {
    return undefined;
  }
}

/** When a scheduled flow starts next; `due` when that time has passed and the daemon will start it. */
export async function nextFlowStart(
  ledger: Ledger,
  name: string,
  one: FlowSchedule,
  now = Date.now(),
): Promise<{ at: string; due: boolean } | undefined> {
  const state = await kept(ledger, name);
  const from = state?.key === keyOf(one) ? new Date(state.from) : new Date(now);
  const at = nextTime(one.schedule, from);
  return at ? { at: at.toISOString(), due: at.getTime() <= now } : undefined;
}

export interface ScheduleDeps {
  /** The ledger as the harness. */
  ledger: Ledger;
  home: string;
  log: (line: string) => void;
  /** Starts a flow as `flow start` does, for you; its run's id. */
  start: (name: string, project: string | null) => Promise<string>;
}

/** Starts the flows whose time has come; when the next one's comes. */
export async function startScheduledFlows(
  deps: ScheduleDeps,
  now: number,
): Promise<{ nextAt?: number }> {
  const { ledger, home, log } = deps;
  const folder = path.join(home, FLOWS_FOLDER);
  if (!existsSync(folder) || (await ledger.holdActive())) return {};
  let nextAt: number | undefined;
  for (const file of readdirSync(folder)) {
    if (!/\.(toml|js)$/.test(file) || file.startsWith('.')) continue;
    const name = file.replace(/\.(toml|js)$/, '');
    let text: string;
    try {
      text = await readTextFile(path.join(folder, file));
    } catch (error) {
      // One that can't be read keeps none of the others from starting; its own schedule stays.
      const problem = error instanceof Error ? error.message : String(error);
      const state = await kept(ledger, name);
      if (problem === state?.problem) continue;
      const from = new Date(now).toISOString();
      await ledger.setCursor(cursorOf(name), JSON.stringify({ key: '', from, ...state, problem }));
      log(`flow ${name} can't be read: ${problem}`);
      // Gone since the folder was listed, or held open for a moment: nothing to tell.
      if (error instanceof AppError && existsSync(path.join(folder, file))) {
        await ledger.recordHarness(
          FLOW_EVENTS.notStarted,
          { flow: name, why: `flow ${name} can't be read, so no schedule starts it: ${problem}` },
          { project: null, tell: 'you', kind: 'alert' },
        );
      }
      continue;
    }
    const one = await scheduleIn(file, text);
    if (!one) continue;
    const keep = async (state: Omit<Kept, 'key'>): Promise<void> =>
      ledger.setCursor(cursorOf(name), JSON.stringify({ key: keyOf(one), ...state }));
    let state = await kept(ledger, name);
    if (state?.key !== keyOf(one)) {
      state = { key: keyOf(one), from: new Date(now).toISOString() };
      await keep(state);
    }
    const due = nextTime(one.schedule, new Date(state.from));
    if (due && due.getTime() <= now) {
      const last = state.run === undefined ? undefined : await ledger.flowRun(state.run);
      // The run its schedule started before goes on: this time comes once that has ended.
      if (last === undefined || last.state === 'ended') {
        const from = new Date(now).toISOString();
        try {
          const run = await deps.start(name, one.project);
          await keep({ from, run });
          log(`started flow ${name} by its schedule (${one.schedule}), due ${due.toISOString()}`);
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          const problem = error.message;
          await keep({ from, problem });
          log(`flow ${name} didn't start by its schedule: ${problem}`);
          if (problem !== state.problem) {
            await ledger.recordHarness(
              FLOW_EVENTS.notStarted,
              {
                flow: name,
                why: `flow ${name} didn't start by its schedule (${one.schedule}): ${problem}; \`${COMMAND} flow check ${name}\` says more`,
              },
              { project: null, tell: 'you', kind: 'alert' },
            );
          }
        }
      }
    }
    const coming = nextTime(one.schedule, new Date(now))?.getTime();
    if (coming !== undefined) nextAt = Math.min(nextAt ?? Infinity, coming);
  }
  return nextAt === undefined ? {} : { nextAt };
}

/** The flow whose schedule comes first, for `status`; a file that can't be read is left out. */
export async function nextScheduledFlow(
  ledger: Ledger,
  home: string,
  now = Date.now(),
): Promise<{ name: string; at: string; due: boolean } | undefined> {
  const folder = path.join(home, FLOWS_FOLDER);
  if (!existsSync(folder)) return undefined;
  let first: { name: string; at: string; due: boolean } | undefined;
  for (const file of readdirSync(folder)) {
    if (!/\.(toml|js)$/.test(file) || file.startsWith('.')) continue;
    const name = file.replace(/\.(toml|js)$/, '');
    try {
      const text = await readTextFile(path.join(folder, file));
      const one = await scheduleIn(file, text);
      const next = one ? await nextFlowStart(ledger, name, one, now) : undefined;
      if (next && (!first || next.at < first.at)) first = { name, ...next };
    } catch {
      // `doctor` and `flow check` say what is wrong with it.
    }
  }
  return first;
}
