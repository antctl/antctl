# Getting started

antctl is a command-line tool that runs coding agents (Claude Code, Codex, Antigravity CLI and OpenCode) together on your own machine, on the plans you already have. Those four are ready to use, or [add your own](guides/add-your-own-agent-tool.md): for a known tool there may be a ready adapter, filled in from the tool's own docs and not tried by us, listed by `antctl create tool --list`. This page takes you from the install to your first finished job.

## The short way

In your project's folder, tell the agent session you already work in (Claude Code, Codex, Antigravity CLI or OpenCode):

> Install antctl with `npm i -g antctl`, run `antctl doctor`, then `antctl guide`, and set it up for this project.

The session installs it (you need Node 24 or newer), checks which of your agents are ready, learns how antctl works, and asks you whether it may look at how you worked in this folder before. It asks when there are past sessions of Claude Code, Codex or OpenCode here; those of Antigravity CLI can't be read yet. On yes you get a few suggestions that fit the project and the models you have. Nothing is made until you say yes to one. [What happens then](guides/set-up-from-your-past-work.md), step by step.

The rest of this page does the same by hand.

## Install

You need Node 24 or newer.

```sh
npm i -g antctl
```

When a newer version is on npm, antctl says so once a day, in one line after a command you run in a terminal, with the command that updates it; the UI's header and `antctl doctor` show it too. `antctl update` installs it and restarts the background helper. While agents are working it changes nothing and tells you; `--force` updates anyway and interrupts them. antctl never updates by itself. An antctl older than this command is updated with `npm i -g antctl`, then `antctl daemon stop` and `antctl daemon --detach`. The background helper asks npm at most once a day; commands never wait on the network. The line never shows with `--json`, in CI or inside an agent's run. To turn the check off, set `update_check = false` in `~/.antctl/colonies/main/antctl.toml`, or set the `NO_UPDATE_NOTIFIER` environment variable.

## Agent tools

antctl runs your jobs on agent tools you install and log in to yourself. Claude Code, Codex, Antigravity CLI and OpenCode are ready to use; install at least one and log in the way that tool says. You can also [add your own](guides/add-your-own-agent-tool.md); look in `antctl create tool --list` first.

antctl is not a sandbox. The agents run as you, so they can read and change what you can. You can give a job fewer tools (`--tools read`, for example), and antctl applies that as far as the agent tool allows.

**Your own setup comes with you.** An agent gets what your own session in that folder gets, on the tool it runs on: skills, subagents, commands, tool servers, hooks, plug-ins and your personal instructions. To give it less, see [Your own setup](your-own-setup.md).

**Still, don't rely on your agent tools' own settings to limit an agent.** It acts as you without asking, not every tool can take every part, and `own_setup` can leave them out. For a rule every agent should follow, use `antctl rule add everyone "<rule>"`, or `antctl rule add project:<name> "<rule>"` for one project. A rule is an instruction the agent reads, not a lock.

A project's own `AGENTS.md`, `CLAUDE.md` or `GEMINI.md` reaches every agent that works there. One in a folder above the project doesn't: the first job in the project names it and prints the command that makes it a rule. See [Security](../SECURITY.md).

## Check the machine

```sh
antctl doctor
```

`doctor` checks your agent tools and your machine. It enables the models that are ready and lists only what needs you, with how to fix it. When nothing does, it says `all well`. You can run it any time. `antctl doctor --verbose` shows every check, with the tools that are ready and the models each one offers.

The first antctl command on a machine sets up your own folder, `~/.antctl`, with settings at their defaults and an empty ledger. It does not change your projects.

## Open the UI

```sh
antctl
```

Open it in a terminal window of its own, such as a second PowerShell window, next to the agent session you work in. See [The UI](the-ui.md).

## Try it in two minutes

One model writes a small change, the tests run, a model of another company reviews it, and you decide. This makes a tiny project to try it on. The commands are the same in PowerShell and in a Unix shell; you need git.

```sh
mkdir basket
cd basket
git init
npm init -y
npm pkg set type=module scripts.test="node --test"
git add .
git commit -m start
antctl setups use second-opinion --set test="npm test"
antctl flow start second-opinion --input "Add price.js with total(items), the sum of price times count, and a test."
```

The start names the two models and prints the run's id. Watch it in the UI, or wait until it waits for you:

```sh
antctl wait <run>
antctl answer <run> yes
```

In a real run it took under a minute and about 70,000 tokens, more than half of them re-read from the cache. The reviewer sent the first version back once, because the function had no comment that says what it returns. The new files are in the folder, not committed. When you are done, delete the folder, and the flow's file `~/.antctl/colonies/main/flows/second-opinion.toml`.

**With one agent tool only,** let the model write with a check, then have the tool's own reviewer look at it. Here with Claude Code; for Codex, name one of its models:

