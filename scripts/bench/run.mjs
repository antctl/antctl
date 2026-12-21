// The smoke benchmark's runner (P26 point 15). By hand, one task at a time; it calls Claude models
// and costs real quota (see README.md).
//
//   node scripts/bench/run.mjs --task <id> [--setups flow,opus,subagents,loop] [--dry-run]
//                              [--opus-model <id>] [--sonnet-model <id>] [--keep]
//
// For each setup: a fresh git worktree of this repo at the task's base commit, in the OS temp
// folder; the setup runs on the task's prompt; then (and only then) the acceptance tests are copied
// in and run, a test at a time is recorded, the worktree's diff is kept as a file, and the worktree
// is removed. Results: scripts/bench/results/<task>/<setup>.json (+ .diff, .vitest.json). A flow run
// that held, or had an entry error, keeps its colony in results/<task>/flow-colony/ (not committed).
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  cpSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SETUPS, git, planOf, sh } from './setups.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

function arg(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
}
const flag = (name) => process.argv.includes(`--${name}`);

const taskId = arg('task');
if (!taskId) {
  console.error(
    'usage: node scripts/bench/run.mjs --task <id> [--setups flow,opus,subagents,loop] [--dry-run]',
  );
  process.exit(2);
}
const names = (arg('setups') ?? 'flow,opus,subagents,loop').split(',').map((one) => one.trim());
for (const name of names) {
  if (!SETUPS[name]) {
    console.error(`unknown setup "${name}"; the setups are ${Object.keys(SETUPS).join(', ')}`);
    process.exit(2);
  }
}
const dry = flag('dry-run');
const models = {
  // The aliases follow the newest model of each family; pass a full id to pin one.
  opus: arg('opus-model') ?? 'opus',
  sonnet: arg('sonnet-model') ?? 'sonnet',
};

// The task folder: task.md (the prompt), accept/ (tests kept outside the worktrees), base (the commit).
const taskDir = path.join(here, 'tasks', taskId);
const taskFile = path.join(taskDir, 'task.md');
const acceptDir = path.join(taskDir, 'accept');
const baseFile = path.join(taskDir, 'base');
for (const need of [taskFile, acceptDir, baseFile]) {
  if (!existsSync(need)) {
    console.error(
      `${path.relative(root, need)} is missing; README.md shows the task folder's shape`,
    );
    process.exit(2);
  }
}
const prompt = readFileSync(taskFile, 'utf8');
const baseRef = readFileSync(baseFile, 'utf8').trim().split('\n')[0].trim();
const base = git(root, ['rev-parse', '--verify', `${baseRef}^{commit}`]);
if (base.status !== 0) {
  console.error(`base "${baseRef}" is no commit of this repo: ${base.stderr.trim()}`);
  process.exit(2);
}
const baseSha = base.stdout.trim();

/** The acceptance test files, relative to accept/, with forward slashes. */
function acceptFiles(dir = acceptDir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...acceptFiles(full));
    else if (/\.test\.(ts|mjs|js)$/.test(entry)) {
      out.push(path.relative(acceptDir, full).split(path.sep).join('/'));
    }
  }
  return out;
}
const tests = acceptFiles();
if (tests.length === 0) {
  console.error('accept/ holds no *.test.ts, *.test.mjs or *.test.js file');
  process.exit(2);
}

console.log(
  `task ${taskId}: base ${baseRef} (${baseSha.slice(0, 10)}), ${tests.length} acceptance file(s), prompt ${prompt.length} characters`,
);
console.log(`models: opus=${models.opus}, sonnet=${models.sonnet}`);
if (dry) {
  for (const name of names) {
    console.log(`\n${name}: ${SETUPS[name].label}`);
    console.log(
      '  1. git worktree add -b <branch> <temp folder> ' +
        baseSha.slice(0, 10) +
        ', node_modules linked in',
    );
    planOf(name, models).forEach((line, i) => console.log(`  ${i + 2}. ${line}`));
    console.log(
      `  ${planOf(name, models).length + 2}. git diff of the worktree -> results/${taskId}/${name}.diff`,
    );
    console.log(
      `  ${planOf(name, models).length + 3}. copy accept/ in: ${tests.join(', ')}; pnpm vitest run <files>; record each test`,
    );
    console.log(
      `  ${planOf(name, models).length + 4}. remove the worktree and the branches it made; write results/${taskId}/${name}.json`,
    );
  }
  console.log('\n--dry-run: no model was called, nothing was created.');
  process.exit(0);
}

