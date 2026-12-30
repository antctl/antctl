// A fake agent tool for the run tests (P04). It reads its prompt on stdin, prints JSON events, and
// does what its model name says. Arguments: --yes --model <mode> --session <id> [--resume]
// --sessions <dir> --dir <task folder> --command <the antctl command> --token-env <its variable>
// --colony-env <your colony's variable>;
// or --usage <file>, its quota report; --takeover and --interactive are its interactive modes.
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
if (args[0] === '--version') {
  console.log('fake-tool 1.0.0');
  process.exit(0);
}
// The quota report, with no model call: the file a test wrote, or nothing.
if (args[0] === '--usage') {
  if (existsSync(args[1])) process.stdout.write(readFileSync(args[1], 'utf8'));
  process.exit(0);
}
const mode = arg('--model') ?? 'print-report';
const session = arg('--session') ?? 'fake-session-0000';
const resumed = args.includes('--resume');
const sessions = arg('--sessions');
const dir = arg('--dir');
const command = arg('--command') ?? 'antctl';
const tokenEnv = arg('--token-env') ?? '';
const homeEnv = arg('--colony-env') ?? '';

const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
/**
 * Keeps its environment and working folder (`FAKE_CWD`) beside its sessions, as
 * `fake-env/<session>.json`, for the tests.
 */
const keepEnv = () => {
  if (!sessions) return;
  const envs = path.join(path.dirname(sessions), 'fake-env');
  mkdirSync(envs, { recursive: true });
  writeFileSync(
    path.join(envs, `${session}.json`),
    JSON.stringify({ ...process.env, FAKE_CWD: process.cwd() }),
  );
};
// The status it reports: `fake:status=<status>` in its first prompt, kept with its session.
let status = 'done';
// The outputs it names: `fake:outputs=<list>` to the end of its line.
let outputs = 'none';
let late;
const reportText = () =>
  [
    `STATUS: ${status}`,
    'SUMMARY: check passed',
    `OUTPUTS: ${outputs}`,
    'UNSURE: none',
    'NEXT: none',
  ].join('\n');
/** A report handed in with the command: done (or the status asked for) with `summary`. */
const DONE = (summary) => [
  '--status',
  status,
  '--summary',
  summary,
  '--outputs',
  outputs,
  '--unsure',
  'none',
  '--next',
  'none',
];

/**
 * Runs `antctl <argv>` the way an agent's shell would: through the launcher on PATH; `quiet`
 * leaves out its action line (an interactive session prints what it did instead).
 */
function antctl(argv, quiet = false) {
  const result =
    process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/c', command, ...argv], { encoding: 'utf8' })
      : spawnSync(command, argv, { encoding: 'utf8' });
  if (!quiet) {
    emit({
      type: 'action',
      kind: 'command',
      text: `${command} ${argv.join(' ')}`,
      ok: result.status === 0,
      ...(result.status === 0 ? {} : { error: `${result.stderr ?? ''}${result.error ?? ''}` }),
    });
  }
  return result;
}

/** Runs `antctl report …` the way an agent's shell would: through the launcher on PATH. */
function report(fields) {
  if (status !== 'done' && fields[0] === '--status' && fields[1] === 'done') {
    fields = DONE(fields[3]);
  }
  return antctl(['report', ...fields]);
}

// Its own interactive mode on a session, as a terminal taken over by hand opens it (P07 phase 6):
// it says what it got, answers each line typed on its keyboard, and exits on `bye` or at the end
// of its input.
const takeover = args[0] === '--takeover';
if (takeover) {
  const token = process.env[tokenEnv] === undefined ? 'none' : 'set';
  console.log(
    `TAKEOVER session=${session} token=${token} setting=${process.env.FAKE_SETTING ?? 'none'} cwd=${process.cwd()}`,
  );
  let typed = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    typed += chunk;
    const lines = typed.split('\n');
    typed = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim() === 'bye') process.exit(0);
      console.log(`TOOL GOT ${line.trim()}`);
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

/** Splits a typed line into words; double quotes keep spaces. */
function words(text) {
  const out = [];
  for (const match of text.matchAll(/"([^"]*)"|(\S+)/g)) out.push(match[1] ?? match[2]);
  return out;
}

