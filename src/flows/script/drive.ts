// What moves the runs of flow scripts on (P74), in the background helper. Whenever a call of a run
// has ended, its script is run again from the top in a process of its own (`replay.ts`), the finished
// calls answering from the ledger; what it asks for next is written down as steps, or the run ends or
// is held. Nothing about a run lives here: after a restart each running script is simply run once.
//
// Beside that it does what no agent does: starts a flow that is a part of another, joins copies, runs
// the check a run was started with, and wakes the flow's lead when its plan turns out wrong.
import { allowedCompanies } from '../../limits/companies.js';
import { readFileSync } from 'node:fs';
import type { Context } from '../../cli/context.js';
import { AppError } from '../../errors.js';
import { fullName } from '../../lanes/fallback.js';
import { readLanes } from '../../lanes/lanes-file.js';
import { readPickFacts } from '../../lanes/pick.js';
import {
  FLOW_EVENTS,
  type FlowRunRow,
  type Ledger,
  type ScriptCallRow,
  type ScriptState,
} from '../../ledger/ledger.js';
import { COMMAND } from '../../name.js';
import type { Settings } from '../../settings/settings.js';
import type { GitEnv } from '../../worktrees/git.js';
import { isGitRepo } from '../../worktrees/git.js';
import { nearest, nearestModel } from '../../files/nearest.js';
import { agentLanes, knownActors } from '../load.js';
import { actorProblem } from '../check.js';
import { parseFlow } from '../parse.js';
import { tellOnce, unreadPart } from '../run.js';
import {
  ANSWER_OUTPUT,
  DOUBT_OUTPUT,
  isDroppedWait,
  OWN_KINDS,
  PRINTED_OUTPUT,
  valueOf,
  type ScriptCall,
} from './calls.js';
import { checkScript } from './header.js';
import { leadBrief, readDecision } from './lead.js';
import { leftoverRuns, mergeCopies, noteCopy } from './merge.js';
import { flowFiles } from './parts.js';
import { replayScript } from './replay.js';
import { Turns } from './turns.js';
import { leadAmong, type Lead } from './who-leads.js';

export interface DriveDeps {
  ledger: Ledger;
  home: string;
  log: (line: string) => void;
  /** Something new to start or to look at. */
  poke: () => void;
  settings: () => Settings;
  git: () => GitEnv;
  /** Removes what an ended run kept: its conversations and copies. */
  clean: (run: string) => Promise<void>;
  /** Starts a flow as a part of a run's step. */
  start: (
    name: string,
    project: string | null,
    part: { parentEntry: string; startedBy: string; fromTask: string; input: string },
  ) => Promise<string>;
}

const short = (id: string): string => id.slice(-8);

/** What `load.ts` reads of a command's context: the colony's folder is all of it. */
const colony = (home: string): Context => ({ home: { dir: home } }) as Context;

/** After so many faults of ours in a row a run is held. */
const MOST_FAULTS = 5;

