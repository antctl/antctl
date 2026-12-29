// P30 point 2 (docs/plans/P30-r09-fixes.md): what "needs you" counts (FR-12.36) and what a merge does
// to its task's items (FR-06.24, FR-06.25). Needs you counts decisions, requests, questions and held
// tasks ("waits for you"); reports and notices of finished work are listed under finished; a merge clears its task's
// items, an undo records itself, and a second merge after an undo applies the change again.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MERGE_EVENTS } from '../src/ledger/ledger.js';
import { withCore } from './goal-helpers.js';
import {
  askedQuestion,
  finishedGit,
  finishedIn,
  heldTask,
  withGit,
  type Finished,
} from './p30-helpers.js';

interface Item {
  id: string;
  kind: string;
  standing: string;
  text: string;
  command: string;
  decideId?: string;
  request?: string;
  task: string | null;
}

const inboxJson = async (home: string): Promise<Item[]> =>
  JSON.parse((await withGit(home, ['inbox', '--json'])).stdout) as Item[];

const needsYou = async (home: string): Promise<number> =>
  (JSON.parse((await withGit(home, ['status', '--json'])).stdout) as { needsYou: number }).needsYou;

const mergedRows = (f: Finished) =>
  withCore(f.home, async (ledger) =>
    (await ledger.history({ type: MERGE_EVENTS.merged })).filter(
      (row) => (row.body as { task?: string }).task === f.task,
    ),
  );

describe('what "needs you" counts (FR-12.36, P30 point 2)', () => {
  it('two jobs finished cleanly: status says nothing needs you, and inbox lists their reports under finished', async () => {
    const f = await finishedGit({ title: 'job one', file: 'a.txt' });
    const second = await finishedIn(f.home, f.repo, f.main, { title: 'job two', file: 'b.txt' });
    expect(await needsYou(f.home)).toBe(0);
    const status = (await withGit(f.home, ['status'])).stdout;
    expect(status).not.toMatch(/^waits for you/m);
    expect(status).not.toMatch(/^to decide/m);
    expect(status).toMatch(/^done since you last looked \(2\)/m);
    const inbox = (await withGit(f.home, ['inbox'])).stdout;
    expect(inbox).toMatch(/^waits for you: nothing$/m);
    expect(inbox).toMatch(/^finished: \d+ items?$/m);
    const [needs, finished] = inbox.split(/^finished:.*$/m);
    expect(needs).not.toContain('task ');
    expect(finished).toContain(`task ${f.short}`);
    expect(finished).toContain(`task ${second.short}`);
    // Each item says what to do next, not what to answer.
    expect(finished).toMatch(/next: antctl diff/);
    for (const item of await inboxJson(f.home)) expect(item.standing).toBe('finished');
  });

  it('a request an agent raised counts, with its question word for word and the id answer takes', async () => {
    const f = await finishedGit();
    const question = 'Which database should the shop use, and is SQLite enough? (yes/no)';
    const asked = await askedQuestion(f.home, question);
    // The finished job is not counted; the request is.
    expect(await needsYou(f.home)).toBe(1);
    const inbox = (await withGit(f.home, ['inbox'])).stdout;
    expect(inbox).toMatch(/^waits for you: 1 item$/m);
    const request = inbox.split(/^finished:.*$/m)[0]!;
    expect(request).toContain(question);
    expect(request).toContain(`${asked.request.slice(-8)}  `);
    expect(request).toContain(`antctl answer ${asked.request.slice(-8)} "<answer>"`);
    const items = await inboxJson(f.home);
    const item = items.find((one) => one.kind === 'request')!;
    expect(item.standing).toBe('needs-you');
    expect(item.decideId).toBe(asked.request);
    expect(item.text).toBe(question);
    // The id it shows is the one answer takes: answering with it works.
    const answered = await withGit(f.home, ['answer', asked.request.slice(-8), 'SQLite']);
    expect(answered.code, answered.stderr).toBe(0);
    expect(await needsYou(f.home)).toBe(0);
  });

  it('answer takes the id of the task that asked, which is the one the UI shows', async () => {
    const f = await finishedGit();
    const asked = await askedQuestion(f.home, 'Which database?');
    // What the task says names the command that answers.
    const task = (await withGit(f.home, ['task', asked.short])).stdout;
    expect(task).toContain(`antctl answer ${asked.request.slice(-8)} "<answer>"`);
    const answered = await withGit(f.home, ['answer', asked.short, 'SQLite']);
    expect(answered.code, answered.stderr).toBe(0);
    expect(answered.stdout).toContain(`request ${asked.request.slice(-8)} is answered`);
    const request = await withCore(f.home, (ledger) => ledger.request(asked.request));
    expect(request?.answer).toBe('SQLite');
    // Answered once: the task asks nothing now.
    const again = await withGit(f.home, ['answer', asked.short, 'SQLite']);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain(`task ${asked.short} asks nothing now`);
  });

  it('a waiting-decision task quotes the question as asked, and infers nothing about it (FR-12.36)', async () => {
    const f = await finishedGit();
    const question = 'ok?';
    const asked = await askedQuestion(f.home, question, 'tidy the config files');
    const task = (await withGit(f.home, ['task', asked.short])).stdout;
    expect(task).toContain('state: waiting-decision');
    expect(task).toContain(`it asks: ${question}`);
    const status = (await withGit(f.home, ['status'])).stdout;
    expect(status).toMatch(/^waits for you \(1\)$/m);
    expect(status).toContain(`  ${asked.request.slice(-8)}  ana: ${question}\n`);
    expect(status).toContain('  answer one: antctl answer <id> "<answer>"\n');
    // It never says what the question is "about".
    expect(status + task).not.toMatch(/\babout\b.*\b(config|database|merge)\b/i);
  });

  it('a held task is ended work to decide, not a live wait: it does not count as needing you', async () => {
    const f = await finishedGit();
    const task = await heldTask(f.home);
    expect(await needsYou(f.home)).toBe(0);
    const items = await inboxJson(f.home);
    const held = items.filter((one) => one.task === task);
    expect(held.length).toBeGreaterThan(0);
    expect(held.every((one) => one.standing === 'to-decide')).toBe(true);
    const inbox = (await withGit(f.home, ['inbox'])).stdout;
    expect(inbox).toMatch(/^waits for you: nothing$/m);
    expect(inbox).toMatch(/^to decide /m);
    expect(inbox).toContain(`antctl task ${task.slice(-8)} retry|accept|fail|drop`);
  });

  it('only a live wait counts when finished work, a request and a held task are all there at once', async () => {
    const f = await finishedGit();
    await finishedIn(f.home, f.repo, f.main, { title: 'more', file: 'b.txt' });
    await askedQuestion(f.home, 'one question?');
    await heldTask(f.home);
    expect(await needsYou(f.home)).toBe(1);
    const text = (await withGit(f.home, ['status'])).stdout;
    expect(text).toMatch(/^waits for you \(1\)$/m);
    expect(text).toMatch(/^to decide \(1\)$/m);
    expect(text).toMatch(/^done since you last looked \(2\)/m);
  });
});