// Its own interactive mode for a main session (P11 phase 2): it says what it got and keeps a
// session record with its usage beside its sessions. Each typed line is answered as the recorded
// script (`desk-script.json` beside its sessions: a line to the steps it answers with) says, or
// taken as a step itself: `run <args>` runs `antctl <args>` through the launcher on PATH and
// prints what came back, `write <file> <text>` writes a file in your colony (`\n` for a new line),
// `bye` exits, and `ctrl-c` exits as the stop key does (130). The end of its input exits too.
const interactive = args[0] === '--interactive';
if (interactive) {
  const contextFile = arg('--context');
  const hasContext = contextFile !== undefined && existsSync(contextFile);
  keepEnv();
  const record = sessions ? path.join(sessions, `${session}.json`) : undefined;
  const kept =
    record && existsSync(record)
      ? JSON.parse(readFileSync(record, 'utf8'))
      : { usage: { input: 0, output: 0 } };
  kept.usage ??= { input: 0, output: 0 };
  const count = (input) => {
    kept.usage.input += input;
    kept.usage.output += 3;
    if (!record) return;
    mkdirSync(sessions, { recursive: true });
    writeFileSync(record, JSON.stringify({ ...kept, session, mode: 'interactive' }));
  };
  count(hasContext ? readFileSync(contextFile, 'utf8').length : 0);
  // The start-up context it was given, beside its sessions as `fake-context/<session>.md`, for the
  // tests to read what a real tool would have followed (P12 phase 10).
  if (hasContext && sessions) {
    const contexts = path.join(path.dirname(sessions), 'fake-context');
    mkdirSync(contexts, { recursive: true });
    writeFileSync(path.join(contexts, `${session}.md`), readFileSync(contextFile, 'utf8'));
  }
  const script = sessions ? path.join(path.dirname(sessions), 'desk-script.json') : undefined;
  const answers = script && existsSync(script) ? JSON.parse(readFileSync(script, 'utf8')) : {};
  console.log(
    `DESK session=${session} resumed=${resumed} token=${process.env[tokenEnv] === undefined ? 'none' : 'set'} context=${hasContext ? 'yes' : 'no'} setting=${process.env.FAKE_SETTING ?? 'none'}`,
  );
  const step = (line) => {
    const word = line.trim();
    if (word === '') return;
    if (word === 'bye') process.exit(0);
    if (word === 'ctrl-c') process.exit(130);
    count(word.length);
    if (Array.isArray(answers[word])) {
      console.log(`ANSWERING ${word}`);
      for (const one of answers[word]) step(one);
      return;
    }
    if (word.startsWith('run ')) {
      const argv = words(word.slice(4));
      const result = antctl(argv, true);
      const said = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().split(/\r?\n/).join(' | ');
      console.log(`RAN ${argv.slice(0, 2).join(' ')} exit=${result.status} ${said}`);
      return;
    }
    if (word.startsWith('write ')) {
      const [, file, ...rest] = word.split(' ');
      const target = path.join(process.env[homeEnv] ?? '.', ...file.split('/'));
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, rest.join(' ').replaceAll('\\n', '\n'));
      console.log(`WROTE ${file}`);
      return;
    }
    console.log(`TOOL GOT ${word}`);
  };
  let typed = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    typed += chunk;
    const lines = typed.split('\n');
    typed = lines.pop() ?? '';
    for (const line of lines) step(line);
  });
  process.stdin.on('end', () => {
    step(typed);
    process.exit(0);
  });
}