export class ScriptDriver {
  /** Where each run was when its script was last run. */
  private readonly seen = new Map<string, string>();
  private looked = false;
  /** How often in a row moving a run failed for a reason of ours. */
  private readonly faults = new Map<string, number>();
  /** The runs it has seen at work, until they are cleaned up after. */
  private readonly live = new Set<string>();
  private readonly busy = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: DriveDeps) {}

  /** Looks at every running script; each is moved on beside the caller, one step at a time. */
  async pass(): Promise<void> {
    const { ledger } = this.deps;
    // Those that ended while no helper ran, or with one that went down, are cleaned up after too.
    if (!this.looked) {
      this.looked = true;
      for (const id of await leftoverRuns(ledger, this.deps.home)) this.live.add(id);
    }
    // What a run kept for its next steps goes when it has ended, however it did.
    for (const id of this.live) {
      const run = await ledger.flowRun(id);
      if (run !== undefined && run.state !== 'ended') continue;
      this.live.delete(id);
      this.seen.delete(id);
      await this.deps.clean(id).catch((error: unknown) => {
        this.deps.log(`cleaning up after flow run ${short(id)} failed: ${String(error)}`);
      });
    }
    if (!(await ledger.scriptsLive())) return;
    // Under `stop --all` no script goes on: no call is entered, joined or started, no run ends.
    const hold = await ledger.holdActive();
    for (const run of await ledger.flowRuns({ state: 'running' })) {
      if (run.driver !== 'script') continue;
      this.live.add(run.id);
      if (hold !== undefined || this.busy.has(run.id)) continue;
      const mark = await this.mark(run);
      if (this.seen.get(run.id) === mark) continue;
      const work = this.move(run.id)
        .then((waits) => {
          // One that waits for its turn in the folder is looked at again at the next pass.
          if (waits) this.seen.delete(run.id);
          else this.seen.set(run.id, mark);
          return waits;
        })
        .then(
          () => {
            this.faults.delete(run.id);
          },
          async (error: unknown) => {
            // Tried again at the next passes; one that stays holds the run, so nothing hangs unsaid.
            const why = error instanceof Error ? error.message : String(error);
            const times = (this.faults.get(run.id) ?? 0) + 1;
            this.faults.set(run.id, times);
            this.seen.delete(run.id);
            this.deps.log(`script of flow run ${short(run.id)}: ${why}`);
            if (times < MOST_FAULTS) return;
            this.faults.delete(run.id);
            const now = await this.deps.ledger.scriptState(run.id);
            if (now) await this.hold(now, `${COMMAND} couldn't move it on: ${why}`);
          },
        )
        .catch((error: unknown) => {
          this.deps.log(`flow run ${short(run.id)} couldn't be held: ${String(error)}`);
        })
        .finally(() => {
          this.busy.delete(run.id);
          // One that failed or waits is looked at again at the next pass, not at once.
          if (this.seen.get(run.id) === mark) this.deps.poke();
        });
      this.busy.set(run.id, work);
    }
  }

  /** Waits for what it does now: a helper that stops leaves nothing half written. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.busy.values()]);
  }

  /** Changes whenever there is something new for the run's script or for this driver. */
  private async mark(run: FlowRunRow): Promise<string> {
    const state = await this.deps.ledger.scriptState(run.id);
    const answered = state!.calls.reduce((top, one) => Math.max(top, one.answeredSeq ?? 0), 0);
    // A call another process entered, or a go-on, is news too.
    const edits = state!.edits.at(-1)?.seq ?? 0;
    return [run.version, run.epoch, answered, edits, state!.calls.length].join(':');
  }

  /** One move of one run; true when something waits for its turn. */
  private async move(id: string): Promise<boolean> {
    this.waits = this.waits.filter((one) => one !== id);
    await this.moved(id);
    return this.waits.includes(id);
  }

  /** The projects whose folder copies are joined into right now. */
  private readonly joining = new Set<string>();

  /** The runs whose joining waits for a writer in the folder. */
  private waits: string[] = [];

  private async moved(id: string): Promise<void> {
    const { ledger } = this.deps;
    const state = await ledger.scriptState(id);
    if (!state || state.run.state !== 'running') return;
    const open = state.calls.filter((one) => one.answer === null);
    for (const one of open) {
      if (one.call.kind === 'flow') await this.startPart(state, one);
      if (one.call.kind === 'merge') await this.join(state, one);
    }
    // While the lead thinks, or its check runs, the script starts nothing new.
    if (open.some((one) => OWN_KINDS.has(one.call.kind))) return;
    // Which copy an agent worked in is noted once it ends, also when the plan changes right after.
    for (const one of state.calls) {
      if (one.answer !== null) await noteCopy(this.deps, state, one);
    }
    if (await this.decided(state)) return;
    if (await this.doubted(state)) return;

    const finished = state.calls
      .filter((one) => one.answer !== null && one.epoch === state.run.epoch)
      .filter((one) => !OWN_KINDS.has(one.call.kind) && !isDroppedWait(one))
      .sort((a, b) => a.answeredSeq! - b.answeredSeq!);
    const outputs = await ledger.flowOutputs(id);
    const result = (one: ScriptCallRow): unknown =>
      valueOf({
        call: one.call,
        step: one.step,
        answer: one.answer!,
        source: one.source ?? 'report',
        raw: one.raw,
        outputs: outputs
          .filter((output) => output.entry === one.entry)
          .map((output) =>
            output.kind === 'file' ? { ...output, value: textOf(output) } : output,
          ),
      });
    const before = state.calls
      .filter((one) => one.answer !== null && one.epoch < state.run.epoch)
      .filter((one) => !OWN_KINDS.has(one.call.kind) && !isDroppedWait(one))
      .sort((a, b) => a.answeredSeq! - b.answeredSeq!)
      .map((one) => ({ step: one.step, asked: one.call.text, value: result(one) }));
    const out = await replayScript({
      file: `${state.run.flow}.js`,
      source: state.source,
      input: state.run.input,
      finished: finished.map((one) => ({ id: one.call.id, step: one.step, value: result(one) })),
      before,
      parts: state.options.parts ?? [],
    });
    const was = { version: state.run.version, epoch: state.run.epoch };
    if (out.state === 'failed') {
      await ledger.scriptAdvance(id, was, { logs: out.logs });
      await this.broken(state, out.why ?? 'it failed');
      return;
    }
    const known = new Set(
      state.calls
        .filter((one) => one.epoch === state.run.epoch && !isDroppedWait(one))
        .map((one) => one.call.id),
    );
    const asked = out.calls as unknown as ScriptCall[];
    const fresh: ScriptCall[] = [];
    for (const call of asked) {
      if (known.has(call.id)) continue;
      const ready = await this.ready(state, call);
      if ('problem' in ready) {
        await this.broken(state, ready.problem);
        return;
      }
      fresh.push(ready.call);
    }
    // At work, but not wanted: another was first, or the script is done without it. One a repaired
    // script hasn't asked for yet goes on: it may still come to it.
    for (const one of open) {
      const lost = out.dropped.includes(one.call.id);
      if (one.epoch !== state.run.epoch || (!lost && out.state !== 'done')) continue;
      const why = lost ? 'another one was first' : 'the script ended without it';
      await ledger.scriptDrop(one.entry, why, was);
    }
    if (out.state === 'done') {
      if (await this.checked(state)) return;
      await this.end(state, out.value, out.logs);
      return;
    }
    const moved = await ledger.scriptAdvance(id, was, { calls: fresh, logs: out.logs });
    // What antctl does itself starts now, not at the next answer.
    if (moved && fresh.some((one) => one.kind === 'flow' || one.kind === 'merge')) {
      const now = await ledger.scriptState(id);
      for (const one of now?.calls ?? []) {
        if (one.answer !== null) continue;
        if (one.call.kind === 'flow') await this.startPart(now!, one);
        if (one.call.kind === 'merge') await this.join(now!, one);
      }
    }
  }

  /** The script is done and so is its check: the run ends with what it returned. */
  private async end(state: ScriptState, value: unknown, logs: readonly string[]): Promise<void> {
    const text = typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2);
    await this.deps.ledger.scriptAdvance(
      state.run.id,
      { version: state.run.version, epoch: state.run.epoch },
      { logs, end: { value: text } },
    );
  }

  /**
   * The check the run was started with, when the script is done (P74 phase 2): true while it runs or
   * when it failed. It belongs to the run, so no script and no lead can drop it.
   */
  private async checked(state: ScriptState): Promise<boolean> {
    const { check } = state.options;
    if (check === undefined) return false;
    // One that ran before the latest change of the plan, or before other work ended, says nothing now.
    const last = state.calls.filter((one) => one.call.kind === 'check').at(-1);
    const since = Math.max(
      state.edits.at(-1)?.seq ?? 0,
      ...state.calls
        .filter((one) => one.call.kind !== 'check' && one.call.kind !== 'lead')
        .map((one) => one.answeredSeq ?? 0),
    );
    if (last?.answer === 'pass' && last.seq > since) return false;
    if (last !== undefined && last.answer !== null && last.seq > since) {
      const said = last.raw.split(/\r?\n/).slice(-15).join('\n').trim();
      await this.broken(
        state,
        `the check it was started with failed (\`${check}\`)${said === '' ? '' : `:\n${said}`}`,
        true,
      );
      return true;
    }
    await this.own(state, 'check', check, {});
    return true;
  }

  /** Enters a call of the harness's own. */
  private async own(
    state: ScriptState,
    kind: 'lead' | 'check',
    text: string,
    more: Partial<ScriptCall>,
  ): Promise<void> {
    const n = state.calls.filter((one) => one.call.kind === kind).length + 1;
    await this.deps.ledger.scriptAdvance(
      state.run.id,
      { version: state.run.version, epoch: state.run.epoch },
      { calls: [{ id: `${kind}:${n}`, kind, label: kind, text, ...more }] },
    );
  }

  /** Held, with why; `check` says a repaired script isn't what is missing. */
  private async hold(state: ScriptState, why: string): Promise<void> {
    await this.deps.ledger.scriptAdvance(
      state.run.id,
      { version: state.run.version, epoch: state.run.epoch },
      { hold: why },
    );
    this.deps.log(`flow run ${short(state.run.id)} is held: ${why.split('\n')[0]}`);
  }

  /** The script can't go on: its lead repairs it when agents may change the plan, else it is held. */
  private async broken(state: ScriptState, why: string, check = false): Promise<void> {
    if (await this.wakeLead(state, why, check ? 'check' : 'broken')) return;
    const missing = state.options.mayChange === true ? await this.leadMissing(state) : undefined;
    await this.hold(state, missing === undefined ? why : `${why} (its lead ${missing})`);
  }

  /** A doubt an agent raised since the last decision: the lead looks at it. */
  private async doubted(state: ScriptState): Promise<boolean> {
    if (state.options.mayChange !== true) return false;
    const since = Math.max(
      state.edits
        .filter((one) => one.patch.goOn === undefined && one.patch.lead === undefined)
        .at(-1)?.seq ?? 0,
      ...state.calls.filter((one) => one.call.kind === 'lead').map((one) => one.seq),
      0,
    );
    // Raised while the lead thought about another one, it still counts; about an earlier plan it doesn't.
    const now = new Set(
      state.calls.filter((one) => one.epoch === state.run.epoch).map((one) => one.entry),
    );
    const doubts = state.outputs.filter(
      (one) => one.name === DOUBT_OUTPUT && one.seq > since && now.has(one.entry),
    );
    if (doubts.length === 0) return false;
    const stepOf = new Map(state.calls.map((one) => [one.entry, one.step]));
    const why = doubts
      .map((one) => `${stepOf.get(one.entry) ?? 'a step'}: ${one.value}`)
      .join('\n');
    return this.wakeLead(state, why, 'doubt');
  }

  /** How often the plan was changed so far, by its lead. */
  private changes(state: ScriptState): number {
    return state.edits.filter(
      (one) => typeof one.patch.lead === 'string' && one.patch.how !== undefined,
    ).length;
  }

  /** Wakes the flow's lead; false when nobody may change the plan, or it was changed often enough. */
  private async wakeLead(
    state: ScriptState,
    why: string,
    cause: 'doubt' | 'broken' | 'check',
  ): Promise<boolean> {
    if (state.options.mayChange !== true) return false;
    const most = this.deps.settings().flows.maxChanges;
    const left = most - this.changes(state);
    // Asked once more than it may change: a lead that only says "go on" doesn't wake for ever either.
    const asked = state.calls.filter((one) => one.call.kind === 'lead').length;
    if (left <= 0 || asked >= most * 2) return false;
    const lead = await this.leadOf(state);
    if (lead === undefined) return false;
    const outputs = await this.deps.ledger.flowOutputs(state.run.id);
    const gave = (one: ScriptCallRow): string => {
      if (one.answer !== 'done' && one.answer !== 'pass' && one.answer !== 'fail') {
        return `(${one.answer})`;
      }
      const text = outputs.filter((output) => output.entry === one.entry).at(-1)?.value ?? '';
      return one.answer === 'done' ? text : `${one.answer}: ${text}`;
    };
    await this.own(
      state,
      'lead',
      leadBrief({
        flow: state.run.flow,
        input: state.run.input,
        source: state.source,
        why,
        broken: cause !== 'doubt',
        done: state.calls
          .filter((one) => one.answer !== null)
          .map((one) => ({
            step: one.step,
            kind: one.call.kind,
            asked: one.call.text,
            gave: gave(one),
          })),
        open: state.calls
          .filter((one) => one.answer === null)
          .map((one) => ({ step: one.step, asked: one.call.text })),
        left: left - 1,
      }),
      { ...lead, tools: 'read', group: cause },
    );
    this.deps.log(`flow run ${short(state.run.id)}: ${lead.who} looks at its plan (${cause})`);
    return true;
  }

  /** What the lead decided, when that isn't done yet: true when the script isn't to be run now. */
  private async decided(state: ScriptState): Promise<boolean> {
    const { ledger } = this.deps;
    const lead = state.calls.filter((one) => one.call.kind === 'lead').at(-1);
    if (lead === undefined || lead.answer === null) return false;
    // Held and told to go on by you: the lead's word is over.
    if (state.edits.some((one) => one.patch.goOn !== undefined && one.seq > lead.answeredSeq!)) {
      return false;
    }
    const cause = lead.call.group;
    const said = state.edits.find((one) => one.patch.lead === lead.entry)?.patch;
    // Said to stop, and the helper went down before it was done: done now.
    if (said?.decision === 'stop') return this.stopped(state, String(said.why ?? ''), cause);
    if (said !== undefined) return false;
    const text = (await ledger.flowOutputs(state.run.id))
      .filter((one) => one.entry === lead.entry && one.name === ANSWER_OUTPUT)
      .at(-1)?.value;
    let decision = text === undefined ? { problem: 'it gave no answer' } : readDecision(text);
    if (!('problem' in decision) && decision.what === 'new script') {
      // Checked like a script started with `-f`: what can't work is put right before it runs.
      const known = await knownActors(colony(this.deps.home), ledger);
      const errors = checkScript(decision.script!, `${state.run.flow}.js`, known).filter(
        (one) => one.level === 'error',
      );
      if (errors.length > 0) {
        const named = errors.slice(0, 3).map((one) => {
          const line = one.line === undefined ? '' : `line ${one.line}: `;
          return `${line}${one.what} (${one.fix})`;
        });
        const more = errors.length - named.length;
        decision = {
          problem: `its script can't be run: ${named.join('; ')}${more > 0 ? `; and ${more} more` : ''}`,
        };
      }
    }
    if ('problem' in decision) {
      const { problem } = decision;
      await ledger.scriptDecided(state.run.id, { lead: lead.entry, problem });
      // One try to put it right, then you are asked.
      const again = state.calls.filter((one) => one.call.kind === 'lead').at(-2);
      const failedBefore =
        again !== undefined &&
        state.edits.some(
          (one) => one.patch.lead === again.entry && one.patch.problem !== undefined,
        );
      if (text !== undefined && !failedBefore) {
        await this.own(
          state,
          'lead',
          `${lead.call.text}\n\n# Your answer before\n${text.slice(0, 20_000)}\n\nI can't use it: ${problem}. Answer again, whole.`,
          {
            who: lead.call.who!,
            tools: 'read',
            ...(lead.call.fallback === undefined ? {} : { fallback: lead.call.fallback }),
            ...(cause === undefined ? {} : { group: cause }),
          },
        );
        return true;
      }
      if (cause === 'doubt') return false;
      const by = await this.saidBy(lead);
      await this.hold(state, `${by} couldn't repair it (${problem}); it broke: ${lastWhy(lead)}`);
      return true;
    }
    if (decision.what === 'go on') {
      await ledger.scriptDecided(state.run.id, {
        lead: lead.entry,
        decision: 'go on',
        why: decision.why,
      });
      if (cause === 'doubt') return false;
      await this.hold(state, `${lastWhy(lead)} (${await this.saidBy(lead)}: ${decision.why})`);
      return true;
    }
    const open = state.calls.filter((one) => one.answer === null);
    if (decision.what === 'stop') {
      await ledger.scriptDecided(state.run.id, {
        lead: lead.entry,
        decision: 'stop',
        why: decision.why,
      });
      return this.stopped(state, decision.why, cause);
    }
    const repair = cause !== 'doubt';
    if (!repair) {
      // Whoever is at work is let finish or stopped first; a question to you goes either way.
      for (const one of open) {
        if (decision.open === 'stop' || one.call.kind === 'ask' || one.call.kind === 'wait') {
          await ledger.scriptDrop(one.entry, 'the plan of the flow was changed');
        }
      }
      const still = (await ledger.scriptState(state.run.id))!.calls.filter(
        (one) => one.answer === null,
      );
      if (still.length > 0) return true;
    }
    await ledger.changeScript(
      state.run.id,
      {
        source: decision.script!,
        how: repair ? 'repair' : 'goOn',
        why: decision.why,
        lead: lead.entry,
      },
      lead.call.who!,
    );
    const did = repair ? 'repaired its script' : 'changed its plan';
    await this.tell(
      state,
      `${await this.saidBy(lead)} ${did}: ${decision.why === '' ? lastWhy(lead) : decision.why}`,
    );
    return true;
  }

  /** Ends a run its lead stopped. */
  private async stopped(
    state: ScriptState,
    why: string,
    cause: string | undefined,
  ): Promise<boolean> {
    const lead = state.calls.filter((one) => one.call.kind === 'lead').at(-1)!;
    const by = await this.saidBy(lead);
    // The check is what the owner asked for: only they can let the run end without it.
    if (cause === 'check') {
      await this.hold(state, `${lastWhy(lead)} (${by}: ${why})`);
      return true;
    }
    const { ledger } = this.deps;
    for (const one of state.calls.filter((call) => call.answer === null)) {
      await ledger.scriptDrop(one.entry, 'the flow was stopped by its lead');
    }
    await ledger.scriptAdvance(
      state.run.id,
      { version: state.run.version, epoch: state.run.epoch },
      { end: { value: `Stopped by its lead: ${why}`, why: 'stopped by its lead' } },
    );
    await this.tell(state, `${by} stopped it: ${why}`);
    return true;
  }

  /** One line for you, afterwards. */
  private async tell(state: ScriptState, what: string): Promise<void> {
    const line = `flow ${state.run.flow} (${short(state.run.id)}): ${what}; \`${COMMAND} flow show ${short(state.run.id)}\` has the rest`;
    this.deps.log(line);
    await this.deps.ledger.recordHarness(
      FLOW_EVENTS.told,
      { flow: state.run.flow, run: state.run.id, why: line },
      { project: state.run.project, tell: 'you', kind: 'notice', goal: state.run.goal },
    );
  }

  /** What is wrong with the lead you named, when nobody of that name is there. */
  private async leadMissing(state: ScriptState): Promise<string | undefined> {
    const named = state.options.lead ?? this.deps.settings().flows.lead;
    if (named === undefined) return undefined;
    const known = await knownActors(colony(this.deps.home), this.deps.ledger);
    return actorProblem(named, known)?.what;
  }

  /**
   * Who leads a run, and who may take over: the one named, else the person that started it, both with
   * their own fallbacks. Else only a model the script itself names, with its other models as the only
   * ones that may take over: a repair is paid work, so no model the owner didn't choose does it.
   * Undefined when nobody is ready.
   */
  private async leadOf(state: ScriptState): Promise<Lead | undefined> {
    const named = state.options.lead ?? this.deps.settings().flows.lead;
    // One that isn't there can't be asked: the run is held with that as the reason.
    if (named !== undefined) {
      return (await this.leadMissing(state)) === undefined ? { who: named } : undefined;
    }
    if (state.run.startedBy.startsWith('person:')) return { who: state.run.startedBy };
    const { ledger, home } = this.deps;
    const session = (await ledger.flowHangs()).get(state.run.id)?.session;
    return leadAmong({
      source: state.source,
      calls: state.calls.map((one) => one.call),
      facts: await readPickFacts(ledger, home),
      runsOn: await agentLanes(colony(home), ledger),
      allowed:
        state.run.project === null ? undefined : await allowedCompanies(ledger, state.run.project),
      tool: session === undefined ? undefined : (await ledger.session(session))?.tool,
    });
  }

  /**
   * Who decided, as you are told it: the model the lead's last run was on, which may have taken over
   * from the one asked, and with it the person or process when one led.
   */
  private async saidBy(lead: ScriptCallRow): Promise<string> {
    const { ledger } = this.deps;
    const model = (await ledger.runs(lead.task)).at(-1)?.lane;
    const owner = (await ledger.task(lead.task))?.owner;
    if (owner && !owner.startsWith('bare:')) {
      return model === undefined ? owner : `${owner} (${model})`;
    }
    return model ?? lead.call.who!;
  }

  /** A call as it can be entered: a part read from its flow's file, whoever it names known. */
  private async ready(
    state: ScriptState,
    call: ScriptCall,
  ): Promise<{ call: ScriptCall } | { problem: string }> {
    const { ledger, home } = this.deps;
    if (call.kind === 'part') {
      const part = this.partOf(call);
      if ('call' in part && part.call.step !== undefined) {
        const [flow, step] = part.call.text.split('/');
        const why = unreadPart(flow!, step!, part.call.step);
        if (why !== undefined) await tellOnce(ledger, state.run, 'unread-time', why);
      }
      return part;
    }
    if (call.who !== undefined) {
      const name = call.who.replace(/^(person|process):/, '');
      const { file } = await readLanes(home);
      const lanes = Object.keys(file.lanes);
      // The check takes a short form of a model's name too, so the call goes on with the full one.
      const full = call.who.includes('/') ? fullName(file, name) : name;
      const agents = (await ledger.agents()).filter((one) => one.retiredAt === null);
      if (
        call.who.includes('/') ? !lanes.includes(full) : !agents.some((one) => one.name === name)
      ) {
        const near = call.who.includes('/')
          ? nearestModel(name, lanes)
          : nearest(
              name,
              agents.map((one) => one.name),
            );
        return {
          problem: `there's no ${call.who.includes('/') ? 'model' : 'person or process'} "${call.who}"${near === undefined ? '' : `; did you mean "${near}"?`} (${call.label})`,
        };
      }
      if (full !== name) call = { ...call, who: full };
    }
    if (call.copy === true || call.in !== undefined || call.kind === 'merge') {
      const folder =
        state.run.project === null ? undefined : (await ledger.project(state.run.project))?.path;
      if (!folder || !(await isGitRepo(this.deps.git(), folder))) {
        return { problem: `${call.label}: a copy needs a folder with git, and this one has none` };
      }
    }
    return { call };
  }

  /** `flow` or `flow/step`, as the file has it now. */
  private partOf(call: ScriptCall): { call: ScriptCall } | { problem: string } {
    const [flow, step] = call.text.split('/', 2);
    const files = flowFiles(this.deps.home);
    const found = files.find((one) => one.name === flow);
    if (found === undefined) {
      const near = nearest(
        flow!,
        files.map((one) => one.name),
      );
      return {
        problem: `there's no flow "${flow}" to take ${call.text} from${near === undefined ? '' : `; did you mean "${near}"?`}`,
      };
    }
    if (step === undefined) {
      return call.in === undefined
        ? { call: { ...call, kind: 'flow' } }
        : {
            problem: `${call.text}: a whole flow works in the folder, not in a copy; a step of it can`,
          };
    }
    if (found.form === 'script') {
      return { problem: `${flow} is a script: it is a part as a whole, part('${flow}', …)` };
    }
    const parsed = parseFlow(readFileSync(found.file, 'utf8'), found.file);
    const one = parsed.steps.find((each) => each.id === step);
    if (one === undefined) {
      return {
        problem: `flow ${flow} has no step "${step}"; its steps are ${parsed.steps.map((each) => each.id).join(', ')}`,
      };
    }
    return { call: { ...call, step: one.raw } };
  }

  /** A flow that is a part: its run is started once, and its end is the step's answer. */
  private async startPart(state: ScriptState, one: ScriptCallRow): Promise<void> {
    const { ledger, log } = this.deps;
    if ((await ledger.flowRuns()).some((run) => run.parentEntry === one.entry)) return;
    const { input, ...rest } = one.call.inputs ?? {};
    const more = Object.entries(rest).map(([name, text]) => `## ${name}\n${text}`);
    try {
      const run = await this.deps.start(one.call.text, state.run.project, {
        parentEntry: one.entry,
        startedBy: state.run.startedBy,
        fromTask: one.task,
        input: [input ?? '', ...more].filter((part) => part !== '').join('\n\n'),
      });
      log(`flow run ${short(state.run.id)} started ${one.call.text} as a part: ${short(run)}`);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      await ledger.scriptSettle(one.entry, 'error', [], `it didn't start: ${error.message}`);
    }
  }

  /** Joins the copies a `merge` names, once nobody of the flow writes in the folder; new writers wait. */
  private async join(state: ScriptState, one: ScriptCallRow): Promise<void> {
    try {
      const turns = await Turns.read(this.deps.ledger);
      const place = state.run.project ?? '';
      if (
        this.joining.has(place) ||
        turns.writerIn(state.run.project) !== undefined ||
        turns.usesCopy(state.run.id, one.call.copies ?? [])
      ) {
        this.waits.push(state.run.id);
        return;
      }
      this.joining.add(place);
      let value: Awaited<ReturnType<typeof mergeCopies>>;
      try {
        value = await mergeCopies(this.deps, state, one.call.copies ?? []);
      } finally {
        this.joining.delete(place);
      }
      if (value === undefined) {
        this.waits.push(state.run.id);
        return;
      }
      await this.deps.ledger.scriptSettle(one.entry, 'done', [
        { name: ANSWER_OUTPUT, kind: 'text', value: JSON.stringify(value) },
      ]);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      await this.deps.ledger.scriptSettle(one.entry, 'error', [], error.message);
    }
  }
}

/** The most a script gets of one output that is kept as a file: its end, which says how it went. */
const MOST_BYTES = 1024 * 1024;

/** An output kept as a file, as the text a script gets; its path when it isn't there or isn't text. */
function textOf(output: { name: string; value: string }): string {
  // What a command printed is text; a file an agent made is named, for another agent to open.
  if (output.name !== PRINTED_OUTPUT) return output.value;
  try {
    const bytes = readFileSync(output.value);
    return bytes.subarray(Math.max(0, bytes.length - MOST_BYTES)).toString('utf8');
  } catch {
    return output.value;
  }
}

/** What the lead was woken for, from its brief. */
function lastWhy(lead: ScriptCallRow): string {
  const match = /^# (?:What went wrong|The doubt)\n([\s\S]*?)\n\n# /m.exec(lead.call.text);
  return (match?.[1] ?? 'its plan').split('\n')[0]!;
}
