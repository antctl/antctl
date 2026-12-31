# Commands

antctl runs coding agents (Claude Code, Codex, Antigravity CLI and OpenCode) together on your own machine; you can also [add your own tool](guides/add-your-own-agent-tool.md). These are its commands. New here? Start with [Getting started](getting-started.md).

`antctl --help` shows the start. `antctl --help all` lists every command. `antctl <command> --help` shows one.

These options work on every command:

| Option                    | What it does                                                                  |
| ------------------------- | ----------------------------------------------------------------------------- |
| `--colony <name or path>` | Use this colony: a name or a folder (default: `$ANTCTL_COLONY`, then `main`). |
| `--safe`                  | Start with only the built-in parts.                                           |
| `--json`                  | Print JSON instead of text.                                                   |
| `--debug`                 | Add the stack to errors.                                                      |

## Work

| Command                | What it does                                                        |
| ---------------------- | ------------------------------------------------------------------- |
| `assign`               | Give a job to an agent: in plain words, to a person, a process or a model. |
| `task <id> [decision]` | Show a task, or decide on one: `retry`, `accept`, `fail` or `drop`. |
| `wait <id>`            | Wait until a task, goal or flow run is done or needs someone; several as `wait a,b,c`. |
| `goal`                 | Add a goal, set its priority, cancel it or close it.                |
| `plan <goal>`          | Write or change a goal's plan.                                      |
| `inbox`                | List your inbox, or dismiss an item.                                |
| `answer <id> [answer]` | Answer what waits for you: a question, a flow's step, a held run, a proposal. |
| `message`              | Send a message to a person, a process or yourself.                  |
| `outputs`              | List what tasks produced and where each output is.                  |
| `watch`                | Follow an agent live.                                               |
| `second-opinion [id]`  | Have [another company's model review a job's change](guides/review-with-another-model.md#for-one-job); `--send` gives its findings back to the author. |

`assign` options include `--lane <model>` (for example `claude-code/haiku`), `--effort`, `--tools` (`none`, `read`, `edit`, `shell`, `full`), `--done-when`, `--check "<command>"`, `--waits-for` and `--worktree <which>`. By default a job works in the project's folder; `--worktree fresh` gives it a new copy to work in (also `own`, `mine` or `on:<task>`). A tool limit holds as far as the agent tool allows: antctl is not a sandbox (see [Security](../SECURITY.md)). `--expect <time>` (`90s`, `10m`, `2h`) says how long the job should take, so you are told when it runs far longer. `--review built-in` has the tool's own reviewer look, only reading, at the work of the task `--reviews` names, else at what isn't committed in the project's folder; see [Who reviews](guides/review-with-another-model.md). When the job's model is capped, `assign` says which model takes it, or that it waits. Once five or more finished jobs in the project used the same model, effort and tools, it also says what they took: `jobs like this used 12k to 30k tokens here`.

`--effort` is `low`, `medium`, `high`, `xhigh` or `max`. The nearest one named wins: the job's `--effort`, then the flow step's `effort`, then the agent's own (`antctl person set <name> --effort high`, `antctl process set <name> --effort high`), then `[runs] effort` in the settings, which is `medium`. A model that doesn't offer that level runs at the nearest one it has.

### What "done" means

An agent says it is done; antctl says what was checked. `task` and `wait` show it after "done" (see [When a job ends](#when-a-job-ends)):

| It says                             | What happened                                                                     |
| ----------------------------------- | --------------------------------------------------------------------------------- |
| `done, check passed: npm test` | antctl ran the job's check, and it ended with exit code 0.                        |
| `done, not checked`                 | The job had no check. Most jobs have nothing to check with a command.             |
| `file missing: notes.md`            | The report names a file that isn't there. The agent was told once.                |
| `no report from the agent`          | It changed files and ended without a report, so antctl wrote one from the changes. |

To have a job checked, give the command with it:

```sh
antctl assign "make total multiply each price by its count" --check "npm test"
```

When the agent says done, antctl runs the command where the work was done. A command of several lines passes only when every line does, and names the first that fails. A failure goes back to the agent once, with the end of the output. If it fails again, the job waits for you: `antctl task <id> accept`, `retry` or `drop`. Jobs that wait for this one wait for the check too. `later` takes `--check` as well.

antctl also tries the check once as the job starts, in a copy of the folder, so nothing waits and nothing of yours changes. When its command can't run at all, for example because of a typing mistake, `task` and the UI say so while the job runs, and you get a note in the inbox. It is not tried in a folder without git, in a very big project, or for longer than two minutes. `antctl task <id> --json` says which under `checkBefore`.

A passed check isn't proof: the agent can edit what the command runs, its tests included. When a mistake is expensive, have [another model review the work](guides/review-with-another-model.md): `antctl second-opinion <task>`. `antctl stats` counts how much of your finished work was checked.

### When a job ends

`wait` and `task` start with the same few lines. The agent's own words come below, and the technical lines only with `task`.

```
done by claude-code/haiku · 14k tokens
changed   price.js, TODO.md
checked   npm test passed
yours?    not in your folder yet: antctl merge 1a2b3c4d
```

Once it is merged:

```
yours?    merged into your folder
undo      antctl undo 1a2b3c4d
```

- When another model took over, the first line says which and why: `done by <model>, because claude-code/sonnet is capped by you`.
- `changed` lists the job's files. A file that changed while the job worked, but that neither its actions nor its report name, says `(maybe not by this job)`: it may be yours or another job's. A long list is cut short, with the command that shows all.
- `nobody checked it` stands there when the job had no check. With a check, the line after it can say `it failed before the job` or `it passed before the job too, so this proves little`.
- `outside the project: <path>` names a file written outside the project. It comes from the agent's recorded actions, so a file that some shell commands wrote can be missed. Temporary folders and antctl's own folder don't count.
- `undo` takes back what this job changed in your folder, by a merge or by working in the folder itself. It runs `merge --undo` or `history --run <run> --undo` for you. It takes back only what the job surely wrote. Before a merge there is none, as nothing of yours changed. A `--worktree copy` job joined into your folder has no undo, and the card says so.

A job that reviews another (`--reviews`, `--review built-in`) also gives a verdict, `approve` or `changes-requested`, and each finding with its file, line and text, in place of the changed files. The review job itself stays `done`: it did its work. A review that asks for changes ends with `send them back: antctl second-opinion <task> --send`, while that can be done.

The card of a [fix](guides/review-with-another-model.md#send-it-back) says `fixes <id>`. The `yours?` line of the job it fixes, when that job worked in a copy, says `being fixed by <fix>`, then `fixed by <fix>: antctl merge <fix>`, then `merged with <fix>`, with `antctl merge <fix> --undo` to take it back. When the fix was stopped or asks something, the line says so and names the command to go on: `antctl task <fix> retry`, or `drop` to be free of it.

When a job commits again after its merge, the line says `only a part is in your folder: antctl merge <id>`. That merge brings in the rest, and `--undo` takes back both.

### Exit codes of `wait` and `merge`

`second-opinion` waits for its review: 0 on `approve`, 1 on `changes-requested` or with no verdict.

| Command | Exit | When                                                                                                                    |
| ------- | ---- | ----------------------------------------------------------------------------------------------------------------------- |
| `wait`  | 0    | The task or goal ended `done`. For a review: the verdict is `approve`.                                                   |
| `wait`  | 1    | It ended another way, waits for you or the time ran out; a helper looks odd; only your cap holds it; a review asks for changes or gave no verdict that can be read. |
| `merge` | 0    | Merged, or the work was in place already. Also while a pull request waits for its checks.                              |
| `merge` | 1    | A conflict, or the merge is handed to you (for example unsaved edits of yours are in the way). Nothing was merged.      |
| `merge` | 3    | A rule refused it.                                                                                                      |

`merge` prints the whole result before it ends with 1, with `--json` too. Waiting for the goal of a single review job gives the same exit code as waiting for the job.

`wait a,b,c` (or `wait a b c`) waits for several. Each result is printed in the order given, with a line between, and `--json` gives one array of them. It ends when each has ended or waits for someone, and exits 0 only when all ended done. `--timeout` counts for all of them together.

`wait --json` is short; `--full` gives everything. For a task, the short form has these besides the id, state, summary, outputs and tokens:

| Field                | What it holds                                                                  |
| -------------------- | ------------------------------------------------------------------------------ |
| `by`, `insteadOf`    | The model that did the job, and the one it took over from.                     |
| `changed`            | The files, as `[{ "path": …, "maybe": … }]`; `maybe` marks one antctl isn't sure of. |
| `outside`            | Files written outside the project.                                             |
| `checked`, `merged`  | What was checked, and whether its change is in your folder by a merge: its own, or its fix's. |
| `fixes`               | The job this one fixes.                                                        |
| `fixedBy`             | The newest job that fixes this one, as `{ "task": …, "done": …, "merged": … }`; `"undone": true` too when its merge was taken back. |
| `conflict` | Only when its last merge stopped on a conflict: with which branch, `main`, and in which `files`. |
| `noChangeFix` | The newest job that was to fix this one, when it ended with nothing changed; else `null`. |
| `sendBack`            | The command that sends a review's findings back to the author, while that can be done. |
| `undo`               | The command that takes it back.                                                |
| `checkBefore`        | What its check gave as the job started: `state` (`passed`, `failed`, `cant-run` or `skipped`) and `why`. |
| `verdict`, `findings` | A review's verdict (`null` when none can be read) and its findings, as `[{ "file": …, "line": …, "text": … }]`. |
| `exit`               | The same number `wait` ends with.                                              |

A process given a job with `assign` does it for whoever asked: the report goes to them. Without `--task` it does its usual job.

For a held flow run, the answer is the step to go on at (a flow written as a script: `go`), or `end`. `answer` takes `--note "<text>"`: when a flow's step waits for you, the next step gets your note too, for example what to change.

While a task runs, `task <id>` shows what its agent does now and did last. `watch <task> --last <n>` also lists what it did in the turn it is in, and the commands still running.

### Work that can wait

`antctl later "<job>"` leaves a job for when one of your plans has quota to spare, so what you pay for doesn't expire unused.

```sh
antctl later "find dead code and list it"   # adds a job
antctl later                                # what is left, and why each job waits
antctl later first <id>                     # this one next
antctl later drop <id>                      # not any more
```

- It takes the same options as `antctl assign`. With no model named it runs a cheap or mid model on the plan with the most room, the one that expires soonest first. Name a strong model with `--lane`.
- It never takes what you need: a plan counts as spare below 70% used. In the last 24 hours of a weekly or monthly limit, when the rest would expire, that is 90%. Set `spare_threshold`, `expiring_threshold` and `expiring_hours` per plan in `lanes.toml`.
- It works in a copy of your folder, so its result waits on a branch. In a folder without git, add `--tools read` or `--in-place`.
- `antctl here` and `antctl status` say what it did in the last day.
- The computer has to be awake. `keep_awake = true` under `[later]` in `antctl.toml` keeps it from going to sleep while a job can run, on mains power.

### Ask several models

`antctl ask "<question>"` sends one question to one model of each vendor at once and prints their answers with their tokens. They can read the project's files and change nothing. Your session then compares the answers for you.

```sh
antctl ask "is the login safe against replay?"
antctl ask "which of these two designs?" --lanes "claude-code/opus,codex/<model>"
antctl ask "which of these two designs?" --judge claude-code/opus   # a model compares them
```

By default it asks the cheapest ready model of each vendor that may see the project. After 5 minutes it prints what came and names what didn't.

### Agents that stay on

A person normally starts fresh for each task and message. One that is **on** keeps one conversation and goes on in it. Nothing runs and nothing is spent while it waits.

```sh
antctl on coder --project shop          # one conversation, until you turn it off
antctl message coder "how does the login work?"
antctl sleep coder                      # keeps the conversation; what comes waits
antctl off coder                        # ends it; the agent, its rules and its memory stay
```

- `antctl assign coder --goal <id> --stay --task "…"` keeps it on after the task, until the goal ends. Two agents that are on in the same goal know of each other and talk by message.
- `antctl assign coder --fresh --task "…"` starts a conversation of its own, for a job beside it.
- `antctl status --all` shows who is on, what it used and when it looks around next.
- `antctl on coder --check-every 15m --check "new comments on the open pull requests"` makes it look around by itself. With `--check-if "<command>"` it only looks when that command exits 0, so nothing is spent when there is nothing new.
- `antctl on coder --project shop --find-work --budget 500k` lets it go on finding work, up to that many tokens a day. `--only-wait` stops both.
- A long conversation starts anew by itself: past 100,000 tokens (`renew_tokens` under `[on]`) the agent writes a note of what was agreed and what is open, and goes on from it. The same happens when its rules change or it moves to another model.
- Two agents that send each other more than 20 messages with no task, report or file change are put to sleep, and you are asked (`talk_turns` under `[watch]`; 0 turns it off).
- An agent that gave out work waits with `antctl wait <id>[,<id>…] --end-turn`: its turn ends, nothing runs, and it goes on in the same conversation when a helper has news.

### Helpers that look odd

A helper is a task that another task or session started. It looks odd when one command runs for over 5 minutes, the same command or error comes 3 times, or it takes twice its expected time (without `--expect`, twice what the helpers started beside it took). Whoever started it is told, and `wait` comes back with exit code 1 and `looks odd`.

Look with `task <id>`, then do one of these:

- Leave it: wait again.
- Tell it something: `antctl message --run <run> "<text>"`. It reads that only when its turn ends.
- Stop it: `antctl stop <task>` works at once. Then assign the job again with a better brief. You get no message about your own stop.

Without a reaction in 5 minutes, the one above you is told, up to you.

The numbers are settings, under `[watch]` in `~/.antctl/colonies/main/antctl.toml`:

| Setting              | Default | What it sets                                                                        |
| -------------------- | ------- | ----------------------------------------------------------------------------------- |
| `enabled`            | true    | `false` turns the warnings off: nobody is told when an agent looks odd.             |
| `command_minutes`    | 5       | Minutes one command may run.                                                        |
| `repeat_times`       | 3       | Times the same command or error comes before it counts as a loop (2 or more).       |
| `repeat_min_seconds` | 30      | Seconds each run takes, at least, for commands that are only much the same.         |
| `expected_times`     | 2       | Times the expected time after which it is far over time (1 or more).                |
| `react_minutes`      | 5       | Minutes to write to it or leave it be before the next one up is told.               |

## Look

| Command    | What it does                                                             |
| ---------- | ------------------------------------------------------------------------ |
| `status`   | What waits for you, what runs, what is done, your plans (`--all`: more). |
| `tree`     | A folder's work as a tree.                                               |
| `here`     | What runs in this folder, what waits, what's new. `--full` shows all.    |
| `ui`       | Open the UI.                                                             |
| `checkup`  | What could be better in your agents and flows, each a yes or a no.      |
| `stats`    | The scorecard per model, effort, person and kind; `--tokens` for tokens. |
| `history`  | A file's or a run's changes: list, compare or undo.                      |
| `ledger`   | List history rows.                                                       |
| `takeover` | Take the open questions of closed or left sessions.                      |
| `leave`    | Take this session out of antctl without closing it.                      |
| `join`     | Bring this session back.                                                 |

`antctl history --undo` leaves a file you edited after the job as it is and names it; `--over-my-edits` undoes it too, and your version stays in the history. With `--run`, it also leaves a file that may be someone else's, and prints the command that undoes that one. If an agent works in that folder at that moment, the undo is done and says so.

In a folder that was never set up and has past agent sessions, `guide`, `here` and the end of other commands ask your agent session to ask you about `sync`.

### The check-up

Your agents and flows are looked over when an agent tool offers a new model, and every 30 days. No model is called, and nothing changes without your yes. When there are suggestions, `antctl status` and `antctl here` say so in one line, and your session is told once.

```sh
antctl checkup               # asks your tools for their models, then lists
antctl checkup yes <id>      # makes the change
antctl checkup no <id>       # keeps it as it is, until something about it changes
antctl checkup undo <id>     # takes a yes back
antctl checkup --answered    # your yes and no so far
```

It can suggest:

- a newer model of the same family and level, or one in place of a model that is gone;
- adding models a tool offers that you don't have yet, or adding one to a group of yours in `[similar]`;
- dropping fallbacks that are all on the plan of the agent's own model, so they can't help;
- another model for a step of a flow, from your own numbers: one that passed where this one fails half the time, or one of a lower level that passed as often. Each model needs 8 jobs with a result in the last 60 days.

A result is your rating, the job's check, a report that says failed, the pass or fail of the step that judged it, or the step's own pass or fail when it changes files. A "done" that nothing checked doesn't count.

An agent or flow not started for 60 days gets a note with the command you can run yourself. Flows written as scripts are not looked over. The numbers are yours to change under `[checkup]` in `antctl.toml`; `every_days = 0` turns it off.

## Your team

| Command             | What it does                                         |
| ------------------- | ---------------------------------------------------- |
| `create`            | Create a person, a process or a flow.                |
| `person`, `process` | Show or change one.                                  |
| `rule`              | Add, list, remove rules: person, project, everyone.  |
| `retire`            | Retire a person or a process.                        |
| `handoff`           | Move a person to another model.                      |
| `pause`, `resume`   | Pause an agent, or let it run again.                 |
| `fire <process>`    | Fire a process now.                                  |
| `review`, `rate`    | Review lessons; rate a task.                         |
| `analyze`           | Have an agent read the history and propose changes.  |
| `knowledge find`    | Find notes by words: knowledge, lessons, procedures. |

Every agent gets the rules for everyone, an agent working in a project also gets that project's, and a person gets its own, in general and in that project. When they disagree the job wins, then the person in that project, the project, the person and everyone, but a rule for everyone that starts with `always:` is never overridden. A rule is something an agent reads and follows, so what must never happen belongs in a limit or in the tools an agent gets.

Rules load whole at each start. Everything else an agent knows (knowledge, lessons, procedures) is a list with one line per file, and it opens what its job needs. The list has 30 lines at most (`list_lines` under `[context]` in `antctl.toml`); `antctl knowledge find "<words>"` searches all of it. `antctl person show <name> --project <project>` shows what an agent gets. `antctl doctor` names a rules file that has grown long, and settings that change nothing, for example a misspelled one.

## Code and projects

| Command   | What it does                                                       |
| --------- | ------------------------------------------------------------------ |
| `diff`    | Show what a task, a run or a whole flow run changed.               |
| `merge`   | Merge the commit a task handed in. `--undo` reverts a local merge. |
| `undo`    | Take back what a job changed in your folder. Edits that are not the job's stay. |
| `worktree` | List the copies kept for unsaved work. `worktree remove` removes one. |
| `project` | Add, change, remove, list or show projects.                        |
| `helpers` | List the helpers (subagents) of every agent session in the folder. |
| `browser` | antctl's browser profile: log in once, or finish a step by hand. See [What an agent can use](what-an-agent-can-use.md#a-login-to-a-website). |

A job that needs its own copy of the project works in a git worktree: `--worktree fresh` starts from the main branch, `--worktree copy` from your folder as it is now, changes you have not committed included. `antctl merge` puts the work of such a `copy` into your folder, not on a branch. New worktrees go in antctl's own folder; `antctl project set <name> --worktrees <folder>` puts them in `<folder>/<name>` instead, and `--worktrees default` goes back.

`antctl diff <task>` shows all the commits a task made, also after its copy was removed. `antctl diff <flow run>` shows all a flow run changed, new files included, and names the files it cannot show (see [While it runs, and after](flows.md#while-it-runs-and-after)).

A [fix](guides/review-with-another-model.md#merge-both) in a copy holds the first job's change too: `antctl diff <fix>` shows both, and `antctl merge <fix>` brings in both. `antctl merge <first>` is then refused and names the newest fix.

Nothing of yours or of an agent's is deleted or written over by itself. A merge leaves your files that git ignores (such as `.env`) as they are and names what it left out. A copy with unsaved work is kept, and so is one whose `.git` is gone, since nobody can tell what it holds: `antctl status` names it, and `antctl worktree remove <folder>` removes it when you say so. If a finished job's work can't be committed, it is tried once more, and then the job says `done, not saved`, why, and which folder holds the work. A git repository an agent made inside its copy has its files saved as normal files.

## Setup and limits

| Command                         | What it does                                                                                                      |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `doctor`                        | Check this machine and your agent tools.                                                                          |
| `init`                          | Set antctl up, or add what is missing. Your first command does it.                                                |
| `check`                         | Run a tiny test task on each agent tool's cheapest model.                                                         |
| `lane`                          | Pause or resume a model or a tool. `lane tier` sets a model's tier. `lane cap all cheap` uses only cheap models.  |
| `create tool <name>`            | Write an adapter for [your own agent tool](guides/add-your-own-agent-tool.md): a ready one for a known tool, else one to fill in. |
| `create tool --list`            | List the known tools that have a ready adapter, from the tools' own docs and not tried by us. Look here first. |
| `check --tool <name>`           | Check one tool's adapter step by step, with two short turns of its cheapest model. |
| `lane flags`                    | Show or set a tool's "don't ask" flags. Only you can change them. |
| `limit`                         | Set or remove a limit on a person, process or project.                                                            |
| `grant`, `revoke`, `credential` | Give an agent a credential, a site or a person to run as; take it back; store a value in your OS credential store. See [What an agent can use](what-an-agent-can-use.md). |
| `mods`                          | List modifications.                                                                                               |
| `sync`                          | Learn from this folder's past work, or sync what is new; it can also propose a ready setup. See [Getting started](getting-started.md#learn-from-your-past-work). |

A stored password that turns up in text antctl is about to send to a model (a job's text, a diff to review, a message) is sent as `[hidden: <name>]`, and the job says how many were hidden. When the password store can't be read, nothing is sent: the job waits and is tried again by itself. This covers what antctl sends, not what an agent reads by itself, and passwords under 6 characters are not looked for.

### Who may see a project

`antctl limit set <project> allowed_vendors anthropic` lets only that company's models see the project. A company here is both the one that made a model and the one that runs it, so gets your text: Claude inside Antigravity needs `anthropic` and `google`, and a model through OpenCode needs whoever serves it there (OpenCode's own models: `opencode`). A refusal names the company and the command that allows it. A project inside another one's folder is held by both. An adapter you added says who runs its models with `runs_models` in its `adapter.toml`, or a model's entry in `lanes.toml` with `run_by`; with neither, only the maker is checked.

The limit covers what antctl hands to a model. It doesn't stop an agent with a shell from reading any folder you can, and it doesn't cover sessions you open yourself or jobs outside every project.

### When a plan is used up

With nothing named, the job goes on by itself with an equal model on another plan, also another company's: only tools you set up, never against a project's limit, and it is said each time. Equal means of the same level, never up or down. When no equal model is free, the job waits and says until when.

`antctl lane similar` shows the groups of equal models and whether each can be used now. `antctl lane similar mid add <model>`, `remove` and `reset` change a group; you can also write it in `antctl.toml` under `[similar]`, where `*` stands for a version: `codex/gpt-*-luna` is the newest Luna you have. `add` and `remove` take a `*` too, in quotes. A group you wrote stays as you wrote it, the others get new models by themselves. Groups of your own work too.

A model you capped (`lane cap`) doesn't stop a job either: an equal one goes on. When none can, the task reads `waits: capped by you` with the command that lifts the cap, `antctl lane cap <tool> all`, and `wait` ends at once with exit code 1, since only you can change that. When another model is only out of quota, the job waits and both reasons are named.

To have it otherwise, name what takes over: models in order, a group, or `"none"` (wait for its own plan). What you name is never broken. The nearest saying wins:

| Where               | How                                                                 |
| ------------------- | ------------------------------------------------------------------- |
| a job               | `antctl assign … --fallback <model, group or none>`                  |
| a flow's step       | `fallback = ["claude-code/sonnet"]` in the step, or `agent(…, { fallback })` |
| a person or process | `antctl person set <name> --fallback <what>` (`--no-fallbacks` names nothing) |
| a project           | `antctl project set <name> --fallback <what>`                        |
| everything          | `fallback = …` under `[runs]` in `antctl.toml`                       |

Limits stand above all of these. `antctl lane other-companies off` keeps all work with its own company's models. A second look by another company goes to a third company first; when none has room, the writer's own company looks, and the result says so.

### Your own setup

`antctl setup own` lists what you and the project set up in your agent tools and what an agent gets of it. `--own-setup all|project|skills|none|<names>` on `assign`, `person set`, `process set` and `project set` says how much; see [Your own setup](your-own-setup.md).

### A plan that is used up, and paid use

A plan that is used up counts as empty, also when its company would go on for money (Claude's extra usage). The run stops as soon as Claude says it is on extra usage, the files it changed stay, and the job goes on with another model where it may, or waits. To let work go on for money, say `paid_use = true`; the nearest saying wins:

| Where               | How                                                        |
| ------------------- | ---------------------------------------------------------- |
| a job               | `antctl assign … --paid-use` (`--no-paid-use` to forbid) |
| a flow's step       | `paid_use = true` in the step                              |
| a person or process | `antctl person set <name> --paid-use`, or its file         |
| a project           | `antctl project set <name> --paid-use`                     |
| everything          | `paid_use = true` under `[runs]` in `antctl.toml`          |

Only you can allow it, not an agent. It is off by default. antctl reads this from Claude Code only: Codex, Antigravity CLI and OpenCode don't say in what antctl reads whether a turn cost extra, so for them set what they may spend on the company's own pages. A model OpenCode runs with your API key is paid for by use.

### A tool that is logged out

When a run fails because its tool isn't logged in, the tool's models get no work and you are told once how to log in. antctl checks again by itself and uses them once it sees the login; `antctl doctor` checks at once.

## Running

| Command       | What it does                                                     |
| ------------- | ---------------------------------------------------------------- |
| `daemon`      | Run the background helper. `--detach` runs it with no console.   |
| `daemon stop` | Stop it. Its runs end interrupted.                               |
| `stop [task]` | Stop a task and everything under it, or everything with `--all`. A job that never ran is dropped at once. |
| `resume`      | Start again after `stop --all`.                                  |
| `update`      | Update antctl to the newest version and restart the helper.      |

## Flows and fleets

| Command | What it does                                                         |
| ------- | -------------------------------------------------------------------- |
| `flow`  | Check, explain, list, start and follow flows. See [Flows](flows.md). |
| `fleet` | Apply or save a whole fleet as one file.                             |
| `setups` | The ready setups for this folder: show one, or use it. See [Ready setups](setups.md). |
| `guide` | One page for agents: how to work with antctl, flows and fleets. `guide jobs` is a short one, only for handing out jobs. |

### Ready setups

```sh
antctl setups                         # the ready setups for this folder, and what each needs
antctl setups show <name>             # what one would make, and what can do harm
antctl setups use <name>              # make it: all of its parts, or none
```

`show` and `use` take `--model <slot>=<model>` for the model of one slot, `--set <blank>=<text>` for the answer to one question, and `--name <part>=<name>` for another name for one part. Each can repeat.

### Share a fleet

```sh
antctl fleet save my-team --share                        # writes a file you can post
antctl fleet apply -f https://…/my-team.toml --dry-run   # shows one from a link
```

`--share` leaves out your settings, your projects and their folders, and models only your computer has. A stored password shows as `[hidden: <name>]` (if your password store can't be read, no file is written), other known secrets are hidden too, and it lists the lines to read before you post the file. antctl sends nothing anywhere.

A fleet from a link is shown first, starting with what can do harm: the commands it runs, agents that can do anything (also the ones that can by your default), steps that may spend money or ask for your own setup, what starts by itself, and the credentials and sites it asks for. Then comes everything its agents are told. Each line of the file's own text stands behind a `|`, and a character that can't be seen is shown as its code. With `--json`, `harm` and `told` hold the same. The preview ends with the command that applies exactly that file. If the file changed since, antctl refuses it. Links must be https, and a file is at most 256 KB.

## Used by agents

`report`, `request`, `escalate` and `lesson` are for the agents antctl runs: they hand in a report, ask for a decision, pass a problem up, or write a lesson.
