// Compares the benchmark's results and applies the stop rule (core-design section 16 step 8, P26
// point 15). No model call.
//
//   node scripts/bench/score.mjs [--task <id>]
//
// Reads scripts/bench/results/<task>/<setup>.json for every task (or the one given). The stop rule
// is applied to the totals over the tasks that have a flow, an Opus and a loop result:
//   money:       the flow costs at most 0.8 x one Opus prompt, and at most 1.1 x the shell loop
//   quality:     the flow's acceptance passes are at least each other setup's
//   attention:   your attention minutes are no higher; scripted confirms count as 0, so the number
//                of `you` steps the flow had is printed, and the rule holds when it is 0
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const resultsRoot = path.join(here, 'results');
const ORDER = ['flow', 'opus', 'subagents', 'loop'];

const only =
  process.argv.indexOf('--task') === -1
    ? undefined
    : process.argv[process.argv.indexOf('--task') + 1];
if (!existsSync(resultsRoot)) {
  console.error('no results yet: run `node scripts/bench/run.mjs --task <id>` first');
  process.exit(1);
}

/** task -> setup -> result */
const tasks = new Map();
for (const task of readdirSync(resultsRoot).sort()) {
  if (only !== undefined && task !== only) continue;
  // Folders only: `.gitignore` and the set-aside `_` folders are not tasks.
  if (task.startsWith('.') || task.startsWith('_')) continue;
  const dir = path.join(resultsRoot, task);
  const found = {};
  for (const file of readdirSync(dir)) {
    const match = /^([a-z]+)\.json$/.exec(file);
    if (match) found[match[1]] = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
  }
  if (Object.keys(found).length > 0) tasks.set(task, found);
}
if (tasks.size === 0) {
  console.error('no results found');
  process.exit(1);
}

const usd = (n) => (n === undefined || n === null ? 'n/a' : `$${n.toFixed(4)}`);
const tokens = (r) =>
  r.tokens?.input === null || r.tokens === undefined
    ? r.tokens_total === undefined || r.tokens_total === null
      ? 'n/a'
      : `${r.tokens_total} total`
    : `${r.tokens.input}/${r.tokens.cached}/${r.tokens.output}`;
const accepted = (r) => {
  const a = r.acceptance;
  return a && a.total !== null && a.total > 0 && a.passed === a.total;
};

console.log(
  '| task | setup | money | money per accepted change | tokens in/cached/out | turns | time (s) | rounds | you-steps | acceptance | error |',
);
console.log('|---|---|---|---|---|---|---|---|---|---|---|');
for (const [task, found] of tasks) {
  for (const setup of ORDER) {
    const r = found[setup];
    if (!r) continue;
    const a = r.acceptance;
    console.log(
      `| ${task} | ${setup} | ${usd(r.money)} | ${accepted(r) ? usd(r.money) : 'not accepted'} | ${tokens(r)} | ${r.turns ?? 'n/a'} | ${Math.round((r.wall_ms ?? 0) / 1000)} | ${r.rounds ?? 'n/a'} | ${setup === 'flow' ? (r.you_steps ?? 'n/a') : '-'} | ${a ? `${a.passed}/${a.total ?? '?'}` : 'not run'} | ${r.error ? 'yes' : ''} |`,
    );
  }
}

// The stop rule, over the tasks that have all three of flow, opus and loop.
const complete = [...tasks].filter(([, f]) => f.flow && f.opus && f.loop);
console.log('');
if (complete.length === 0) {
  console.log('Stop rule: not applicable yet (it needs a task with flow, opus and loop results).');
  process.exit(0);
}
const sum = (setup, pick) => complete.reduce((total, [, f]) => total + (pick(f[setup]) ?? 0), 0);
const money = Object.fromEntries(ORDER.map((s) => [s, sum(s, (r) => r.money)]));
const passes = Object.fromEntries(ORDER.map((s) => [s, sum(s, (r) => r.acceptance?.passed)]));
// Attention: `you` steps, decisions asked and held runs (P27 point 3).
const youSteps = sum(
  'flow',
  (r) =>
    (r.you_steps ?? 0) + (r.decisions ?? 0) + (r.notes?.some((n) => /was held/.test(n)) ? 1 : 0),
);

const rows = [
  [
    `flow money <= 0.8 x opus (${usd(money.flow)} vs ${usd(0.8 * money.opus)})`,
    money.flow <= 0.8 * money.opus,
  ],
  [
    `flow money <= 1.1 x loop (${usd(money.flow)} vs ${usd(1.1 * money.loop)})`,
    money.flow <= 1.1 * money.loop,
  ],
  ...ORDER.filter((s) => s !== 'flow' && complete.every(([, f]) => f[s])).map((s) => [
    `flow acceptance passes >= ${s} (${passes.flow} vs ${passes[s]})`,
    passes.flow >= passes[s],
  ]),
  [`attention: ${youSteps} you-step(s), decision(s) or held run(s) in the flow`, youSteps === 0],
];
console.log(`Stop rule over ${complete.length} task(s): ${complete.map(([t]) => t).join(', ')}`);
for (const [what, ok] of rows) console.log(`  ${ok ? 'PASS' : 'MISS'}  ${what}`);
const all = rows.every(([, ok]) => ok);
console.log(
  `\n${all ? 'PASS: the engine stays.' : 'MISS: one fix pass of at most a week, then measure again (a second miss shelves the engine).'}`,
);
const broken = [...tasks].flatMap(([t, f]) =>
  Object.entries(f)
    .filter(([, r]) => r.error)
    .map(([s]) => `${t}/${s}`),
);
if (broken.length > 0)
  console.log(`note: these results carry an error, read their json: ${broken.join(', ')}`);
