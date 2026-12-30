# Flows

A flow is a set of steps for one request. Each step says who does it: a model of Claude Code, Codex, Antigravity CLI, OpenCode or [a tool you added](guides/add-your-own-agent-tool.md), a plain command, or you. So one vendor's model can build and another's can review. antctl runs the flow in the background, passes each step's result to the next, and records it.

## An example: plan, build, test, review

This flow has Claude plan a change, GPT build it and Gemini review it. In between it runs the tests, and at the end it asks you. Save it as `fix-and-review.toml`:

```toml
name = "fix-and-review"

[[step]]
id = "plan"
who = "claude-code/sonnet"
does = "Plan the change in at most five short lines: the files to touch and how to tell it works. Change nothing."
gets = ["input"]
gives = ["plan"]
tools = "read"

[[step]]
id = "build"
who = "codex/<model>"  # one you have: antctl status --lanes
does = "Build the change as planned, with tests. If a review is given, fix what it names first."
gets = ["plan", "review"]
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
does = "Review the changes against the plan. Answer pass when they do what the plan says; otherwise answer fail and name what to fix."
gets = ["plan", "changes"]
gives = ["review"]
tools = "read"
answers = ["pass", "fail"]
next = { pass = "ship", fail = "build" }
loop = { max = 2 }

[[step]]
id = "ship"
who = "you"
does = "The change is built, tested and reviewed. Keep it?"
answers = ["yes", "no"]
```

A command of several lines stops at the first line that fails and names it: `line 2 of 3 failed (exit 1): npm run lint`. On Windows a block (an `if` or a `for` over several lines) counts as one line, by how it ends; a command with a label, `goto`, `setlocal` or an early `exit /b` runs as written, only its last line counting. A line that may fail when all is well needs `|| true` (`|| ver >nul` on Windows). `antctl flow check` names the steps with several lines.

What the lines mean:

| Line               | What it says                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------- |
| `who`              | The model that does the step, or `you`. `antctl status --lanes` lists the models on your machine.  |
| `cmd`              | A command instead of a model. It passes when it ends with exit code 0 and fails with 1. With several lines, each one has to work (see below). |
| `does`             | The job, in your words.                                                                            |
| `gets`, `gives`    | What the step reads and what it hands on. `input` is your request, `changes` is the diff so far.   |
| `tools`            | What the agent may do: `none`, `read`, `edit`, `shell` or `full`, as far as its tool allows. A list of tools, such as `["Read", "Grep"]`, becomes the smallest level that covers it. |
| `effort`           | How hard the model thinks: `low`, `medium`, `high`, `xhigh` or `max`. Without it, the agent's own, else your default. |
| `fallback`         | What takes over when the model can't be used: models, a group or `"none"` (wait). Without it, an equal model. |
| `own_setup`        | How much of your agent tools' setup the step gets: `all` (the default), `project`, `skills`, `none` or names. See [Your own setup](your-own-setup.md). |
| `review`           | `built-in`: the own reviewer of the step's tool looks at the change and gives `pass` or `fail`. See [Who reviews](guides/review-with-another-model.md). |
| `paid_use`         | Whether the step may go on for money once its plan is used up. Without it, the agent's, the project's or your default: no. |
| `answers`, `next`  | The answers a step can give, and the step each one leads to. Without `next`, the next one follows. |
| `loop`             | How often work may go back to the same step before you are asked. Here `test` and `review` share it. |

Change the models to ones you have. Then save the flow, look at it and start it in your project's folder:

```sh
cat fix-and-review.toml | antctl create flow fix-and-review -f -
antctl flow explain fix-and-review
antctl flow start fix-and-review --input "Add a FRIEND5 code that takes 5% off"
```

Windows PowerShell 5 garbles letters such as é on the way; there, use `cmd /c "antctl create flow fix-and-review -f - < fix-and-review.toml"`.

