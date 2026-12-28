# Set up Claude Code, Codex, Antigravity and OpenCode together

antctl runs the agent tools you already have, on the plans you already pay for. One tool is enough to start. This page is about getting all four ready, and what is special about each. For [another tool](#another-tool), look in `antctl create tool --list` first.

## Install and log in

Install each tool the way its vendor says and start it once to log in. antctl uses that login; you give antctl no password and no API key. Then:

```sh
npm i -g antctl
antctl doctor
```

`doctor` has a line for each tool:

```
ok       Antigravity CLI 1.6.3: ready, 8 model(s): antigravity/gemini-4-neon, ...
ok       Claude Code 2.1.354: ready, 15 model(s): claude-code/opus, claude-code/fable, claude-code/sonnet, ...
ok       Codex 0.172.0: ready, 2 model(s): codex/gpt-6-luna, codex/gpt-5.6-luna; 3 more aren't lanes: hidden in Codex's model picker; ...
ok       OpenCode 2.2.6: ready, 10 model(s): opencode/opencode/big-pickle, ...
```

A name like `claude-code/sonnet` is a lane: one model on one tool. You use it in `--lane` and in a flow's `who`. Your list will differ: it is what your logins offer.

## See that they really work

```sh
antctl check
```

It gives each tool's cheapest model a tiny task:

```
passed   claude-code/haiku: check passed in 14 s, low effort
passed   codex/gpt-6-luna: check passed in 13 s, low effort
passed   antigravity/gemini-4-neon: check passed in 22 s, low effort
```

A tool whose quota is used up is skipped, with the time it comes back.

## What is special about each

| Tool            | Good to know                                                                                                                                        |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code     | Follows the tool limits of a job closely: with `--tools read` it can only read.                                                                     |
| Codex | On Windows, `--tools edit` and `shell` run without Codex's own sandbox. `--tools read` can't write there. |
| Antigravity CLI | Runs Gemini, and the other models your Google plan includes there. Its web tools are always on. |
| OpenCode        | Only its own `opencode/...` models are added by themselves. Models of other providers you set up there are left out until you add them.             |

## Work you don't name a model for

`antctl assign "sum up notes.md"` takes the cheapest model that is ready. How to steer that, and how to use up quota you'd lose: [Use cheap models and spare quota](spare-quota.md).

## Leave one out

```sh
antctl init --tools claude-code,codex
```

switches the others off. `antctl lane` pauses a single model or a tool for a while.

## Another tool

Any other agent tool with a command line can be added. For a known tool there may be a ready adapter, filled in from the tool's own docs and not tried by us:

```sh
antctl create tool --list        # the known tools
antctl create tool copilot       # write that tool's adapter
antctl check --tool copilot      # does it work on your computer?
```

The check runs a small job on the tool. For a tool that isn't in the list, or when a step fails, see [Add your own agent tool](add-your-own-agent-tool.md).

## Next

- [Give the first job](../getting-started.md#your-first-job)
- [Have one model review another's work](review-with-another-model.md)
- [Use Codex and Gemini from Claude Code](codex-and-gemini-from-claude-code.md)
