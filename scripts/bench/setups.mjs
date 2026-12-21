// The four setups of the smoke benchmark (P26 point 15, core-design section 17). Each takes the same
// task prompt and a fresh git worktree at the task's base commit, and returns what it measured:
//   { money, tokens: { input, cached, output }, turns, wall_ms, rounds, you_steps, entry_errors, notes }
// It never scores: run.mjs copies the acceptance tests in after a setup has finished.
//
// The Claude Code calls are headless `claude -p`, with the flags antctl's own background runs use
// (src/parts/adapters/claude-code: "don't ask" = `--permission-mode bypassPermissions` with
// `--permission-prompts none`, only the run's own setup = `--setting-sources ""` and
// `--strict-mcp-config`), plus `--output-format json` for the cost, and `--no-session-persistence`
// so no setup reuses another's session or cache (cold caches). The model is pinned per call.
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveProgram } from '../../dist/proc/resolve.js';

const MINUTE = 60_000;
const PACKAGE = (root) => JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

/** Runs a program with text on stdin and returns its output. */
export function sh(command, args, { cwd, input, env, timeoutMs = 30 * MINUTE } = {}) {
  // A shim (e.g. `claude.cmd` on Windows) is resolved to the program behind it, as the app does, so
  // nothing runs through a shell (ADR-0003).
  const found = resolveProgram({ command }, env ?? process.env);
  const program = found?.program ?? command;
  const words = [...(found?.prefix ?? []), ...args];
  const result = /\.(cmd|bat)$/i.test(program)
    ? spawnSync('cmd.exe', ['/d', '/c', program, ...words], options())
    : spawnSync(program, words, options());
  function options() {
    return {
      cwd,
      env,
      input,
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 256 * 1024 * 1024,
    };
  }
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export function git(cwd, args) {
  return sh('git', args, { cwd });
}

/** The tools of a headless call, as antctl's tool levels give them (adapters/claude-code `TOOLS`). */
const READ = 'Read,Glob,Grep';
const EDIT = 'Read,Glob,Grep,Edit,Write';

/** One headless Claude Code call; the prompt goes on stdin. `tools` undefined means all tools. */
function claude({ model, prompt, cwd, tools }) {
  const args = [
    '-p',
    '--output-format',
    'json',
    '--model',
    model,
    '--permission-mode',
    'bypassPermissions',
    '--permission-prompts',
    'none',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--no-session-persistence',
    ...(tools === undefined ? [] : ['--tools', tools]),
  ];
  const started = Date.now();
  const out = sh('claude', args, { cwd, input: prompt, timeoutMs: 40 * MINUTE });
  const wall = Date.now() - started;
  let json;
  try {
    const parsed = JSON.parse(out.stdout.trim());
    json = Array.isArray(parsed) ? parsed.filter((one) => one.type === 'result').at(-1) : parsed;
  } catch {
    // not JSON: the call failed
  }
  return { json, wall, out };
}

/** The measured numbers of one call's JSON result. */
function usageOf(json) {
  const usage = json?.usage ?? {};
  return {
    money: Number(json?.total_cost_usd ?? 0),
    input: Number(usage.input_tokens ?? 0) + Number(usage.cache_creation_input_tokens ?? 0),
    cached: Number(usage.cache_read_input_tokens ?? 0),
    output: Number(usage.output_tokens ?? 0),
    turns: Number(json?.num_turns ?? 0),
  };
}

function emptyResult() {
  return {
    money: 0,
    tokens: { input: 0, cached: 0, output: 0 },
    turns: 0,
    wall_ms: 0,
    rounds: 0,
    you_steps: 0,
    entry_errors: null,
    notes: [],
  };
}

function add(result, usage) {
  result.money += usage.money;
  result.tokens.input += usage.input;
  result.tokens.cached += usage.cached;
  result.tokens.output += usage.output;
  result.turns += usage.turns;
}

function failure(result, call, what) {
  const text = (call.json?.result ?? call.out.stderr ?? '').toString().slice(0, 300);
  result.notes.push(`${what} failed (exit ${call.out.status}): ${text}`);
}

// ---------------------------------------------------------------------------------------------
// b. one Opus prompt, c. Claude Code with its own subagents

async function opus(ctx) {
  const result = emptyResult();
  const call = claude({ model: ctx.models.opus, prompt: ctx.prompt, cwd: ctx.worktree });
  add(result, usageOf(call.json));
  result.wall_ms = call.wall;
  result.rounds = 1;
  if (call.json?.is_error || call.json === undefined) failure(result, call, 'the Opus prompt');
  return result;
}

async function subagents(ctx) {
  const result = emptyResult();
  const prompt = `${ctx.prompt}\n\nYou may use your own subagents (the Task tool) for parts of this work.`;
  const call = claude({ model: ctx.models.opus, prompt, cwd: ctx.worktree });
  add(result, usageOf(call.json));
  result.wall_ms = call.wall;
  result.rounds = 1;
  if (call.json?.is_error || call.json === undefined) failure(result, call, 'the subagents prompt');
  result.notes.push('turns counts the main session only; its subagents are inside the cost');
  return result;
}

// ---------------------------------------------------------------------------------------------
// d. a shell loop over the same three lanes

/** What the worktree has changed so far, as a diff the reviewer is given (capped). */
function changes(worktree) {
  git(worktree, ['add', '-A', '--', '.', ':(exclude)node_modules']);
  const diff = git(worktree, ['diff', '--cached', 'HEAD']).stdout;
  const cap = 200_000;
  return diff.length > cap ? `${diff.slice(0, cap)}\n[diff cut at ${cap} characters]` : diff;
}

async function loop(ctx) {
  const result = emptyResult();
  const started = Date.now();
  const MAX_ROUNDS = 2;

  const planned = claude({
    model: ctx.models.opus,
    cwd: ctx.worktree,
    tools: READ,
    prompt: `${ctx.prompt}\n\nYou are the planner. Read the code, then write the plan: the files to touch, the steps, and how to tell it works. Do not change any file.`,
  });
  add(result, usageOf(planned.json));
  if (planned.json?.is_error || planned.json === undefined) {
    failure(result, planned, 'the plan');
    result.wall_ms = Date.now() - started;
    return result;
  }
  const plan = String(planned.json.result ?? '');

  let review = '';
  for (let round = 1; round <= MAX_ROUNDS; round += 1) {
    result.rounds = round;
    const built = claude({
      model: ctx.models.sonnet,
      cwd: ctx.worktree,
      tools: EDIT,
      prompt: `${ctx.prompt}\n\nThe plan:\n${plan}\n\n${
        review === '' ? '' : `The review of your last round, to fix first:\n${review}\n\n`
      }You are the builder. Build the change as planned.`,
    });
    add(result, usageOf(built.json));
    if (built.json?.is_error || built.json === undefined) {
      failure(result, built, `build round ${round}`);
      break;
    }
    const reviewed = claude({
      model: ctx.models.opus,
      cwd: ctx.worktree,
      tools: READ,
      prompt: `${ctx.prompt}\n\nThe plan:\n${plan}\n\nThe changes so far (a diff of the working folder):\n${changes(ctx.worktree)}\n\nYou are the reviewer. Check the work against the plan and the task; read files if you need to. Do not change any file. Say what is wrong or missing, then end with a last line that is exactly "VERDICT: pass" or "VERDICT: fail".`,
    });
    add(result, usageOf(reviewed.json));
    if (reviewed.json?.is_error || reviewed.json === undefined) {
      failure(result, reviewed, `review round ${round}`);
      break;
    }
    review = String(reviewed.json.result ?? '');
    const verdict = /VERDICT:\s*(pass|fail)\s*$/i.exec(review.trim())?.[1]?.toLowerCase();
    if (verdict === 'pass') break;
    if (verdict === undefined)
      result.notes.push(`review round ${round} gave no VERDICT line: counted as fail`);
  }
  result.wall_ms = Date.now() - started;
  return result;
}

// ---------------------------------------------------------------------------------------------
// a. the plan-build-review flow, in a throwaway colony whose project is the worktree

/** The last JSON object in a command's output. */
function jsonOf(text) {
  const lines = text.split('\n').filter((line) => line.trim().startsWith('{'));
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // not a whole JSON line
    }
  }
  return undefined;
}