A shorter one, where the review sends the work back, is in [Have another model review it](guides/review-with-another-model.md).

A flow with several agents can use more tokens than one prompt. What you get for it is a plan, a test and a second opinion.

When you can't know the steps before the work starts, or several agents should work at the same time, write the flow as a script: see [Flows written as a script](flow-scripts.md).

## Starting a flow

A flow starts when you or an agent starts it, or by itself on a schedule in its file:

```toml
when = { schedule = "0 7 * * 1-5", project = "shop" }   # Monday to Friday at 07:00, in the project shop
```

The schedule has five fields: minute, hour, day of the month, month and day of the week, in your local time. The background helper starts the flow, so it has to run (`antctl daemon --detach`). A time missed while it was off starts the flow once. A new run waits until the one before has ended. To stop it, remove the line. [Run an agent every night](guides/nightly-agent.md) goes through one.

## The commands

Flows are files. antctl comes with two examples: `summary`, and `until-done`, a [script that goes round by round until a goal is reached](flow-scripts.md#round-by-round-until-it-is-done). Ready flows, with the models you have, come from `antctl setups`: see [Ready setups](setups.md).

```sh
antctl flow list                  # your flows, then the examples and how to copy each
antctl flow explain <name>        # the flow in words: who does what, in which order
antctl flow check <name>          # errors and warnings, with the line and how to fix it (-f <file> for one not saved)
antctl flow start <name>          # start a run (--dry-run shows what a start would do; --budget 2M limits a script's tokens)
antctl flow start -f <file>       # the same for a flow you have not saved, with --dry-run too
antctl flow runs                  # your flow runs, newest first
antctl flow show <run>            # each step's state, answer, cost and outputs, and who took over when another model did it
antctl wait <run>                 # wait until the run ends, a step waits for you or it is held
antctl answer <run> <text>        # answer a step that is for you; --note "<text>" tells the next step more
antctl flow output <run> [name]   # a run's latest output of that name; <name>@<step> for one step's, input for what it started with
antctl diff <run>                 # all the run changed, new files included
antctl flow change <run> -f <file> # give a script's run a repaired script; what is done is kept
antctl flow output <run> --script --diff # what changed in that script since the run started
antctl flow parts                 # flows and steps other work can take in
antctl flow stop <run>            # stop a run, and the flows that are parts of it
antctl flow schema                # a flow file's keys and what they mean
```

A flow with errors does not start: `flow start` shows the first three with their line and how to fix them. A model you do not have is an error, so you find out before a token is used. A person or a job that does not exist yet is only a warning, since you may still make it. `--force` starts the flow anyway. A flow that starts by its schedule goes on with a model that is missing, and you are told once.

## While it runs, and after

At a step that waits for you, `antctl wait` and the UI show what there is to judge: the texts the step gets, and `antctl diff <run>` for the changes. A long text is cut at 40 lines, with the command that prints all of it.

`antctl diff <run>` leaves out binary files, large files, those past the first 200 and files that were already changed before the run started, and names them. A file changed before the start is named only when the run is on record as having touched it. When a command of the run left no record, one line gives the count of the others, since it may have changed them; `--json` has their names in `before`. After the run has ended it compares with your folder as it is now, so your later edits show too. In a folder without git it shows what antctl recorded for the run's agents.

Files a run leaves behind (long outputs and what its commands printed) are deleted 30 days after it ended. `flow_files_days` under `[disk]` in `antctl.toml` changes that.

The plan of a [flow script](flow-scripts.md) can be changed while it runs. `flow show` and `wait` then say in one line which steps were added, dropped or reworded, a dropped review or check first, and a step that was done already does not count as dropped. `antctl flow output <run> --script --diff` shows the script you started with against the one it goes by now.

A flow run shows in the UI under the session that started it, with one row per step. A step that waits for you shows as `waits for you`.

Your agent session can also write a flow for you from a plain request. `antctl guide` gives agents the commands and examples for that.
