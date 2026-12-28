// for: works towards a goal round by round: a check runs each round, one agent decides what is next, others do it
// fits: how many rounds a job takes, and what each one does, only shows on the way
const CHECK = 'npm test';
const DECIDES = 'claude-code/opus';
const WORKS = 'claude-code/sonnet';

const done = [];
let failed = 0;
for (let round = 1; ; round++) {
  group(`round ${round}`);
  const now = await cmd(CHECK, { label: 'check' });
  failed = now.ok ? 0 : failed + 1;
  const next = await agent(
    `Goal: ${input}\n\nThe check \`${CHECK}\` ${now.ok ? 'passes' : `fails, ${failed} rounds in a row`}. The end of what it printed:\n${now.text.slice(-4000)}\n\nDone so far:\n${done.join('\n') || 'nothing'}\n\nLook at the files themselves, not only at this list. Is the goal reached? If not, name the next jobs, in order. No jobs when nothing sensible is left to try.`,
    {
      who: DECIDES,
      tools: 'read',
      changes: true,
      gives: { reached: 'yes/no', why: 'text', jobs: ['text'] },
      label: 'decide',
    },
  );
  if (next === null) throw new Error('nobody could decide what is next');
  if (next.reached && now.ok) return next.why;
  const jobs = next.jobs.filter((one) => one.trim() !== '');
  if (jobs.length === 0) throw new Error(`not reached, and nothing left to try: ${next.why}`);
  for (const job of jobs) {
    const did = await agent(
      `${job}\n\nIt is one step towards: ${input}\nEnd with what you did, in at most 3 lines.`,
      { who: WORKS, tools: 'full', label: 'work' },
    );
    done.push(`- round ${round}: ${job.slice(0, 200)}: ${(did ?? 'failed').slice(0, 400)}`);
  }
}
