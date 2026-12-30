# Flows written as a script

In a [flow of steps](flows.md) you know the steps before the work starts. Sometimes you don't: how many parts there are, who should look next, or whether another round is needed comes out of the work itself. For that, write the flow as a script. It is a short piece of JavaScript that says what is asked of whom, and decides what comes next from the answers.

You rarely write one yourself. Ask your agent session for what you want, and it writes the script and starts it.

## An example

```js
// for: finds and fixes spelling mistakes in the docs
const files = await agent('Which files in docs/ have spelling mistakes?', {
  who: 'claude-code/haiku',
  gives: ['text'],
});

await all(files.map((file) =>
  agent(`Fix the spelling mistakes in ${file}. Change nothing else.`, {
    who: 'claude-code/haiku',
    tools: 'edit',
  }),
));

const review = await agent('Did these changes alter the meaning of anything? Say where.', {
  who: 'claude-code/sonnet',
  changes: true,
});
return review;
```

Run it once from a file, or save it and start it by its name:

```sh
antctl flow start -f fix-spelling.js
cat fix-spelling.js | antctl create flow fix-spelling -f -
antctl flow start fix-spelling
```

## What a script can use

| Line                          | What it does                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------------- |
| `agent(text, { … })`          | Gives a job to an agent and gives back its answer. `null` when it failed twice.                      |
| `open(who, { does })`         | An agent that keeps its conversation: `await a.say('…')`, as often as you want.                      |
| `cmd(command)`                | Runs a command: `{ ok, exit, text }`.                                                                |
| `ask(question, { answers })`  | Asks you: `{ answer, note }`. With `after: '30m', then: 'yes'` it goes on by itself.                 |
| `wait('20m')`                 | Waits (`s`, `m`, `h` or `d`) and gives `{ waited: '20m' }`. Nothing runs and no tokens are used.     |
| `part(name, inputs)`          | Runs one of your ready parts, see below.                                                             |
| `all([…])`, `first([…])`      | Waits for all, or takes the first that gives something and stops the others.                         |
| `merge([…])`                  | Joins the work of agents that had a copy of the folder.                                              |
| `group(name)`, `log(text)`    | A heading and a line for whoever watches.                                                            |
| `input`                       | What you gave with `--input`.                                                                        |

What an agent can be given:

| Option    | What it says                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------ |
| `who`     | A model or one of your agents.                                                                                           |
| `tools`   | `none`, `read`, `edit`, `shell` or `full`. A model without it may only read.                                             |
| `gives`   | The shape of the answer: `'text'`, `'number'`, `'yes/no'`, `'small\|big'`, `['text']`, `{ file: 'text', 'why?': 'text' }`. |
| `effort`  | `low` to `max`.                                                                                                          |
| `label`   | Its name in the list of steps.                                                                                           |
| `changes` | `true`: it is given what the flow changed so far.                                                                        |
| `shared`  | `true`: it may write in the folder while others do.                                                                      |
| `copy`    | `true`: it works in a copy of the folder as it is now. Needs git.                                                        |
| `in`      | The answer of an agent with a copy: it works in the same one.                                                            |

The script itself has no files, no network, no clock and no random numbers. Use `cmd` for those.

## Round by round, until it is done

A script can loop: ask an agent what is next, have it done, check, and ask again. It stops when your script says so. Copy the example `until-done` and set its check and models at the top:

```sh
antctl flow start until-done --input "All tests pass and the export page handles an empty list"
```

Each round runs the check, one agent decides whether the goal is reached and what is still to do, and others do it. It ends well only when that agent says so and the check passes. When nothing sensible is left to try, the run is held with the reason.

## Waiting

`wait` takes a time, also one an agent gave: `wait(next.lookAgainIn)`. To wait for something outside, such as a build on a server, run a command, wait, and look again. Your script says which result means "not yet":

```js
for (;;) {
  const build = await cmd('gh pr checks 12', { shared: true, label: 'look' });
  if (build.exit !== 8) return build.text; // 8: still at work
  await wait('5m');
}
```

`wait` also limits time: `await first([cmd('npm test'), wait('10m')])`.

A waiting run shows when it goes on, e.g. `waits until 14:20`. The time is set when the wait is first reached, so a restart changes nothing, and a computer that slept past it goes on when it wakes. A wait uses no place at work and no turn in the folder. `antctl flow stop` ends it. While a run is held, or after `antctl stop --all`, the time goes on and what comes next waits. Giving the run another script drops an open wait.

## Long runs and budgets

A run is held after 1,000 steps, so a script that never ends stops. `antctl answer <run> go` gives it 1,000 more, as often as you want.

Nothing limits the tokens of a run unless you say so:

```sh
antctl flow start until-done --input "…" --budget 2M
```

