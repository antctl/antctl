// for: a lead reads what changed, sends out as many reviewers as it takes, and checks what they found
// fits: a change is large or risky enough that one look could miss something
const CHEAP = 'claude-code/haiku';
const STRONG = 'claude-code/sonnet';

group('split');
const diff = await cmd('git diff HEAD', { shared: true });
if (diff.text.trim() === '')
  return 'Nothing changed since the last commit, so there is nothing to review.';
const looks = await agent(
  `Read these changes and say which separate looks they need: only as many as they are worth, at most five, each for one kind of mistake in named files.\n\n${diff.text.slice(0, 60000)}`,
  { who: STRONG, gives: [{ name: 'text', look: 'text' }], label: 'lead' },
);
if (looks === null) throw new Error('nobody could split the review');

group('look');
const found = await all(
  looks.map((one) =>
    agent(
      `Review what changed in this folder since the last commit (its changes are given to you). Look only for this: ${one.look}\nGive each real mistake with its file and how it goes wrong. None is a good answer.`,
      {
        who: CHEAP,
        gives: [{ file: 'text', mistake: 'text', how: 'text' }],
        changes: true,
        label: one.name,
      },
    ),
  ),
);
const mistakes = found.filter((one) => one !== null).flat();
const missed = found.filter((one) => one === null).length;
if (missed > 0) log(`${missed} of ${looks.length} looks gave nothing`);
if (mistakes.length === 0) return `${looks.length - missed} looks, no mistake found.`;

group('check');
return await agent(
  `Reviewers found these mistakes. Read the code for each and try to show it is wrong; keep only what is real, worst first, each with its file and the smallest fix.\n\n${JSON.stringify(mistakes, null, 2)}`,
  { who: STRONG, label: 'judge' },
);