const resultsDir = path.join(here, 'results', taskId);
mkdirSync(resultsDir, { recursive: true });

/** Local branches and worktrees of the repo, to remove what a setup leaves. */
const branchNames = () =>
  new Set(
    git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
      .stdout.split('\n')
      .filter(Boolean),
  );
const worktreePaths = () =>
  new Set(
    git(root, ['worktree', 'list', '--porcelain'])
      .stdout.split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length)),
  );

/** Removes a worktree's linked node_modules (the link only, never what it points to). */
function unlinkModules(worktree) {
  const link = path.join(worktree, 'node_modules');
  try {
    if (lstatSync(link).isSymbolicLink()) rmdirSync(link);
  } catch {
    // not there
  }
}

/** Runs the acceptance tests in the worktree: one record per test. */
function accept(worktree, name) {
  for (const file of tests) {
    const to = path.join(worktree, file);
    mkdirSync(path.dirname(to), { recursive: true });
    cpSync(path.join(acceptDir, file), to);
  }
  const jsonFile = path.join(resultsDir, `${name}.vitest.json`);
  rmSync(jsonFile, { force: true });
  // vitest's own entry, run by node: no shim on the PATH or in a linked .bin is needed.
  const out = sh(
    process.execPath,
    [
      path.join(root, 'node_modules', 'vitest', 'vitest.mjs'),
      'run',
      ...tests,
      '--reporter=json',
      `--outputFile=${jsonFile}`,
    ],
    {
      cwd: worktree,
      timeoutMs: 20 * 60_000,
    },
  );
  let report;
  try {
    report = JSON.parse(readFileSync(jsonFile, 'utf8'));
  } catch {
    return {
      passed: 0,
      failed: null,
      total: null,
      tests: [],
      error: `vitest gave no report (exit ${out.status}): ${(out.stderr || out.stdout).slice(-400)}`,
    };
  }
  const records = [];
  for (const file of report.testResults ?? []) {
    if ((file.assertionResults ?? []).length === 0) {
      records.push({
        name: `${path.relative(worktree, file.name)} (file)`,
        status: file.status === 'passed' ? 'passed' : 'failed',
      });
    }
    for (const one of file.assertionResults ?? []) {
      records.push({
        name: `${path.relative(worktree, file.name).split(path.sep).join('/')} > ${one.fullName}`,
        status: one.status,
      });
    }
  }
  const passed = records.filter((one) => one.status === 'passed').length;
  return { passed, failed: records.length - passed, total: records.length, tests: records };
}

