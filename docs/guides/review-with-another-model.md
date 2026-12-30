# Have Gemini or GPT review what Claude Code wrote

A model that checks its own work tends to miss what it missed while writing. A model from another vendor looks with other eyes. With antctl one command asks it about a job you have, and a flow does it for every change.

You need [antctl](../getting-started.md) with Claude Code and Antigravity CLI logged in. Any other pair works too.

## For one job

```sh
antctl second-opinion 1a2b3c4d            # another company's model looks at exactly this job's change
antctl second-opinion 1a2b3c4d --by codex/<model>
antctl second-opinion                     # the last finished job in this folder
antctl second-opinion 1a2b3c4d --send     # its findings go back to the author, who fixes them
```

The job has to be done and to have a change. With no id it takes the newest such job of this folder that isn't a review or a flow's step, and names it first. It starts a review of that change, the same that `antctl diff <task>` shows, waits for it and ends with [its exit code](../commands.md#exit-codes-of-wait-and-merge). It starts the background helper when none runs. Ctrl-C leaves the review running. `--json` gives one object with `verdict`, `findings` and `sendBack`.

**Who looks.** A model of another company, of the level of the model that did the job: the plan with the most room first, then the nearest level. The first line names it and how full its plan is. When no other company has a model ready, another model of the author's company looks, never the same one, and it says so. A review doesn't start on a used-up plan: when the plan fills up before the start, it waits. It is refused when every plan is full, and each is named, and when the model you name with `--by` is the author's own or its plan is full. Where [paid use](../commands.md#a-plan-that-is-used-up-and-paid-use) is allowed, a used-up plan counts as usable.

### What comes back

A review ends with a verdict, `approve` or `changes-requested`, and each finding with its file, line and text:

```
done by codex/<model> · 21k tokens
verdict   changes requested, 1 finding
  price.js:14  An item without a count adds nothing to the total.
send them back: antctl second-opinion 1a2b3c4d --send
```

`antctl wait` and `antctl task` show the same. Nothing goes back by itself.

### Send it back

```sh
antctl second-opinion 1a2b3c4d --send
antctl wait <fix>
antctl second-opinion <fix>               # if you want the fix reviewed too
```

`--send` takes the job's id or the review's, and uses the newest review with a verdict. It starts a new job, the fix, for the same author, model and effort, with the first job's task and the findings, and doesn't wait. It never merges. The fix works in the first job's copy; in a new copy made at the commit handed in when that copy is removed; in a fresh copy when the first job is merged already; and in your folder when the first job worked there.

A review of a fix also gets the earlier findings, to check that they are solved. It can be sent back in the same way, and the newest fix counts.

`--send` is refused, with the reason, when there is no review with a verdict, the newest one approves, you add `--by`, the job is being fixed or was fixed already (that job is named), its merge was taken back (merge it again first), or it is a step of a flow that still runs.

### Merge both

```sh
antctl merge <fix>
```

A fix in a copy holds the first job's change too, so this one merge brings in both. Until then `antctl diff <fix>` and the next review show both. A job that worked in your folder has nothing to merge: its fix is there too.

The first job's card says `fixed by <fix>: antctl merge <fix>`, then `merged with <fix>`, and `antctl merge <fix> --undo` takes both back. `antctl merge <first>` is refused and names the newest fix; `antctl merge <first> --commit <commit>`, with the commit the first job handed in, merges it alone. `antctl merge <first> --undo` names the fix when the fix is what was merged. A fix that failed or was dropped changes nothing for the first job. Neither does one that ended with no file changed, because the author sees no fault: the first job's card says `<fix> changed nothing: antctl task <fix>`, where you read why, and you can use `--send` again.

### A review as a job of its own

`second-opinion` is enough for most reviews. To give your own words, or to have someone in your team look, give the review as a job:

```sh
antctl assign --bare --reviews <task>
antctl assign ana --goal <id> --reviews <task>
antctl assign --bare --lane codex/<model> --review built-in --task "Review what I haven't committed."
```

`--reviews` needs no `--task`, and the reviewer sees only that job's change. When there is none, it says there is nothing to review. With `--bare` and no `--lane`, antctl picks the model as `second-opinion` does, except that it takes a full plan when no other is left. Your limits, grants and the companies a project allows hold.

In a script: `agent('look at the sums', { who: 'claude-code/haiku', review: 'built-in' })` gives `{ pass, findings: [{ file, line, what }] }`, or `null` when the reviewer's answer can't be read, also after one more try.

On one computer, a built-in review of a change of a dozen lines took 10 to 20 seconds: about 20,000 tokens on Codex, and 35,000 to 50,000 on Claude Code, most of them re-read from the cache.

## Who reviews

In a flow you name the reviewer. When you name none, your session picks one and tells you before it starts.

| You want | In a flow step | What it is |
|---|---|---|
| The tool's own reviewer | `who = "claude-code/sonnet"` and `review = "built-in"` | Claude Code's `/code-review`, or `codex exec review` |
| Your own review skill | `own_setup = ["careful-review"]` and `does = "Use the careful-review skill on the changes."` | an agent that follows your skill |
| An agent with your words | `does = "Look only at security."` | any model, told what you want |
| A command | `cmd = "npm run review"` | exit 0 is a pass, 1 a fail, and what it prints are the findings |

All four give the same: pass or fail, and findings with file and line. So the rest of the flow is the same whoever looked:

```toml
[[step]]
id = "review"
who = "codex/<model>"
review = "built-in"
gets = ["input"]
gives = ["review"]
next = { pass = "keep", fail = "build" }
loop = { max = 2 }
```

The other three need `gets = ["input", "changes"]`, `gives = ["review"]` and `answers = ["pass", "fail"]`; a command needs no `answers`, and finds the change in the file `changes` in the folder `ANTCTL_GETS_DIR` names.

A built-in review:

- **Only reads.** It changes no file, whatever tools the step or person has.
- **Looks at the change** the flow made. A `does` adds what else to look at.
- **Says who looked**, at the top of the result. A tool with no reviewer of its own (Antigravity, OpenCode) gets antctl's review text instead, on the same change.
- **Doesn't pass by accident.** An answer that can't be read, or no change to look at, is `blocked`: the flow waits for you.
- **Stays the same kind** when the model's plan is used up and another takes over: its tool's reviewer, or antctl's text.

## For every change: a ready flow

`second-opinion` is a ready setup: one command makes the flow below for your project. It asks for the command that runs your tests, and it makes the four steps: a model writes, your tests run, a model of another vendor reviews, and you decide.

```sh
antctl setups show second-opinion
antctl setups use second-opinion --set test="npm test"
antctl flow start second-opinion --input "<what to change>"
```

antctl picks models you have whose plan isn't used up, a used-up one only when no other fits. `setups show` and `setups use` say how full each model's plan is. `--model <slot>=<model>` names another one; the slots of each setup are in [Ready setups](../setups.md). `--set review=built-in` has that model's tool use its own reviewer.

## What it is made of

Save this as `second-opinion.toml`:

```toml
name = "second-opinion"

[[step]]
id = "build"
who = "claude-code/sonnet"
does = "Make the change you are asked for, with a test. If a review is given, fix what it names and nothing else."
gets = ["input", "review"]
gives = ["work"]
tools = "edit"

[[step]]
id = "test"
cmd = "npm test"
next = { pass = "review", fail = "build" }
loop = { max = 2 }

[[step]]
id = "review"
who = "antigravity/<model>"  # one you have: antctl status --lanes
does = "Review the changes. Answer fail if there is a bug, or if a function that others can call has no comment that says what it returns. Otherwise answer pass. Name each problem with its file and line."
gets = ["input", "changes"]
gives = ["review"]
tools = "read"
answers = ["pass", "fail"]
next = { pass = "keep", fail = "build" }
loop = { max = 2 }

[[step]]
id = "keep"
who = "you"
does = "Written by Claude, tested, reviewed by Gemini. Keep it?"
answers = ["yes", "no"]
```

Three things make it work:

- `gets = ["input", "changes"]` gives the reviewer your request and the diff, so it judges the change and not the whole project.
- `answers` and `next` make the review count: `pass` goes on to you, `fail` goes back to `build`.
- `loop` stops an endless argument. After two trips back to `build` in total, from the tests and the review together, the flow stops and asks you.

Write your own house rules into the reviewer's `does`. Here it must fail a function without a comment, a rule the writer isn't told about.

## Run it

If you made the flow by hand, not with `setups use`, first put a model you have in place of `antigravity/<model>` (`antctl status --lanes` lists them). Then create it, in your project's folder:

```sh
cat second-opinion.toml | antctl create flow second-opinion -f -
antctl flow start second-opinion --input "Add count(items) to price.js: how many things are in the basket."
```

The start prints the run's id. Follow it in the UI (`antctl`), or wait until it waits for you:

```sh
antctl wait <run>
```

## What happened in a real run

This is `antctl flow show <run>` for that request on a small sample project, shortened:

```
build pass 1: answered done; 14s
test pass 1: answered pass (exit); 1s
review pass 1: answered fail; 11s
build pass 1 #2: answered done; 9s
test pass 2 #2: answered pass (exit); 1s
review pass 2 #2: answered pass; 11s
keep pass 1: waits for you: `antctl answer 4368c4e4 <yes|no>`
```

Gemini failed the first version: "`count(items)` at `price.js:14` lacks a comment describing what it returns." Claude added the comment, the tests ran again, and the second review passed. `antctl flow output <run> review` prints the last review in full.

Then you answer:

```sh
antctl answer <run> yes
```

The changes are in your folder, not committed. Your answer is recorded; it doesn't commit or undo anything by itself.

## What it costs

That run used 84,000 tokens across the two plans, for a change of a few lines. A single prompt would have used less. Use a second opinion where a missed mistake is expensive, not for every small edit.

## Good to know

- To let GPT review, set `who = "codex/<model>"` in the review step.
- The tests are a step of their own, so the reviewer doesn't have to run them. With `tools = "read"` it can't change your files, but some agent tools still let it run commands.
- `antctl status --lanes` lists the models you can name in `who`.

More about flows: [Flows](../flows.md).