describe('a merge clears its items, an undo records itself (FR-06.24, P30 point 2)', () => {
  it('merge clears the task’s report and notice from the inbox, and the task shows merged', async () => {
    const f = await finishedGit({ file: 'price.js', content: 'new\n' });
    expect((await inboxJson(f.home)).length).toBeGreaterThan(0);
    const merged = await withGit(f.home, ['merge', f.short]);
    expect(merged.code, merged.stderr).toBe(0);
    expect(await inboxJson(f.home)).toEqual([]);
    expect((await withGit(f.home, ['inbox'])).stdout).toBe('your inbox is empty\n');
    const task = (await withGit(f.home, ['task', f.short])).stdout;
    expect(task).toMatch(/^\s*merge: merged$/m);
    const since = (await withGit(f.home, ['status'])).stdout;
    expect(since).toMatch(/^done since you last looked \(1\)/m);
    expect(since).toContain('nothing to do about them: `antctl tree` lists them');
    expect(since).not.toContain(`antctl merge ${f.short}`);
    expect(await needsYou(f.home)).toBe(0);
  });

  it('a goal whose only task is done and merged is done', async () => {
    const f = await finishedGit();
    await withGit(f.home, ['merge', f.short]);
    const goal = JSON.parse(
      (await withGit(f.home, ['wait', f.short, '--json', '--full'])).stdout,
    ) as {
      goal: string;
    };
    const view = (await withGit(f.home, ['status', goal.goal.slice(-8)])).stdout;
    expect(view).toContain('state: done');
    expect(view).not.toContain('state: in-progress');
  });

  it('merge --undo: the task shows `merge undone` and the inbox notice changes to match', async () => {
    const f = await finishedGit({ file: 'price.js', content: 'new\n' });
    await withGit(f.home, ['merge', f.short]);
    const undone = await withGit(f.home, ['merge', '--undo', f.short]);
    expect(undone.code, undone.stderr).toBe(0);
    expect(undone.stdout).toMatch(/^undid merge /);
    expect(readFileSync(path.join(f.repo, 'price.js'), 'utf8')).toBe('old\n');
    const task = (await withGit(f.home, ['task', f.short])).stdout;
    expect(task).toMatch(/^\s*merge: undone$/m);
    expect(task).toContain(`next: antctl diff ${f.short} · antctl merge ${f.short}`);
    const items = await inboxJson(f.home);
    expect(items.length).toBeGreaterThan(0);
    const notice = items.find((one) => one.kind === 'notice')!;
    expect(notice.text).toMatch(/^merge undone: [0-9a-f]{12} is out of /);
    expect(notice.text).not.toMatch(/^merged /);
    // Finished work again, to be merged again: never counted as needing you.
    expect(items.every((one) => one.standing === 'finished')).toBe(true);
    expect(items.every((one) => one.command.includes(`antctl merge ${f.short}`))).toBe(true);
    expect(await needsYou(f.home)).toBe(0);
  });

  it('merge again after an undo applies the change again: the file is back and a new merged row says reapplied', async () => {
    const f = await finishedGit({ file: 'price.js', content: 'new\n' });
    await withGit(f.home, ['merge', f.short]);
    expect(await mergedRows(f)).toHaveLength(1);
    await withGit(f.home, ['merge', '--undo', f.short]);
    expect(readFileSync(path.join(f.repo, 'price.js'), 'utf8')).toBe('old\n');
    const again = await withGit(f.home, ['merge', f.short]);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toMatch(
      /^merged [0-9a-f]{12} into .+ again, by undoing the undo, as [0-9a-f]{12}$/m,
    );
    expect(readFileSync(path.join(f.repo, 'price.js'), 'utf8')).toBe('new\n');
    const rows = await mergedRows(f);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.body).toMatchObject({ task: f.task, reapplied: true });
    expect((rows[0]!.body as { reapplied?: boolean }).reapplied).toBeUndefined();
    // And the task and inbox say so.
    expect((await withGit(f.home, ['task', f.short])).stdout).toMatch(/^\s*merge: merged$/m);
    expect(await inboxJson(f.home)).toEqual([]);
  });

  it('merge, undo, merge, undo, merge: each merge after an undo re-applies', async () => {
    const f = await finishedGit({ file: 'price.js', content: 'new\n' });
    const file = path.join(f.repo, 'price.js');
    await withGit(f.home, ['merge', f.short]);
    for (let round = 0; round < 2; round++) {
      expect((await withGit(f.home, ['merge', '--undo', f.short])).code).toBe(0);
      expect(readFileSync(file, 'utf8')).toBe('old\n');
      const again = await withGit(f.home, ['merge', f.short]);
      expect(again.code, again.stderr).toBe(0);
      expect(readFileSync(file, 'utf8')).toBe('new\n');
    }
    expect(await mergedRows(f)).toHaveLength(3);
  });

  it('a merge of an already merged task is still refused, not re-applied (FR-06.25)', async () => {
    const f = await finishedGit({ file: 'price.js', content: 'new\n' });
    await withGit(f.home, ['merge', f.short]);
    const second = await withGit(f.home, ['merge', f.short]);
    expect(`${second.stdout}${second.stderr}`).not.toMatch(/again, by undoing/);
    expect(readFileSync(path.join(f.repo, 'price.js'), 'utf8')).toBe('new\n');
    expect(await mergedRows(f)).toHaveLength(1);
  });

  it('since you last looked follows the undo: unmerged again, with its command, then merged again', async () => {
    const f = await finishedGit({ file: 'price.js', content: 'new\n' });
    await withGit(f.home, ['merge', f.short]);
    await withGit(f.home, ['merge', '--undo', f.short]);
    expect((await withGit(f.home, ['status'])).stdout).toContain(`antctl merge ${f.short}`);
    await withGit(f.home, ['merge', f.short]);
    const text = (await withGit(f.home, ['status'])).stdout;
    expect(text).toContain('nothing to do about them: `antctl tree` lists them');
    expect(text).not.toContain(`antctl merge ${f.short}`);
  });
});
