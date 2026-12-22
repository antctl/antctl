# Commands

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
| `assign`               | Give a job to an agent: in plain words, to a person or to a model.  |
| `task <id> [decision]` | Show a task, or decide on one: `retry`, `accept`, `fail` or `drop`. |
| `wait <id>`            | Wait until a task, goal or flow run is done or needs someone.       |
| `goal`                 | Add a goal, set its priority, cancel it or close it.                |
| `plan <goal>`          | Write or change a goal's plan.                                      |
| `inbox`                | List your inbox, or dismiss an item.                                |
| `decide <id> <answer>` | Answer a request addressed to you.                                  |
| `answer <id> [answer]` | Answer a question an agent asked you.                               |
| `message`              | Send a message to a person, a process or yourself.                  |
| `outputs`              | List what tasks produced and where each output is.                  |
| `watch`                | Follow an agent live.                                               |

`assign` options include `--lane <model>` (for example `claude-code/haiku`), `--effort`, `--tools` (`none`, `read`, `edit`, `shell`, `full`), `--done-when`, `--waits-for` and `--worktree`. By default a job works in the project's folder.

## Look

| Command    | What it does                                                             |
| ---------- | ------------------------------------------------------------------------ |
| `status`   | What runs, what needs you, goals, the team and the models per tool.      |
| `tree`     | A folder's work as a tree.                                               |
| `here`     | What runs in this folder, what waits, what's new. `--full` shows all.    |
| `ui`       | Open the UI.                                                             |
| `stats`    | The scorecard per model, effort, person and kind; `--tokens` for tokens. |
| `history`  | A file's or a run's changes: list, compare or undo.                      |
| `ledger`   | List history rows.                                                       |
| `takeover` | Take the open questions of closed or left sessions.                      |
| `leave`    | Take this session out of antctl without closing it.                      |
| `join`     | Bring this session back.                                                 |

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

Every agent gets the rules for everyone, an agent working in a project also gets that project's, and a person gets its own, in general and in that project. When they disagree the job wins, then the person in that project, the project, the person and everyone, but a rule for everyone that starts with `always:` is never overridden. A rule is something an agent reads and follows, so what must never happen belongs in a limit or in the tools an agent gets.

## Code and projects

| Command   | What it does                                                       |
| --------- | ------------------------------------------------------------------ |
| `diff`    | Show what a task or run changed.                                   |
| `merge`   | Merge the commit a task handed in. `--undo` reverts a local merge. |
| `project` | Add, change, remove, list or show projects.                        |
| `helpers` | List the helpers (subagents) of every agent session in the folder. |
| `browser` | antctl's browser profile: log in once, or finish a step by hand.   |

## Setup and limits

| Command                         | What it does                                                                                                      |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `doctor`                        | Check this machine and your agent tools.                                                                          |
| `init`                          | Set antctl up, or add what is missing. Your first command does it.                                                |
| `check`                         | Run a tiny test task on each agent tool's cheapest model.                                                         |
| `lane`                          | Pause or resume a model or a tool. `lane tier` sets a model's tier. `lane cap all cheap` uses only cheap models.  |
| `limit`                         | Set or remove a limit on a person, process or project.                                                            |
| `grant`, `revoke`, `credential` | Give an agent a credential, a site or a person to run as; take it back; store a value in your OS credential store. |
| `mods`                          | List modifications.                                                                                               |
| `sync`                          | Set this folder up from its history, or sync what is new.                                                         |

## Running

| Command       | What it does                                                     |
| ------------- | ---------------------------------------------------------------- |
| `daemon`      | Run the background helper. `--detach` runs it with no console.   |
| `daemon stop` | Stop it. Its runs end interrupted.                               |
| `stop [task]` | Stop a task and everything under it, or everything with `--all`. |
| `resume`      | Start again after `stop --all`.                                  |

## Flows and fleets

| Command | What it does                                                         |
| ------- | -------------------------------------------------------------------- |
| `flow`  | Check, explain, list, start and follow flows. See [Flows](flows.md). |
| `fleet` | Apply or save a whole fleet as one file.                             |
| `guide` | One page for agents: how to turn a request into a flow or a fleet.   |

## Used by agents

`report`, `request`, `escalate` and `lesson` are for the agents antctl runs: they hand in a report, ask for a decision, pass a problem up, or write a lesson.