When the agents of the run have used that many, no new agent starts; those at work finish, then the run is held and says how much was used. Commands still run. A job that an agent of the run hands out may still start while that agent is at work, but once the run is held for its budget, no job or wake of it starts until `antctl answer <run> go`, which gives the same amount again. A run can go a little over, since tokens are counted when an agent ends. Counted are input, output and cache writes, not cached reads, and the flows that are part of the run count too. `antctl flow show` tells where it stands.

## Working at the same time

At most six steps of a run work at once. `--at-once 3` changes that for one run, and `at_once` under `[flows]` in `antctl.toml` for all; 0 means no limit. Agents that only read work side by side. Agents that may write, and commands, take turns, so nobody tests a half-made change.

To let several write at the same time, give each a copy and join them:

```js
const [a, b] = await all([
  agent('Build the export page', { who: 'claude-code/sonnet', tools: 'edit', copy: true }),
  agent('Build the import page', { who: 'claude-code/sonnet', tools: 'edit', copy: true }),
]);
const joined = await merge([a, b]);
for (const conflict of joined.conflicts) {
  await agent('Solve the merge conflict in this folder.', { who: 'claude-code/sonnet', tools: 'edit', in: conflict });
  await merge([conflict]);
}
```

The changes land in your folder uncommitted, as if they had been made there. A file or folder of yours that git ignores is never written over: the copy's version is left out, and `joined.kept` names it.

## Checked before it starts

`antctl flow check` and `antctl flow start` read the script before it runs. A model you do not have, an option a call does not take, `require` and `import` are errors, each with its line. A name the script works out while it runs cannot be checked, and the check says so. `antctl flow start -f <file> --dry-run` shows this, whom the script names and whether its plan may change, and starts nothing. `--force` starts a script with an unknown model or option anyway, but never one that is not valid JavaScript or that uses `require` or `import`.

## When something goes wrong

- **You stop the helper, or the computer restarts.** The run goes on where it was. A turn that was done is not run or paid again.
- **An agent fails.** It is tried once more. Then the script gets `null` and decides.
- **The script has a mistake.** When its plan may change (see below), its lead repairs it and the run goes on. Otherwise the run is held with the line and the reason. Everything done is kept. Repair it and go on:

```sh
antctl flow output <run> --script > fixed.js
antctl flow change <run> -f fixed.js --dry-run   # what it keeps
antctl flow change <run> -f fixed.js
```

- **It ran for 1,000 steps, or used its budget.** It is held; `antctl answer <run> go` goes on.
- **The work must pass a check.** `--check "npm test"` runs it at the end. The run is only done when it passes.

## Letting the plan change while it runs

An agent may see that the plan is wrong for the job. In a script started with `-f`, it can say so. A lead then decides: go on, stop, or give a new script that starts from what is done. This works while you are away, and you are told afterwards: `flow show`, `wait` and the UI name the steps that were added, dropped or reworded, and `antctl flow output <run> --script --diff` shows the whole difference. It happens at most three times in a run (`max_changes` under `[flows]` in `antctl.toml`, where `lead` also names who decides for every run).

A flow you saved runs as you wrote it. `--may-change` allows it for one run, and the line `// may change` at the top for every run. `--keep-plan` turns it off for a script started with `-f`. `--lead claude-code/opus` names who decides.

If you name nobody, the person that started the flow leads. If no person did, it is the strongest model that the script itself names and that is ready. Only another model from the script can take over from it, so a script of cheap models never gets a costly one. If none is ready, a broken script is held for you, and after a doubt the run goes on. `antctl flow show <run>` says which model changed the plan.

## Parts: your ready ways of working

You may already have a good way to do one thing, for example clicking through the app in a real browser. Say what it does and when it belongs, and other work can take it in:

```toml
[[step]]
id = "browser"
cmd = "npx playwright test"
for = "clicks through every screen in a real browser"
fits = "something a person sees on a screen could have changed"
important = true
```

`for` and `fits` also work for a whole flow, before its first step, and as `// for:` and `// fits:` at the top of a script. `projects = ["shop"]` keeps a part to some projects.

Agents with a job in the project see the list. They judge whether the job needs the part: a job that only removes comments doesn't need a browser. With `important = true`, an agent that leaves it out must say why in its result.

```sh
antctl flow parts                       # the parts of this project
antctl flow start my-flow/browser       # run one by itself
```

In a script it is `await part('my-flow/browser')`.

## Lines at the top of a script

| Line                                  | What it says                                                      |
| ------------------------------------- | ----------------------------------------------------------------- |
| `// for: …`, `// fits: …`             | What it does and when it belongs; makes it a part.                |
| `// important`, `// projects: a, b`   | As above.                                                         |
| `// input: …`                         | The input when you give none.                                     |
| `// at once: 3`                       | How many steps work at the same time.                             |
| `// starts: 0 7 * * 1-5 in shop`      | A schedule: minute, hour, day, month, weekday, then the project.  |
| `// may change`, `// lead: <who>`     | Its plan may change while it runs, and who decides.               |
