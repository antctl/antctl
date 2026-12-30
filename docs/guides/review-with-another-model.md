# Have Gemini or GPT review what Claude Code wrote

A model that checks its own work tends to miss what it missed while writing. A model from another vendor looks with other eyes. With antctl you set that up once, as a flow: Claude writes, your tests run, Gemini reviews. When the review fails, the work goes back to Claude with the review in hand. You decide at the end.

You need [antctl](../getting-started.md) with Claude Code and Antigravity CLI logged in. Any other pair works too.

## Who reviews

antctl doesn't decide that for you. Name the one you want; when you name none, your session picks one and tells you before it starts.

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

For one job, without a flow:

```sh
antctl assign --bare --lane codex/<model> --review built-in --task "Review what I haven't committed."
antctl assign ana --goal <id> --reviews <task> --review built-in --task "Review it."
```

A job's review ends with a verdict, `approve` or `changes-requested`, and each finding with its file, line and text. `antctl wait <task>` exits 0 on `approve`, and 1 on `changes-requested` or when no verdict can be read; see [exit codes](../commands.md#exit-codes-of-wait-and-merge). With `--reviews` the reviewer sees only that task's change, the same that `antctl diff <task>` shows. When there is none, it says there is nothing to review.

In a script: `agent('look at the sums', { who: 'claude-code/haiku', review: 'built-in' })` gives `{ pass, findings: [{ file, line, what }] }`.

On one computer, a built-in review of a change of a dozen lines took 10 to 20 seconds: about 20,000 tokens on Codex, and 35,000 to 50,000 on Claude Code, most of them re-read from the cache.

## The quick way

`second-opinion` is a ready setup: one command makes the flow below for your project. It asks for the command that runs your tests, and it makes the four steps: a model writes, your tests run, a model of another vendor reviews, and you decide.

```sh
antctl setups show second-opinion
antctl setups use second-opinion --set test="npm test"
antctl flow start second-opinion --input "<what to change>"
```

antctl picks models you have. `--model <slot>=<model>` names another one; the slots of each setup are in [Ready setups](../setups.md). `--set review=built-in` has that model's tool use its own reviewer.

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

If you made the flow by hand, not with the quick way, first put a model you have in place of `antigravity/<model>` (`antctl status --lanes` lists them). Then create it, in your project's folder:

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