/** Local branches (name -> commit) of the repo the worktree belongs to. */
function branches(worktree) {
  const out = git(worktree, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname:short) %(objectname)',
    'refs/heads',
  ]).stdout;
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, sha] = line.split(' ');
      return { name, sha };
    });
}

async function flow(ctx) {
  const result = emptyResult();
  const pkg = PACKAGE(ctx.root);
  const bin = path.join(ctx.root, Object.values(pkg.bin)[0]);
  const nest = mkdtempSync(path.join(tmpdir(), 'bench-nest-'));
  const colony = path.join(nest, 'colonies', 'bench');
  const env = { ...process.env, ANTCTL_HOME: nest, ANTCTL_COLONY: colony };
  for (const key of Object.keys(env)) {
    if (key === 'ANTCTL_RUN_TOKEN' || key === 'ANTCTL_PIPE') delete env[key];
  }
  const ant = (args, timeoutMs = 5 * MINUTE) =>
    sh(process.execPath, [bin, ...args], { cwd: nest, env, timeoutMs });

  const headBefore = git(ctx.worktree, ['rev-parse', 'HEAD']).stdout.trim();
  const own = git(ctx.worktree, ['branch', '--show-current']).stdout.trim();
  let daemonUp = false;
  // A held run, or an entry that errored, keeps the colony as evidence (P27 point 2).
  let keepColony = false;
  const started = Date.now();
  try {
    const init = ant(['init', '--no-check'], 3 * MINUTE);
    if (init.status !== 0) throw new Error(`init failed: ${init.stderr || init.stdout}`);
    const project = ant(['project', 'add', 'bench', ctx.worktree]);
    if (project.status !== 0)
      throw new Error(`project add failed: ${project.stderr || project.stdout}`);
    const daemon = ant(['daemon', '--detach']);
    daemonUp = daemon.status === 0;
    if (!daemonUp) throw new Error(`daemon failed: ${daemon.stderr || daemon.stdout}`);
    // The flow file with this checkout's path filled in, for its `deps` step.
    const flowCopy = path.join(nest, 'plan-build-review.toml');
    writeFileSync(
      flowCopy,
      readFileSync(ctx.flowFile, 'utf8').replaceAll('{{ROOT}}', ctx.root.split(path.sep).join('/')),
    );
    const created = ant(['create', 'flow', 'plan-build-review', '-f', flowCopy, '--json']);
    if (created.status !== 0)
      throw new Error(`create flow failed: ${created.stderr || created.stdout}`);
    const begun = ant([
      'flow',
      'start',
      'plan-build-review',
      '--input-file',
      ctx.taskFile,
      '--project',
      'bench',
      '--json',
    ]);
    const run = jsonOf(begun.stdout)?.run;
    if (begun.status !== 0 || !run)
      throw new Error(`flow start failed: ${begun.stderr || begun.stdout}`);

    // Wait for the end; a `you` step is confirmed by the script with yes (it counts as 0 attention).
    const deadline = Date.now() + 90 * MINUTE;
    const asked = new Set();
    const decided = new Set();
    let view;
    for (;;) {
      const waited = ant(
        ['flow', 'wait', run, '--until', 'done', '--timeout', '20s', '--json'],
        2 * MINUTE,
      );
      view = jsonOf(waited.stdout);
      if (view?.outcome === 'done') break;
      if (view?.outcome === 'held') {
        result.notes.push(`the flow run was held (${view.why}); it needed attention`);
        keepColony = true;
        break;
      }
      for (const entry of view?.entries ?? []) {
        // A step's `needs-decision` waits on a request: the script answers "your call" and it counts
        // as attention (P27 point 3).
        const request = /request ([0-9a-f]{6,})/.exec(entry.waiting ?? '')?.[1];
        if (entry.answer === null && request !== undefined && !decided.has(request)) {
          decided.add(request);
          const answered = ant(['decide', request, 'Your call: choose and go on.']);
          if (answered.status !== 0)
            result.notes.push(`scripted decision failed: ${answered.stderr || answered.stdout}`);
          continue;
        }
        if (
          entry.answer === null &&
          /waiting for you/.test(entry.waiting ?? '') &&
          !asked.has(entry.entry)
        ) {
          asked.add(entry.entry);
          const answered = ant(['flow', 'answer', run, 'yes', '--json']);
          if (answered.status !== 0)
            result.notes.push(`scripted answer failed: ${answered.stderr || answered.stdout}`);
        }
      }
      if (Date.now() > deadline) {
        result.notes.push('gave up waiting after 90 minutes');
        ant(['flow', 'stop', run]);
        break;
      }
    }
    result.wall_ms = Date.now() - started;
    const shown = jsonOf(ant(['flow', 'show', run, '--json']).stdout);
    const entries = shown?.entries ?? [];
    result.rounds = entries.filter((one) => one.step === 'build').length;
    result.you_steps = asked.size;
    result.decisions = decided.size;
    if (decided.size > 0) {
      result.notes.push(`${decided.size} step(s) asked for a decision; it needed attention`);
      keepColony = true;
    }
    result.entry_errors = entries.filter((one) => one.source === 'error').length;
    result.flow_entries = entries.map((one) => `${one.step}:${one.answer ?? one.waiting ?? '?'}`);
    // One row per entry, from `flow show --json` (P27 point 1).
    result.flow_steps = entries.map((one) => ({
      step: one.step,
      answer: one.answer,
      money: one.cost?.money ?? null,
      tokens: one.cost?.tokens ?? null,
      turns: one.cost?.turns ?? null,
      followUps: one.cost?.followUps ?? null,
      wallMs: one.cost?.wallMs ?? null,
      ...(one.error ? { error: one.error } : {}),
    }));
    if (entries.some((one) => one.source === 'error' || one.error)) keepColony = true;
    const runs = jsonOf(ant(['flow', 'runs', '--json']).stdout)?.runs ?? [];
    const found = runs.find((one) => one.id === run);
    result.money = Number(found?.cost?.money ?? 0);
    result.tokens.input = found?.tokens?.input ?? null;
    result.tokens.cached = found?.tokens?.cached ?? null;
    result.tokens.output = found?.tokens?.output ?? null;
    result.tokens_total = found?.cost?.tokens ?? null;
    result.turns = entries.reduce((total, one) => total + (one.cost?.turns ?? 0), 0);
    result.notes.push(
      'flow cost and the tokens split (input/cached/output) come from `flow runs --json`; turns, follow-ups and wall time per entry from `flow show --json` (flow_steps); tool calls are not counted',
    );
  } catch (error) {
    result.wall_ms = Date.now() - started;
    result.notes.push(error instanceof Error ? error.message : String(error));
  } finally {
    if (daemonUp) ant(['daemon', 'stop']);
    // The flow worktree's linked node_modules goes first, so deleting the nest never reaches into
    // the real one.
    unlinkLinksUnder(nest);
    if (keepColony && ctx.resultsDir) {
      const kept = path.join(ctx.resultsDir, 'flow-colony');
      try {
        // An older one for this task is replaced; its links are gone before anything is deleted.
        unlinkLinksUnder(kept);
        rmSync(kept, { recursive: true, force: true });
        mkdirSync(ctx.resultsDir, { recursive: true });
        try {
          renameSync(nest, kept);
        } catch {
          // another drive: copy, then remove the original (no links are left in it)
          cpSync(nest, kept, { recursive: true });
          rmSync(nest, { recursive: true, force: true });
        }
        result.kept_colony = path.relative(ctx.root, kept);
        result.notes.push(`the flow's colony is kept in ${result.kept_colony}`);
      } catch (error) {
        result.notes.push(
          `could not keep the flow's colony: ${error instanceof Error ? error.message : String(error)}`,
        );
        rmSync(nest, { recursive: true, force: true });
      }
    } else {
      rmSync(nest, { recursive: true, force: true });
    }
  }

  // The flow works on its own branch; bring its head into the worktree so the diff and the
  // acceptance tests see the result (a branch ahead of the base, the newest one).
  const candidates = branches(ctx.worktree).filter(
    (one) =>
      one.name !== own &&
      one.sha !== headBefore &&
      git(ctx.worktree, ['merge-base', '--is-ancestor', headBefore, one.sha]).status === 0 &&
      !ctx.branchesBefore.has(one.name),
  );
  if (candidates.length > 0) {
    const merged = git(ctx.worktree, ['merge', '--no-edit', candidates[0].name]);
    result.notes.push(
      merged.status === 0
        ? `merged the flow's branch ${candidates[0].name} into the worktree`
        : `could not merge the flow's branch ${candidates[0].name}: ${merged.stderr || merged.stdout}`,
    );
  } else {
    result.notes.push(
      'no flow branch ahead of the base was found; the worktree is scored as it is',
    );
  }
  return result;
}

