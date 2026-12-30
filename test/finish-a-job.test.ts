// Finishing a job: `antctl undo`, the check tried as a job starts, a start that failed, the short guide,
// a wait for several jobs, what a changed flow script changed, and opening a job's file from the UI.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { gitEnvOf } from '../src/worktrees/git.js';
import { planChange } from '../src/flows/script/changes.js';
import type { Ledger } from '../src/ledger/ledger.js';
import { checkBefore, readBefore } from '../src/runs/check-before.js';
import { noteStartFailed, startFailed } from '../src/runs/start-failed.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { familyName } from '../src/setup/words.js';
import { openFile } from '../src/ui/open-file.js';
import { assign, fleet, withCore } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { finishedGit, git, makeRepo, withGit } from './p30-helpers.js';

const env = Object.fromEntries(
  Object.entries(process.env).filter((one): one is [string, string] => one[1] !== undefined),
);

describe('antctl undo <job>', () => {
  it('takes a merged job back, says so the second time, and refuses one that changed nothing here', async () => {
    const f = await finishedGit({ file: 'price.js', content: 'new\n' });
    const early = await withGit(f.home, ['undo', f.short]);
    expect(early.code).toBe(1);
    expect(early.stderr).toContain('changed nothing in your folder');
    expect((await withGit(f.home, ['merge', f.short])).code).toBe(0);
    expect(readFileSync(path.join(f.repo, 'price.js'), 'utf8')).toBe('new\n');
    const undone = await withGit(f.home, ['undo', f.short]);
    expect(undone.code, undone.stderr).toBe(0);
    expect(readFileSync(path.join(f.repo, 'price.js'), 'utf8')).toBe('old\n');
    expect((await withGit(f.home, ['undo', f.short])).code).toBe(1);
  });
});

describe('the tree says what can be done with a job', () => {
  it('names the job to merge until it is merged, then the command that undoes it', async () => {
    const f = await finishedGit();
    const node = async () =>
      (
        JSON.parse((await withGit(f.home, ['tree', '--json'])).stdout) as {
          nodes: { id: string; merge?: string; undo?: string }[];
        }
      ).nodes.find((one) => one.id === f.task)!;
    expect(await node()).toMatchObject({ merge: f.task });
    await withGit(f.home, ['merge', f.short]);
    const after = await node();
    expect(after.merge).toBeUndefined();
    expect(after.undo).toBe(`antctl undo ${f.short}`);
  });
});

