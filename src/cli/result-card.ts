// The first lines of a task's result: who did it, what changed, what was checked, whether it is in
// your folder and how to take it back. A pure function of the result, so `wait`, `task` and the
// daemon's wait print the same.
import path from 'node:path';
import { clashWords, fixCommands } from '../merge/state.js';
import { COMMAND } from '../name.js';
import type { Checked } from '../reports/checked.js';
import type { CheckBefore } from '../runs/check-before.js';
import { tokensText } from '../scorecard/tokens.js';
import { shortId } from './ids.js';
import type { TaskResult } from './task-result.js';

const WIDTH = 80;
/** Labels are padded to this; a value that wraps goes on in the same column. */
const COLUMN = 10;
const MOST_CHANGED = 12;
const MOST_OUTSIDE = 5;

/** `words` on lines no longer than `width`; a word longer than that stands alone, never cut. */
function pack(words: readonly string[], width: number): string[] {
  const lines: string[] = [];
  for (const word of words) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + 1 + word.length <= width) {
      lines[lines.length - 1] = `${last} ${word}`;
    } else lines.push(word);
  }
  return lines;
}

const wordsOf = (text: string): string[] => text.split(/\s+/).filter((one) => one !== '');

/** A label and its value, given as words that stay whole. */
function row(label: string, words: readonly string[], width: number): string[] {
  return pack(words, width - COLUMN).map(
    (line, at) => `${(at === 0 ? label : '').padEnd(COLUMN)}${line}`,
  );
}

/** Words of a sentence with a command at its end, which stays on one line. */
const withCommand = (text: string, command: string, after = ''): string[] => [
  ...wordsOf(text),
  command,
  ...wordsOf(after),
];

function firstLines(result: TaskResult, width: number): string[] {
  const model = result.by;
  const on = (words: string): string => (model ? `${words} on ${model}` : words);
  const dot = (words: string): string => (model ? `${words} · ${model}` : words);
  let text: string;
  switch (result.state) {
    case 'done':
      text = model ? `done by ${model}` : 'done';
      if (result.insteadOf !== null && result.because !== null) {
        text += `, because ${result.because}`;
      }
      break;
    case 'failed':
      text = model ? `failed on ${model}` : 'failed, it never started';
      break;
    case 'dropped':
    case 'cancelled':
      text = model
        ? `${result.state} after a run on ${model}`
        : `${result.state}, it never started`;
      break;
    case 'awaiting-assigner':
      text = on('stopped short');
      break;
    case 'waiting-decision':
      text = dot(result.outcome === 'needs-you' ? 'asks you' : 'asked a question');
      break;
    case 'blocked':
      text =
        result.outcome === 'working'
          ? dot('waits')
          : result.blockedForAnswer
            ? dot('waits for an answer')
            : on('stopped short');
      break;
    case 'in-review':
      text = dot('waits for a review');
      break;
    case 'running':
      text = on('working');
      break;
    case 'queued':
      text = 'not started yet';
      break;
    case 'waiting-quota':
      text = result.lift ? 'waits: capped by you' : 'waits for quota';
      break;
    default:
      text = dot(result.state);
  }
  // The tokens stay on one line with their dot.
  const tokens = result.cost.count > 0 ? [`· ${tokensText(result.cost.count)} tokens`] : [];
  const out = pack([...wordsOf(text), ...tokens], width).map((line, at) =>
    at === 0 ? line : `${' '.repeat(COLUMN)}${line}`,
  );
  if (result.lift) out.push(...row('lift it', [result.lift], width));
  return out;
}

/** The files it left in its own outputs folder, which is not in the project. */
function madeLines(result: TaskResult, width: number): string[] {
  const at = result.where.find((one) => one.kind === 'outputs');
  const files = at?.files ?? [];
  if (!at || files.length === 0) return [];
  const text =
    files.length === 1 ? path.join(at.path, files[0]!) : `${files.length} files in ${at.path}`;
  return row('made', [text], width);
}

