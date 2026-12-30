// What another script of a running flow does to its steps, going by what both say as written: which
// were added, dropped or reworded. A step the run had done already isn't a dropped one. Pure.
import type { ScriptCall } from './calls.js';
import { stepsIn, type WrittenStep } from './static.js';

/** The steps two scripts differ in, each by its label or the start of its text. */
export interface PlanChange {
  /** False when a script can't be read: then only that it changed is known. */
  read: boolean;
  added: string[];
  dropped: string[];
  /** Those of `dropped` that review or check something. */
  droppedChecks: string[];
  reworded: string[];
  /** Left out of the new script after they were done. */
  done: string[];
}

/** As much of a step's text names it, and as much an unlabelled one is known by. */
const START = 40;
const KNOWN_BY = 20;
/** As many names a line gives of each kind. */
const MOST = 4;

/** A step's text without the quote it starts with: its first line. */
function opening(step: WrittenStep): string {
  const text = step.text ?? step.code.replace(/^['"`]/, '');
  return text
    .trim()
    .split(/\r?\n|\\n/)[0]!
    .replace(/['"`]$/, '');
}

function nameOf(step: WrittenStep): string {
  if (step.label !== undefined) return step.label.replace(/^['"`]|['"`]$/g, '');
  if (step.call === 'merge') return 'merge';
  const text = opening(step);
  return text.length <= START ? text : `${text.slice(0, START - 1)}…`;
}

/** What two steps of one script and the other are matched by. */
const keyOf = (step: WrittenStep): string =>
  `${step.call}:${step.label ?? opening(step).slice(0, KNOWN_BY)}`;

const checks = (step: WrittenStep): boolean =>
  step.review || step.call === 'cmd' || /review|check|verif|\btests?\b/i.test(nameOf(step));

const worded = (step: WrittenStep): string => step.code.replace(/\s+/g, ' ');

/** Whether `said` can be what `written` stands for; a part only known at run time can be anything. */
function fits(written: string, said: string, clean: (text: string) => string): boolean {
  const literal = /^(['"`])([\s\S]*)\1$/.exec(written);
  const text = literal === null ? written : literal[2]!;
  const parts = text.split(/\$\{[^}]*\}/).map((part) => clean(part));
  const pattern = parts
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[\\s\\S]*');
  return new RegExp(`^${pattern}$`).test(said);
}

/** Whether a finished call of the run is one this step made. */
function made(step: WrittenStep, call: ScriptCall): boolean {
  const kind = step.call === 'open' ? 'say' : step.call;
  if (call.kind !== kind) return false;
  if (step.label !== undefined) {
    // As the step's name is made of it (`labelOf`).
    return fits(step.label, call.label, (text) =>
      text.replace(/\s+/g, '-').replace(/[^\p{L}\p{N}._-]/gu, ''),
    );
  }
  if (step.call === 'merge') return true;
  const said = step.call === 'open' ? (call.who ?? '') : call.text;
  if (step.text !== undefined) return said.startsWith(step.text);
  const start = /^(['"`])((?:(?!\1|\$\{|\\)[\s\S])*)/.exec(step.code);
  return start === null || said.startsWith(start[2]!);
}

/** What `now` does to the steps of `was`; `done` are the run's calls that ran to an end. */
export function planChange(was: string, now: string, done: readonly ScriptCall[]): PlanChange {
  const out: PlanChange = {
    read: false,
    added: [],
    dropped: [],
    droppedChecks: [],
    reworded: [],
    done: [],
  };
  const before = stepsIn(was);
  const after = stepsIn(now);
  if (before === undefined || after === undefined) return out;
  out.read = true;
  const left = [...after];
  const take = (found: number): WrittenStep | undefined =>
    found < 0 ? undefined : left.splice(found, 1)[0];
  // Those worded the same first, so a new one of the same name doesn't take an old one's place.
  const open = before.filter(
    (step) =>
      take(left.findIndex((one) => keyOf(one) === keyOf(step) && worded(one) === worded(step))) ===
      undefined,
  );
  const gone: WrittenStep[] = [];
  for (const step of open) {
    if (take(left.findIndex((one) => keyOf(one) === keyOf(step))) === undefined) gone.push(step);
    else out.reworded.push(nameOf(step));
  }
  for (const step of gone.sort((a, b) => Number(checks(b)) - Number(checks(a)))) {
    if (done.some((call) => made(step, call))) out.done.push(nameOf(step));
    else {
      out.dropped.push(nameOf(step));
      if (checks(step)) out.droppedChecks.push(nameOf(step));
    }
  }
  out.added = left.map(nameOf);
  return out;
}

const listed = (names: readonly string[]): string =>
  `${names
    .slice(0, MOST)
    .map((name) => `'${name}'`)
    .join(', ')}${names.length > MOST ? ` and ${names.length - MOST} more` : ''}`;

/** The change in a few words, dropped reviews and checks first. */
export function changeText(change: PlanChange): string {
  if (!change.read) return 'the script changed';
  const checked = change.droppedChecks;
  const other = change.dropped.filter((name) => !checked.includes(name));
  const said = [
    ...(checked.length > 0 ? [`dropped a review or check: ${listed(checked)}`] : []),
    ...(other.length > 0 ? [`dropped ${listed(other)}`] : []),
    ...(change.added.length > 0 ? [`added ${listed(change.added)}`] : []),
    ...(change.reworded.length > 0 ? [`reworded ${listed(change.reworded)}`] : []),
  ];
  return said.length > 0 ? said.join('; ') : 'no step added, dropped or reworded';
}