describe('the check tried as the job starts', () => {
  const ran = (code: number | undefined, more = {}) => ({
    code,
    output: '',
    timedOut: false,
    ...more,
  });

  it('tells a command that is not there from one that fails', () => {
    expect(readBefore(ran(0), '')).toEqual({ state: 'passed', why: null });
    expect(
      readBefore(ran(1), "'nmp' is not recognized as an internal or external command,\r\n"),
    ).toEqual({ state: 'cant-run', why: '"nmp" is no command here' });
    expect(readBefore(ran(127), 'check.sh: 1: nmp: not found\n')).toEqual({
      state: 'cant-run',
      why: '"nmp" is no command here',
    });
    expect(readBefore(ran(1), 'one\nError: five() is wrong\n    at x\n')).toEqual({
      state: 'failed',
      why: 'exit 1: Error: five() is wrong',
    });
    expect(readBefore(ran(undefined, { timedOut: true }), '')?.state).toBe('skipped');
  });

  /** The look at `command` in `folder`: the row it recorded and who was told. */
  async function look(folder: string, command: string) {
    const rows: { body: Record<string, unknown>; options: { tell?: string } }[] = [];
    const ledger = {
      hiddenValues: () => [],
      recordHarness: (_type: string, body: Record<string, unknown>, options = {}) => {
        rows.push({ body, options });
        return Promise.resolve();
      },
    } as unknown as Ledger;
    await checkBefore({
      ledger,
      git: gitEnvOf({ home: tempDir(), env, settings: DEFAULT_SETTINGS }),
      task: 'a-task',
      command,
      folder,
      env,
      signal: new AbortController().signal,
    });
    return rows;
  }

  it('runs in a copy with what git leaves out linked in, and changes nothing of yours', async () => {
    const { repo } = makeRepo();
    writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
    mkdirSync(path.join(repo, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(path.join(repo, 'node_modules', 'dep', 'index.js'), 'module.exports = 5;\n');
    // Not committed: the copy is of the folder as it is now.
    writeFileSync(
      path.join(repo, 'look.cjs'),
      "require('node:fs').writeFileSync('made.txt', 'x'); process.exit(require('dep') === 5 ? 0 : 1);\n",
    );
    const before = git(repo, ['status', '--porcelain']);
    const [row] = await look(repo, 'node look.cjs');
    expect(row?.body).toMatchObject({ task: 'a-task', state: 'passed' });
    expect(row?.options.tell).toBeUndefined();
    expect(existsSync(path.join(repo, 'made.txt'))).toBe(false);
    expect(existsSync(path.join(repo, 'node_modules', 'dep', 'index.js'))).toBe(true);
    expect(git(repo, ['status', '--porcelain'])).toBe(before);
    expect(git(repo, ['worktree', 'list']).split('\n')).toHaveLength(1);
  });

  it('tells the assigner when the command is not there, and is left out without git', async () => {
    const { repo } = makeRepo();
    const [row] = await look(repo, 'nmp test');
    expect(row?.body.state).toBe('cant-run');
    expect(row?.body.why).toContain("its check can't run: `nmp test`");
    expect(row?.options.tell).toBe('assigner');
    const [plain] = await look(tempDir(), 'node -v');
    expect(plain?.body.state).toBe('skipped');
  });
});

describe('a start that failed', () => {
  it('is kept once for each reason, and said while the job is queued', async () => {
    const home = await fleet(['ana']);
    const id = await assign(home, ['ana', '--task', 'a job']);
    await withCore(home, async (ledger) => {
      await noteStartFailed(ledger, id, 'too many open files\nmore');
      await noteStartFailed(ledger, id, 'too many open files');
      expect(await ledger.history({ type: 'task.start_failed' })).toHaveLength(1);
      expect(await startFailed(ledger, (await ledger.task(id))!)).toBe('too many open files');
    });
    const status = (await withGit(home, ['status'])).stdout;
    expect(status).toContain("can't start: too many open files");
  });
});

describe('for agents', () => {
  it('guide jobs is short, and an unknown topic is a usage error', async () => {
    const home = await fleet(['ana']);
    const guide = await withGit(home, ['guide', 'jobs']);
    expect(guide.code, guide.stderr).toBe(0);
    expect(guide.stdout.length).toBeLessThanOrEqual(1500);
    for (const word of ['assign', 'wait', 'undo', 'second-opinion']) {
      expect(guide.stdout).toContain(word);
    }
    expect((await withGit(home, ['guide', 'nonsense'])).code).toBe(2);
  });

  it('wait takes several ids: a list in the order given, exit 0 only when all are done', async () => {
    const f = await finishedGit();
    const waited = await withGit(f.home, ['wait', `${f.short},${f.task}`, '--json']);
    expect(waited.code, waited.stderr).toBe(0);
    const list = JSON.parse(waited.stdout) as { id: string; state: string }[];
    expect(list.map((one) => one.id)).toEqual([f.task, f.task]);
    const open = await assign(f.home, ['ana', '--task', 'later']);
    const some = await withGit(f.home, ['wait', f.short, open, '--json', '--timeout', '1s']);
    expect(some.code).toBe(1);
    expect(JSON.parse(some.stdout)).toHaveLength(2);
  });
});

describe('what a changed flow script changed', () => {
  it('names the steps added, dropped and reworded, a dropped review apart', () => {
    const was = [
      "const a = await agent('Write the parser', { label: 'write' });",
      "await agent('Look for faults', { label: 'review', review: 'built-in', who: 'codex/x' });",
      "return await agent('Sum it up', { label: 'sum' });",
    ].join('\n');
    const now = [
      "const a = await agent('Write the parser in JavaScript', { label: 'write' });",
      "return await agent('Ship it', { label: 'ship' });",
    ].join('\n');
    const change = planChange(was, now, []);
    expect(change).toMatchObject({ read: true, reworded: ['write'], added: ['ship'] });
    expect([...change.dropped].sort()).toEqual(['review', 'sum']);
    expect(change.droppedChecks).toEqual(['review']);
  });
});

describe('words a person reads', () => {
  it.each([
    ['claude-code/haiku', 'Claude Haiku'],
    ['claude-code/claude-haiku-4-5-20251001', 'Claude Haiku'],
    ['codex/gpt-6-luna', 'GPT Luna'],
    ['antigravity/gemini-4-hydrogen', 'Gemini Hydrogen'],
  ])('%s is %s, with no version', (lane, words) => {
    expect(familyName(lane)).toBe(words);
  });

  it('a file is not opened over a remote connection, nor one that is gone', async () => {
    const file = path.join(tempDir(), 'run.js');
    expect(await openFile(file)).toContain("isn't there any more");
    writeFileSync(file, '1');
    expect(await openFile(file, { SSH_TTY: '/dev/pts/0' })).toBe(`It is at ${file}`);
  });
});