function changedLines(result: TaskResult, width: number): string[] {
  if (result.changed.length === 0) {
    if (madeLines(result, width).length > 0) return [];
    return result.state === 'done' && result.mayEdit ? row('changed', ['nothing'], width) : [];
  }
  const shown = result.changed.slice(0, MOST_CHANGED);
  const names = shown.map(
    (file, at) =>
      `${file.path}${file.maybe ? ' (maybe not by this job)' : ''}${at < shown.length - 1 ? ',' : ''}`,
  );
  const out = row('changed', names, width);
  const more = result.changed.length - shown.length;
  if (more > 0) {
    out.push(
      ...row(
        '',
        withCommand(`and ${more} more:`, `${COMMAND} diff ${shortId(result.task)}`),
        width,
      ),
    );
  }
  return out;
}

function outsideLines(result: TaskResult): string[] {
  const out = result.outside.slice(0, MOST_OUTSIDE).map((file) => `outside the project: ${file}`);
  const more = result.outside.length - MOST_OUTSIDE;
  if (more > 0) out.push(`and ${more} more outside the project`);
  return out;
}

/** What the check gave before the job, when that says something about it now. */
function beforeWords(before: CheckBefore | undefined, checked: Checked | null): string | undefined {
  if (before === undefined || before.state === 'skipped') return undefined;
  if (before.state === 'cant-run') return `it can't run: ${before.why}`;
  if (checked === null) {
    return before.state === 'passed' ? 'passes already' : `fails so far (${before.why})`;
  }
  if (checked.state !== 'passed') return undefined;
  return before.state === 'passed'
    ? 'it passed before the job too, so this proves little'
    : 'it failed before the job';
}

function checkedLines(
  checked: Checked | null,
  before: CheckBefore | undefined,
  width: number,
): string[] {
  const early = beforeWords(before, checked);
  if (!checked) return early === undefined ? [] : row('check', wordsOf(early), width);
  // Nothing at all to say but that: one plain line.
  if (checked.state === 'none' && checked.missing.length === 0 && !checked.noReport) {
    return ['nobody checked it'];
  }
  const said = [
    checked.state === 'passed'
      ? `${checked.command ?? 'the check'} passed`
      : checked.state === 'failed'
        ? `${checked.command ?? 'the check'} failed${checked.why === null ? '' : ` (${checked.why})`}`
        : 'nobody checked it',
  ];
  if (early !== undefined) said.push(early);
  if (checked.missing.length > 0) {
    const one = checked.missing.length === 1;
    said.push(
      `${checked.missing.join(', ')} ${one ? "isn't" : "aren't"} there, though its report names ${one ? 'it' : 'them'}`,
    );
  }
  if (checked.noReport) said.push('no report from the agent');
  return said.flatMap((one, at) => row(at === 0 ? 'checked' : '', wordsOf(one), width));
}