export const SETUPS = {
  flow: { label: 'the plan-build-review flow', run: flow },
  opus: { label: 'one Opus prompt', run: opus },
  subagents: { label: 'Claude Code with its own subagents', run: subagents },
  loop: {
    label: 'a shell loop: plan (opus), build (sonnet), review (opus), at most 2 rounds',
    run: loop,
  },
};

/** What each setup would do, for `--dry-run`. */
export function planOf(name, models) {
  switch (name) {
    case 'flow':
      return [
        'throwaway nest and colony; `init --no-check`; project = the worktree; daemon --detach',
        'create flow plan-build-review -f scripts/bench/flows/plan-build-review.toml',
        'flow start plan-build-review --input-file <task.md> --project bench; flow wait --until done (a `you` step is answered yes)',
        'cost from `flow runs --json`; the flow branch is merged into the worktree',
      ];
    case 'opus':
      return [`claude -p --model ${models.opus} (all tools), the task prompt as given`];
    case 'subagents':
      return [
        `claude -p --model ${models.opus} (all tools), the task prompt plus one line allowing its own subagents`,
      ];
    case 'loop':
      return [
        `plan: claude -p --model ${models.opus} --tools ${READ}`,
        `build: claude -p --model ${models.sonnet} --tools ${EDIT}`,
        `review: claude -p --model ${models.opus} --tools ${READ}, last line VERDICT: pass|fail`,
        'at most 2 build/review rounds; stop when the review passes',
      ];
    default:
      return [];
  }
}

/** Removes every link (a junction on Windows) under `dir`, never following one. */
function unlinkLinksUnder(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        rmdirSync(file);
      } catch {
        try {
          unlinkSync(file);
        } catch {
          // gone meanwhile
        }
      }
    } else if (entry.isDirectory() && entry.name !== '.git') {
      unlinkLinksUnder(file);
    }
  }
}
