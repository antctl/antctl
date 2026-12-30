# Run several coding agents at once with git worktrees

Two agents in the same folder edit over each other. The usual cure is a git worktree for each: its own copy of the project, on its own branch. antctl makes the worktree, runs the agent in it, and merges the result when you say so.

## The quick way

`parallel-agents` is a ready setup: one command makes a person, `parallel-builder`, that builds the small jobs you give it, each in its own copy of the project. It asks nothing, and it needs a project in git. You then give it each job with `--worktree fresh`, so every job gets its own copy.

```sh
antctl setups show parallel-agents
antctl setups use parallel-agents
antctl assign parallel-builder --worktree fresh --task "<job>"
```

antctl picks models you have. `--model <slot>=<model>` names another one; the slots of each setup are in [Ready setups](../setups.md).

## Start them

Commit your work first, and push it if the project has a remote called `origin`: a new copy starts from the main branch there, so it doesn't have what you haven't pushed. Without a remote it starts from your last commit.

With the quick way, give each job to `parallel-builder` as shown above. Without it, give each job its own copy with `--worktree fresh`, to a model you name. Use models you have; `antctl status --lanes` lists them:

```sh
antctl assign --bare --lane claude-code/sonnet --worktree fresh --task "Add a function removeItem(items, name) to price.js, with a test."
antctl assign --bare --lane "codex/<model>" --worktree fresh --task "Write USAGE.md: how a shop uses price.js, with one example."
antctl assign --bare --lane "antigravity/<model>" --worktree fresh --task "Make total() throw a clear error when an item has no price, with a test."
```

Each command prints a task id and returns at once. Without `--worktree`, a job works in your folder itself.

## Follow them

`antctl` opens the UI with all three in one tree. In a terminal:

```sh
antctl status        # what runs, what is done, what isn't merged yet
antctl wait <task>   # wait for one, then print its report
```

A finished job says who did it, what it changed and whether that is in your folder:

```
done by claude-code/sonnet · 11k tokens
changed   price.js
nobody checked it
yours?    not in your folder yet: antctl merge 501afb1a
```

## Look, then merge

```sh
antctl diff <task>
antctl merge <task>
```

This merges the commit into the main branch on your machine and pushes nothing. When a job handed in a pull request instead, it is merged on GitHub.

In our run all three were merged one after the other. Two of them had changed the same two files in different places, which git put together, and all six tests passed afterwards. Run your tests after the last merge: each agent only tested its own copy.

If two jobs changed the same lines, nothing is merged, you are told and `merge` exits 1. `antctl undo <task>` takes back a merge made on your machine. In [the UI](../the-ui.md), `v` shows a job's diff and `m` merges it.

## Good to know

- **Split the work by place.** Jobs that touch different parts of the code merge by themselves.
- **It needs git.** In a folder without version control there are no worktrees; the job works in the folder itself and says so.
- **Where the copies are:** in antctl's own folder, `~/.antctl/colonies/main/work/<project>/`, not next to your project. `antctl project set <name> --worktrees <folder>` puts new ones elsewhere.
- **A copy has only what is in git.** Files git ignores, such as a local `.env`, aren't there unless the project's setup brings them.
- **Each agent uses its own plan.** The three jobs above used 11,000, 65,000 and 26,000 tokens.
