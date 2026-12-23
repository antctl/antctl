# Make a reusable coding agent with its own rules and limits

If you keep typing the same instructions for a reviewer or a tester, make it once. In antctl such an agent is a person: a name, a model, what it is for, its rules, and what it may do. You then give it work by name.

## Make a reviewer

```sh
antctl create person reviewer --lane antigravity/gemini-4-hydrogen --about "Finds bugs and says how bad each one is."
antctl rule add reviewer "Report at most three findings, worst first."
antctl rule add reviewer "Name the file and line of each finding."
antctl person set reviewer --tools read
```

It works in the project you are in. For all your projects, add `--everywhere` when you create it. `antctl person show reviewer` shows what you have.

You can also ask your agent session: "Use antctl to make a reviewer that only reads and reports at most three findings."

## Give it work

```sh
antctl assign reviewer --task "Review price.js." --done-when "Every finding is in the summary, with its file and line and how bad it is."
```

`--done-when` matters: it says what has to be in the report. This is what came back in a real run:

```
1. [High] price.js:9 - item.qty is unvalidated; missing/NaN qty silently makes total NaN, and negative qty reduces it.
2. [Medium] price.js:21 - formatPrice calls amount.toFixed(2) without checking type/finiteness, throwing on non-numbers or returning "NaN".
3. [Low] price.js:25 - removeItem reads item.name without null-checking item, throwing TypeError on nullish elements.
```

A flow can use it too: write `who = "reviewer"` in a [flow's](../flows.md) step.

## Rules, tools and limits are different things

| What    | Example                                       | What it does                                                             |
| ------- | --------------------------------------------- | ------------------------------------------------------------------------ |
| A rule  | `antctl rule add reviewer "..."`              | The agent reads it and follows it. It is an instruction, not a lock.     |
| Tools   | `antctl person set reviewer --tools read`     | What it can do at all, as far as its agent tool allows.                  |
| A limit | `antctl limit set reviewer max_effort medium` | antctl itself holds to it: models, effort, budget, how many run at once. |

What must never happen belongs in tools or a limit, not in a rule.

## Change its model

```sh
antctl handoff reviewer --lane claude-code/sonnet
```

It keeps its name, rules and limits, and its open tasks move too. That is handy when one plan runs out.

## Good to know

- It remembers nothing between jobs, unless you let it learn: `antctl person set reviewer --ability learning`.
- `antctl retire person reviewer` retires it.
- On Windows, an agent on Codex can't read files with `--tools read` in 0.4.0. Use another tool for a reader.