// `--rescore`: each setup's saved diff applied to a fresh worktree at the base, then only the
// acceptance tests; no model call, and the recorded money and time stay as they were.
if (flag('rescore')) {
  for (const name of names) {
    const recordFile = path.join(resultsDir, `${name}.json`);
    const diffFile = path.join(resultsDir, `${name}.diff`);
    if (!existsSync(recordFile) || !existsSync(diffFile)) {
      console.log(`== ${name}: no saved result to rescore`);
      continue;
    }
    const worktree = path.join(mkdtempSync(path.join(tmpdir(), `bench-rescore-${name}-`)), 'work');
    git(root, ['worktree', 'add', '--detach', worktree, baseSha]);
    try {
      symlinkSync(path.join(root, 'node_modules'), path.join(worktree, 'node_modules'), 'junction');
      const applied = git(worktree, ['apply', '--binary', '--whitespace=nowarn', diffFile]);
      const record = JSON.parse(readFileSync(recordFile, 'utf8'));
      record.acceptance =
        applied.status === 0
          ? accept(worktree, name)
          : {
              passed: 0,
              failed: null,
              total: null,
              tests: [],
              error: `git apply: ${applied.stderr}`,
            };
      record.rescored_at = new Date().toISOString();
      writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`);
      const a = record.acceptance;
      console.log(
        `== ${name}: acceptance ${a.passed}/${a.total ?? '?'}${a.error ? `, ${a.error}` : ''}`,
      );
    } finally {
      unlinkModules(worktree);
      git(root, ['worktree', 'remove', '--force', worktree]);
      git(root, ['worktree', 'prune']);
      rmSync(path.dirname(worktree), { recursive: true, force: true });
    }
  }
  process.exit(0);
}

for (const name of names) {
  console.log(`\n== ${name}: ${SETUPS[name].label}`);
  const stamp = Date.now().toString(36);
  const branch = `bench/${taskId}-${name}-${stamp}`;
  const worktree = path.join(mkdtempSync(path.join(tmpdir(), `bench-${name}-`)), 'work');
  const branchesBefore = branchNames();
  const worktreesBefore = worktreePaths();
  const made = git(root, ['worktree', 'add', '-b', branch, worktree, baseSha]);
  if (made.status !== 0) {
    console.error(`worktree add failed: ${made.stderr}`);
    process.exitCode = 1;
    continue;
  }
  // The repo's dependencies, linked in instead of installed again (the base is near this checkout).
  if (existsSync(path.join(root, 'node_modules'))) {
    symlinkSync(path.join(root, 'node_modules'), path.join(worktree, 'node_modules'), 'junction');
  } else {
    sh('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], {
      cwd: worktree,
      timeoutMs: 15 * 60_000,
    });
  }

  const record = {
    task: taskId,
    setup: name,
    base: baseSha,
    models:
      name === 'flow'
        ? { flow: 'the lanes of the flow file (claude-code/opus, claude-code/sonnet)' }
        : models,
    at: new Date().toISOString(),
  };
  try {
    const ctx = {
      root,
      worktree,
      prompt,
      taskFile,
      flowFile: path.join(here, 'flows', 'plan-build-review.toml'),
      models,
      branchesBefore,
      // Where the flow setup keeps its colony when a run held or an entry errored (P27 point 2).
      resultsDir,
    };
    const measured = await SETUPS[name].run(ctx);
    Object.assign(record, measured);

    // Scoring is blind: the acceptance tests come in only now, after the setup has finished.
    git(worktree, ['add', '-A', '--', '.', ':(exclude)node_modules']);
    const diff = git(worktree, ['diff', '--cached', '--binary', baseSha]).stdout;
    const diffFile = path.join(resultsDir, `${name}.diff`);
    writeFileSync(diffFile, diff);
    record.diff = path.relative(root, diffFile);
    record.diff_bytes = Buffer.byteLength(diff);
    record.acceptance = accept(worktree, name);
  } catch (error) {
    record.error = error instanceof Error ? error.message : String(error);
  } finally {
    if (!flag('keep')) {
      // The linked node_modules goes first: removing the worktree with it in place deletes the real
      // one's files through the link.
      unlinkModules(worktree);
      git(root, ['worktree', 'remove', '--force', worktree]);
      for (const extra of worktreePaths()) {
        if (!worktreesBefore.has(extra) && extra !== worktree) {
          unlinkModules(extra);
          git(root, ['worktree', 'remove', '--force', extra]);
        }
      }
      git(root, ['worktree', 'prune']);
      for (const extra of branchNames()) {
        if (!branchesBefore.has(extra)) git(root, ['branch', '-D', extra]);
      }
      rmSync(path.dirname(worktree), { recursive: true, force: true });
    } else {
      record.kept_worktree = worktree;
    }
  }
  writeFileSync(path.join(resultsDir, `${name}.json`), `${JSON.stringify(record, null, 2)}\n`);
  const a = record.acceptance;
  console.log(
    `   money $${(record.money ?? 0).toFixed(4)}, ${Math.round((record.wall_ms ?? 0) / 1000)} s, rounds ${record.rounds ?? '?'}, acceptance ${a ? `${a.passed}/${a.total ?? '?'}` : 'not run'}${record.error ? `, error: ${record.error}` : ''}`,
  );
  for (const note of record.notes ?? []) console.log(`   note: ${note}`);
}
console.log(
  `\nresults in ${path.relative(root, resultsDir)}; \`node scripts/bench/score.mjs\` compares them`,
);