let input = '';
if (!interactive) process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
  if (takeover || interactive) return;
  if (mode === 'quiet') {
    setTimeout(() => {}, 600_000);
    return;
  }
  if (mode === 'spin') {
    // One line, then busy without a word: the CPU says it works.
    emit({ type: 'session', id: session });
    for (;;) Math.sqrt(Math.random());
  }
  if (mode === 'prompt') {
    // Asks something on its terminal and waits, idle.
    process.stdout.write('Overwrite config.json? [y/N]\n');
    setTimeout(() => {}, 600_000);
    return;
  }
  if (mode === 'fail') {
    process.stderr.write("error: unexpected argument '--frob' found\n");
    process.exit(2);
  }
  if (sessions) {
    mkdirSync(sessions, { recursive: true });
    const file = path.join(sessions, `${session}.json`);
    const kept = resumed && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    status = /fake:status=([a-z-]+)/.exec(input)?.[1] ?? kept.status ?? 'done';
    outputs = /fake:outputs=(.+)$/m.exec(input)?.[1]?.trim() ?? kept.outputs ?? 'none';
    late = /fake:late=([A-Za-z0-9._-]+)/.exec(input)?.[1] ?? kept.late;
    writeFileSync(file, JSON.stringify({ session, mode, status, late, outputs }));
    // Every prompt it was given, for the tests to read, beside its sessions (cleanup leaves it).
    const inputs = path.join(path.dirname(sessions), 'fake-inputs');
    mkdirSync(inputs, { recursive: true });
    appendFileSync(
      path.join(inputs, `${session}.jsonl`),
      `${JSON.stringify({ resumed, input })}\n`,
    );
  }
  emit({ type: 'session', id: session });
  // `fake:touch=<file>` in its prompt (any number of them): it writes each file in its working
  // folder (P08 phase 5).
  for (const [, touch] of input.matchAll(/fake:touch=(\S+)/g)) {
    writeFileSync(path.join(process.cwd(), touch), `written by ${session}\n`);
  }
  // `fake:late=<file>`: writes that file only on a later turn of the session (the redo turn, P19 point 10).
  if (late && resumed && !existsSync(path.join(process.cwd(), late)))
    writeFileSync(
      path.join(process.cwd(), late),
      `written late by ${session}
`,
    );
  // `fake:once=<file>`: writes that file unless it is already there (a later run changes nothing).
  for (const [, once] of input.matchAll(/fake:once=([A-Za-z0-9._-]+)/g)) {
    if (!existsSync(path.join(process.cwd(), once)))
      writeFileSync(
        path.join(process.cwd(), once),
        `written by ${session}
`,
      );
  }
  // `fake:rm=<file>`: removes that file from its working folder (P16 phase 2).
  const removed = /fake:rm=(\S+)/.exec(input)?.[1];
  if (removed) rmSync(path.join(process.cwd(), removed), { force: true });
  // `fake:doc=<file>`: writes that file in its task's outputs folder (P11 phase 4).
  const doc = /fake:doc=(\S+)/.exec(input)?.[1];
  const outputsDir = process.env[homeEnv.replace(/COLONY$/, 'OUTPUTS')];
  if (doc && outputsDir) writeFileSync(path.join(outputsDir, doc), `written by ${session}\n`);
  // `fake:install=<VAR>`: a pnpm-style install, its package hard-linked from the store <VAR> names.
  const install = /fake:install=(\S+)/.exec(input)?.[1];
  if (install && process.env[install]) {
    const stored = path.join(process.env[install], 'pkg', 'data.bin');
    mkdirSync(path.dirname(stored), { recursive: true });
    if (!existsSync(stored)) writeFileSync(stored, Buffer.alloc(256 * 1024, 7));
    const into = path.join(process.cwd(), 'node_modules', 'pkg');
    mkdirSync(into, { recursive: true });
    linkSync(stored, path.join(into, 'data.bin'));
  }
  // `fake:mkdir=<dir>`: makes `<dir>/x.txt` in its working folder, as an install would, unless it's there.
  const made = /fake:mkdir=(\S+)/.exec(input)?.[1];
  if (made && !existsSync(path.join(process.cwd(), made, 'x.txt'))) {
    mkdirSync(path.join(process.cwd(), made), { recursive: true });
    writeFileSync(path.join(process.cwd(), made, 'x.txt'), `made by ${session}\n`);
  }
  // `fake:cat=<file>`: shows the file in its working folder as an action.
  const cat = /fake:cat=(\S+)/.exec(input)?.[1];
  if (cat) {
    const file = path.join(process.cwd(), cat);
    emit({
      type: 'action',
      kind: 'command',
      text: `cat ${cat}: ${existsSync(file) ? readFileSync(file, 'utf8') : 'none'}`,
    });
  }
  // `fake:lesson=<word>`: writes a lesson holding the word with `antctl lesson add` (P09 phase 2).
  const lesson = /fake:lesson=([A-Za-z0-9-]+)/.exec(input)?.[1];
  // With `fake:propose` it's proposed for everyone at once (P09 phase 5).
  const propose = /fake:propose\b/.test(input) ? ['--propose'] : [];
  if (lesson) {
    antctl(['lesson', 'add', `lesson-${lesson}`, '--text', `marker-${lesson}`, ...propose]);
  }
  // `fake:decide=<answer>` in its prompt or its start-up context (e.g. its person.md): answers the
  // first request its prompt says how to decide (P09 phase 5).
  const contextFile = dir ? path.join(dir, 'context.md') : undefined;
  const contextText =
    contextFile && existsSync(contextFile) ? readFileSync(contextFile, 'utf8') : '';
  const decide = /fake:decide=([a-z]+)/.exec(`${input}\n${contextText}`)?.[1];
  const request = /antctl answer ([0-9a-f]{6,}) /.exec(input)?.[1];
  if (decide && request) antctl(['answer', request, decide]);
  // `fake:server`: leaves a build server running, its pid beside its sessions in `server.pid`.
  if (/fake:server\b/.test(input) && sessions) {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
      stdio: 'ignore',
      detached: true,
    });
    child.unref();
    writeFileSync(path.join(path.dirname(sessions), 'server.pid'), String(child.pid));
  }
  if (mode === 'totals') {
    // The session's running totals, as Codex gives them; none on the first turn, as if they
    // couldn't be read.
    if (resumed) emit({ type: 'usage', totals: { input: 1000, output: 500 } });
  } else {
    emit({
      type: 'usage',
      input: input.length,
      output: 7,
      // A limit without a reset time, its window reported used up.
      ...(mode === 'limit-window'
        ? {
            windows: [
              { name: 'five_hour', period: '5h', used: 1, resetsAt: '2030-01-02T00:00:00.000Z' },
            ],
          }
        : {}),
    });
  }
  // `script.json` beside its sessions (P11 phase 9): a scripted reading of its flows. Each rule
  // whose `when` texts are all in its prompt or start-up context runs its `antctl` calls.
  const scriptFile = sessions ? path.join(sessions, 'script.json') : undefined;
  if (scriptFile && existsSync(scriptFile)) {
    const seen = `${input}
${contextText}`;
    // A rule may also hold `unless` texts that keep it from running, and `write`: files to write in
    // its outputs folder first (P11 phase 11); `{outputs}` in a file or a call names that folder.
    // `save`: files to write in your colony (P12 phase 10), each shown as a write action, as a real
    // tool's file edits are, so file history counts it as this run's.
    const filled = (text) => text.replaceAll('{outputs}', outputsDir ?? '');
    for (const rule of JSON.parse(readFileSync(scriptFile, 'utf8'))) {
      if ((rule.unless ?? []).some((text) => seen.includes(text))) continue;
      if (rule.when.every((text) => seen.includes(text))) {
        for (const [file, text] of rule.write ?? []) {
          if (!outputsDir) continue;
          const at = path.join(outputsDir, file);
          mkdirSync(path.dirname(at), { recursive: true });
          writeFileSync(at, filled(text));
        }
        for (const [file, text] of rule.save ?? []) {
          const home = process.env[homeEnv];
          if (!home) continue;
          const at = path.join(home, ...file.split('/'));
          mkdirSync(path.dirname(at), { recursive: true });
          writeFileSync(at, text);
          emit({ type: 'action', kind: 'tool', text: `Write ${file}`, writes: [at] });
        }
        for (const argv of rule.run ?? []) antctl(argv.map(filled));
      }
    }
  }
  // `fake:answer` in its prompt: it answers as a main session would (P11 phase 3), running
  // `antctl status --json` and saying how many goals there are, as its last answer.
  if (/fake:answer\b/.test(input)) {
    const result = antctl(['status', '--full', '--json']);
    let count = 'unknown';
    try {
      count = String(JSON.parse(result.stdout).goals.length);
    } catch {
      // Not JSON: the call was refused.
    }
    emit({ type: 'final', text: `There are ${count} goals.` });
    return;
  }
  switch (mode) {
    case 'print-report':
      emit({ type: 'final', text: `Here is my report.\n\n${reportText()}` });
      break;
    case 'report': {
      const result = report([
        '--status',
        'done',
        '--summary',
        'check passed',
        '--outputs',
        outputs,
        '--unsure',
        'none',
        '--next',
        'none',
      ]);
      emit({
        type: 'final',
        text: result.status === 0 ? 'reported' : `report failed: ${result.stderr}`,
      });
      break;
    }
    case 'bad-report': {
      const result = report(['--status', 'finished', '--summary', 'check passed']);
      emit({ type: 'final', text: `refused: ${(result.stderr || result.stdout).trim()}` });
      break;
    }
    case 'other-task': {
      // An agent can't name another task: the report is stored against its own run.
      const result = report([
        '--status',
        'done',
        '--summary',
        'check passed',
        '--outputs',
        'none',
        '--unsure',
        'none',
        '--next',
        'none',
        '--task',
        'someone-elses',
      ]);
      emit({ type: 'final', text: (result.stderr || result.stdout).trim() });
      break;
    }
    case 'silent':
      emit({ type: 'final', text: 'I did what you asked.' });
      break;
    case 'redo':
    case 'totals':
      emit({ type: 'final', text: resumed ? reportText() : 'Done, I think.' });
      break;
    case 'limit-window':
      emit({ type: 'limit', message: '5-hour usage limit reached' });
      process.exit(1);
      break;
    case 'limit':
      emit({
        type: 'limit',
        resetAt: '2030-01-01T00:00:00.000Z',
        message: "You've hit your limit",
      });
      process.exit(1);
      break;
    case 'login':
      emit({ type: 'error', kind: 'login', message: 'Not logged in' });
      process.exit(1);
      break;
    case 'secret':
      emit({
        type: 'action',
        kind: 'command',
        text: `echo sk-${'a'.repeat(30)} ${process.env[tokenEnv]}`,
      });
      emit({ type: 'final', text: reportText() });
      break;
    case 'edit': {
      // Writes two files in your colony; its actions show only the first (P05 phase 8).
      const knowledge = path.join(process.env[homeEnv] ?? '.', 'knowledge');
      mkdirSync(knowledge, { recursive: true });
      const shown = path.join(knowledge, 'shown.md');
      writeFileSync(shown, 'written by the run\n');
      emit({ type: 'action', kind: 'tool', text: `Write: ${shown}`, writes: [shown] });
      writeFileSync(path.join(knowledge, 'hidden.md'), 'written quietly\n');
      emit({ type: 'action', kind: 'command', text: 'node make-notes.js' });
      emit({ type: 'final', text: reportText() });
      break;
    }
    case 'env':
      keepEnv();
      emit({ type: 'final', text: `ENV ${JSON.stringify(process.env)}\n${reportText()}` });
      break;
    case 'leak': {
      // Echoes the variable `fake:leak=<name>` in its prompt names: in its output, in a file in
      // your colony and in its report (P08 phase 4).
      keepEnv();
      const name = /fake:leak=([A-Za-z0-9_.-]+)/.exec(input)?.[1] ?? '';
      const value = process.env[name] ?? 'none';
      emit({ type: 'action', kind: 'command', text: `echo ${value}` });
      const file = path.join(process.env[homeEnv] ?? '.', 'team', 'knowledge', 'leak.md');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `the value: ${value}\n`);
      emit({ type: 'action', kind: 'tool', text: `Write: ${file}`, writes: [file] });
      report(DONE(`the value is ${value}`));
      emit({ type: 'final', text: 'reported' });
      break;
    }
    case 'request':
    case 'request-stay': {
      // Asks you and ends its turn as told; or goes on after it.
      const result = antctl(['request', 'you', 'Which colour?']);
      if (mode === 'request-stay') {
        setTimeout(() => {}, 600_000);
        return;
      }
      emit({ type: 'final', text: `asked: ${(result.stdout || result.stderr).trim()}` });
      break;
    }
    case 'wait-go': {
      // Its first turn waits for `go` in its task folder; a later one reports.
      if (resumed) {
        report(DONE('got the message'));
        emit({ type: 'final', text: 'reported' });
        break;
      }
      const go = path.join(dir ?? '.', 'go');
      const wait = setInterval(() => {
        if (!existsSync(go)) return;
        clearInterval(wait);
        emit({ type: 'final', text: 'still working' });
      }, 50);
      return;
    }
    case 'memory': {
      // Writes a lesson into ana's folder; its actions show it.
      const file = path.join(process.env[homeEnv] ?? '.', 'persons', 'ana', 'memory', 'bare.md');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, 'written by a bare run\n');
      emit({ type: 'action', kind: 'tool', text: `Write: ${file}`, writes: [file] });
      report(DONE('wrote it'));
      emit({ type: 'final', text: 'reported' });
      break;
    }
    case 'refuse':
      // Its tool refused one of its actions; it still reports.
      emit({ type: 'refusal', text: 'Bash: rm -rf build (denied)' });
      report(DONE('did the rest'));
      emit({ type: 'final', text: 'reported' });
      break;
    case 'leftover': {
      // Starts a process of its own that outlives it, stays silent a while (long enough for the
      // daemon's watcher to see it under load), then reports.
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
        stdio: 'ignore',
        detached: true,
      });
      child.unref();
      if (sessions)
        writeFileSync(path.join(path.dirname(sessions), 'leftover.pid'), String(child.pid));
      setTimeout(() => {
        report(DONE('left something running'));
        emit({ type: 'final', text: 'reported' });
      }, 8000);
      return;
    }
    case 'hang': {
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], {
        stdio: 'ignore',
      });
      if (dir) writeFileSync(path.join(dir, 'grandchild.pid'), String(child.pid));
      setTimeout(() => {}, 600_000);
      return;
    }
    default:
      emit({ type: 'final', text: `unknown mode ${mode}` });
  }
});