```sh
antctl assign --bare --lane claude-code/haiku --check "npm test" --task "Add price.js with total(items), the sum of price times count, and a test."
antctl wait <task>
antctl assign --bare --lane claude-code/haiku --review built-in --task "Review what I haven't committed."
```

`antctl wait` on the review prints its verdict, `approve` or `changes-requested`, with the findings, and exits 1 unless it approves.

**To use only cheap models** from now on:

```sh
antctl lane cap all cheap
antctl lane cap all all     # every model again
```

The example above and some other ready setups ask for a stronger model. With only cheap ones, name the model yourself: `--model writer=claude-code/haiku`.

## Your first job

In an agent session, ask in plain words and say that it should use antctl, for example: "Use antctl to have another model review my last change." antctl adds nothing to your agent tools, so a session doesn't use it unless you say so. If the session doesn't know antctl, tell it to run `antctl guide` first.

You can also give a job from a terminal:

```sh
antctl assign "sum up notes.md in SUMMARY.md"
```

The job runs in the background. The command prints an id.

To pick the model yourself:

```sh
antctl assign --bare --lane claude-code/haiku --task "list the TODOs"
```

`antctl status --lanes` lists the models on this machine.

## Learn from your past work

`antctl sync` reads how you worked in this folder before. It then proposes a project, persons, processes, flows and settings. Nothing is made without your OK.

You don't have to remember it. The first time an agent session uses antctl in a folder with past sessions, antctl tells the session to ask you. The session asks you once, after it finishes what you asked for. Answer yes or not now:

```sh
antctl sync --setup-answer yes   # yes, look and suggest
antctl sync --setup-answer no    # not now
```

It reads:

- the past sessions of your agent tools in this folder, at most the newest 20;
- the instruction files of the folder and your tools' memory for it;
- the folder's commits.

Your stored passwords are hidden in what it reads (they show as `[hidden: <name>]`), and other known secrets are removed. You can also run `antctl sync` yourself at any time. `antctl sync --list` shows what it would read and starts nothing. In the UI, `Suggest flows` does the same with a button; see [The UI](the-ui.md#suggest-flows).

[Get flows that fit how you already work](guides/set-up-from-your-past-work.md) shows one from start to end.

## Watching it

- Open the UI with `antctl`. Pick an agent in the tree to follow what it says and does. When its job is done, `m` puts the change in your folder, `v` shows it and `o` opens its files.
- `antctl status` lists what is running, what is done and what waits for you.
- `antctl wait <id>` waits until the task is done or needs someone, then prints its result. It exits 0 when the task ended done; for a review, when the reviewer approves.
- `antctl diff <id>` shows what a task changed.

## Answering a question

An agent that needs a decision asks. The question is for the agent session that started the work: the session sees it while it waits with `antctl wait`, or the next time it runs an antctl command. The UI shows it at once as `waits for you`, with the session to answer in.

You can also answer from any terminal:

```sh
antctl inbox
antctl answer <id> "yes, go on"
```

`antctl here` shows what waits for the session you are in.

## When the work ends

A finished task may wait for your decision. `antctl task <id> accept` takes it. `retry`, `fail` and `drop` do the other things. To merge what a task handed in, use `antctl merge`.

## What to try next

A ready setup is the quickest start: one command makes a flow or a person for a common job, with the models you have.

- [Ready setups](setups.md): what each one makes, and the command that makes it
- [Get flows that fit how you already work](guides/set-up-from-your-past-work.md)
- [Have Gemini or GPT review what Claude Code wrote](guides/review-with-another-model.md)
- [Use Codex and Gemini from Claude Code](guides/codex-and-gemini-from-claude-code.md)
- [Run several agents at once with git worktrees](guides/parallel-agents.md)

## The background helper

The background helper runs your jobs, so they go on when you close the terminal. The first `antctl assign` starts it, and it stops by itself after 30 quiet minutes (`daemon_idle_stop` in `antctl.toml`). To keep it running, for example for flows on a schedule, start it yourself:

```sh
antctl daemon --detach
```

`antctl daemon stop` stops it. The runs it started end interrupted.

## Remove antctl

First look for work you still want: the copies agents worked in are in `~/.antctl/colonies/main/work`, and what they handed in is on branches in your projects. Then:

1. `antctl daemon stop`, and close the UI's windows.
2. `npm rm -g antctl`
3. Delete the folder `~/.antctl`. Your settings, agents, flows and the history of all work are in it, and are gone for good.

antctl adds nothing to your agent tools. These stay behind, if you had them:

- **Branches in your projects.** Work done in a copy has a branch whose name starts with `antctl/`. In the project, `git worktree prune` forgets the deleted copies, `git branch --list "antctl/*"` shows the branches, and `git branch -D <name>` deletes one.
- **Credentials you stored.** They are in your system's credential store, under names that start with `antctl:`.
- **Folders you chose yourself,** with `antctl project set <name> --worktrees <folder>` or `ANTCTL_HOME`.
- **Files agents wrote or changed** in your projects, and the past sessions your agent tools keep.
