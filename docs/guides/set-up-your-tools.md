# Set up Claude Code, Codex, Antigravity and OpenCode together

antctl runs the agent tools you already have, on the plans you already pay for. One tool is enough to start. This page is about getting all four ready, and what is special about each.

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
| Antigravity CLI | Runs the Gemini models. Its web tools are always on.                                                                                                |
| OpenCode        | Only its own `opencode/...` models are added by themselves. Models of other providers you set up there are left out until you add them.             |

## Who gets work you don't name a model for

`antctl assign "sum up notes.md"` names no model, so antctl picks one. It picks among models with the tier `cheap` or `mid`, never a `strong` one. `doctor` says when a tool has no such model. To let one get this work:

```sh
antctl lane tier antigravity/gemini-4-hydrogen cheap
```

To use only cheap models for everything: `antctl lane cap all cheap`. More in [Use cheap models and spare quota](spare-quota.md).

## Leave one out

```sh
antctl init --tools claude-code,codex
```

switches the others off. `antctl lane` pauses a single model or a tool for a while.

## Next

- [Give the first job](../getting-started.md#your-first-job)
- [Have one model review another's work](review-with-another-model.md)
- [Use Codex and Gemini from Claude Code](codex-and-gemini-from-claude-code.md)