/** Whether the work is in your folder, and how to take it back. */
function yoursLines(result: TaskResult, width: number): string[] {
  const merge = `${COMMAND} merge ${shortId(result.task)}`;
  const yours = (words: string[]): string[] => row('yours?', words, width);
  const out: string[] = [];
  const undoLines = (): string[] => [
    ...result.undo.flatMap((command) => row('undo', [command], width)),
    ...(result.noUndo === null ? [] : row('undo', wordsOf(`none: ${result.noUndo}`), width)),
  ];
  const fix = result.fixedBy;
  const by = fix ? shortId(fix.task) : '';
  const bringFix = `${COMMAND} merge ${by}`;
  const pr = result.outputs.some((one) => one.type === 'pr');
  // It worked in your folder itself: there is nothing of it to merge, or of its fix.
  const inFolder = !result.commit && !pr && !result.where.some((one) => one.kind === 'worktree');
  const stuck = fix?.needs ? fixCommands(fix) : undefined;
  const stuckWords = fix?.needs === 'answer' ? 'waits for an answer:' : 'stopped short:';
  if (fix && !inFolder && result.merge !== 'merged') {
    if (fix.merged) out.push(...yours(wordsOf(`merged with ${by}`)));
    else if (fix.undone) {
      out.push(...yours(withCommand(`taken back with ${by}:`, bringFix, 'brings both in again')));
    } else if (stuck) {
      out.push(...yours(withCommand(`its fix ${by} ${stuckWords}`, stuck.go)));
      if (stuck.drop) {
        out.push(...row('', withCommand('or', `${stuck.drop},`, 'to be free of it'), width));
      }
    } else if (!fix.done) out.push(...yours(wordsOf(`being fixed by ${by}`)));
    else out.push(...yours(withCommand(`fixed by ${by}:`, bringFix)));
    return [...out, ...undoLines()];
  }
  // A job that is in your folder itself says of a fix that isn't, on a line of its own.
  const fixLine = result.noChangeFix
    ? row(
        'fix',
        withCommand(
          `${shortId(result.noChangeFix)} changed nothing:`,
          `${COMMAND} task ${shortId(result.noChangeFix)}`,
        ),
        width,
      )
    : !fix || fix.merged
      ? []
      : row(
          'fix',
          stuck
            ? withCommand(
                `${by} ${stuckWords}`,
                stuck.drop ? `${stuck.go},` : stuck.go,
                stuck.drop ? 'or drop' : '',
              )
            : !fix.done
              ? wordsOf(`${by}, not done yet`)
              : inFolder
                ? [by]
                : withCommand(`${by}:`, bringFix),
          width,
        );
  if (result.undone) return [...yours(['taken back']), ...fixLine];
  if (result.merged) out.push(...yours(wordsOf('merged into your folder')));
  else if (result.conflict) {
    const where = result.part ? 'only a part is in your folder' : 'not in your folder';
    out.push(...yours(wordsOf(`${where}: it ${clashWords(result.conflict)}`)));
  } else if (result.merge === 'undone') {
    out.push(...yours(withCommand('taken back:', merge, 'brings it in again')));
  } else if (result.notSaved) {
    const where = result.part ? 'only a part is in your folder' : 'not in your folder';
    out.push(...yours(wordsOf(`${where}: ${result.notSaved.words}`)));
  } else if (result.part) {
    out.push(...yours(withCommand('only a part is in your folder:', merge)));
  } else if (pr) {
    out.push(...yours(withCommand('not merged yet:', merge)));
  } else if (result.commit) {
    out.push(
      ...yours(
        result.state === 'done'
          ? withCommand('not in your folder yet:', merge)
          : wordsOf('not in your folder yet'),
      ),
    );
  } else if (
    result.changed.length > 0 &&
    result.project !== null &&
    !result.where.some((one) => one.kind === 'worktree')
  ) {
    out.push(...yours(wordsOf('already in your folder')));
  }
  return [...out, ...undoLines(), ...fixLine];
}

/** A review's verdict is shown once it has ended or stopped, not while it is still to come. */
function hasVerdict(result: TaskResult): boolean {
  return (
    result.isReview &&
    result.runs.length > 0 &&
    ['done', 'failed', 'awaiting-assigner'].includes(result.state)
  );
}

function verdictLines(result: TaskResult, width: number): string[] {
  const count = result.findings.length;
  const said =
    result.verdict === 'approve'
      ? 'approve'
      : result.verdict === 'changes-requested'
        ? `changes requested${count > 0 ? `, ${count} finding${count === 1 ? '' : 's'}` : ''}`
        : 'none that can be read';
  const out = row('verdict', wordsOf(said), width);
  for (const finding of result.findings) {
    const place = finding.file === '' ? 'overall' : finding.file;
    const at = `  ${place}${finding.line === undefined ? '' : `:${finding.line}`}  `;
    const indent = at.length <= 40 ? at.length : 4;
    const lines = pack(wordsOf(finding.text), width - indent);
    // A long place stands on its own line, with the text under it.
    if (at.length > 40) out.push(at.trimEnd());
    out.push(
      ...lines.map((line, n) => `${n === 0 && at.length <= 40 ? at : ' '.repeat(indent)}${line}`),
    );
  }
  if (result.sendBack !== null) {
    out.push(...pack(withCommand('send them back:', result.sendBack), width));
  }
  return out;
}

/** The card of one task. */
export function cardLines(result: TaskResult, width: number = WIDTH): string[] {
  const review = result.isReview;
  return [
    ...firstLines(result, width),
    ...(result.fixes === null ? [] : row('fixes', [shortId(result.fixes)], width)),
    ...(review
      ? hasVerdict(result)
        ? verdictLines(result, width)
        : []
      : [...changedLines(result, width), ...madeLines(result, width)]),
    ...outsideLines(result),
    // A review checks others' work; there is seldom something to check of its own.
    ...(review && result.checked?.state === 'none'
      ? []
      : checkedLines(result.checked, result.checkBefore, width)),
    ...(review ? [] : yoursLines(result, width)),
  ];
}
