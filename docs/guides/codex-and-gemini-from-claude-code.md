# Use Codex and Gemini from Claude Code

You work in Claude Code, and you also pay for ChatGPT or Google AI. With antctl your Claude Code session can hand work to Codex and to Gemini (through Antigravity CLI), wait for them, and bring the answers back to you. You stay in one conversation.

## Set it up

1. Install antctl and check which tools are ready:

   ```sh
   npm i -g antctl
   antctl doctor --verbose
   ```

2. Start Claude Code in your project, as always. antctl adds nothing to it: no plugin, no server, no change to its settings. Claude Code uses antctl by running its commands.

## Ask for it by name

A session doesn't know about antctl until you say so. Name it in the request:

> Use antctl to ask Codex and Gemini which one thing in price.js they would change first. Then tell me where they agree.

The first time, Claude Code may ask whether it may run `antctl` commands. If it doesn't know how to use antctl, tell it to run `antctl guide` first: one page for agents, with the commands and examples.

## What came back in a real run

Claude Code put the question to both with `antctl ask`, compared the answers and checked them in the code. Shortened:

> They agree that the first fix belongs in `total()`'s input validation, but they pick different fields this time.
>
> - Codex: check `price` with `Number.isFinite`. `{price: Infinity, qty: 1}` returns `Infinity`.
> - Gemini: validate `qty`. `[{price: 2, qty: 3}, {price: 5}]` returns `NaN`.
>
> My view: I'd do `qty` first, since a simple missing field breaks the whole total.

Asked again, a model may answer differently, as Codex did here. That is a reason to ask more than one.

## The same without a session

```sh
antctl ask "Which one thing in price.js would you change first, and why?"
```

`antctl ask` sends a question to one model of each vendor at once and prints their answers. They can read the project's files and change nothing. `--lanes` names the models, and `--judge <model>` lets one compare the answers.

## Requests that work well

- "Use antctl to have Gemini review my last commit."
- "Use antctl to let Codex write the tests for this file while we go on here."
- "With antctl, start the flow second-opinion for this change." See [Have another model review it](review-with-another-model.md).

## Good to know

- **Questions come back to your session.** When an agent needs a decision, Claude Code sees it while it waits for the job, or the next time it runs an antctl command. The UI shows it at once.
- **Watch it.** Run `antctl` in a second terminal window to see what each agent is doing.
- **Limits.** "Read only" becomes `--tools read` on the job, as far as the other tool allows it. antctl is not a sandbox: see [Security](../../SECURITY.md).
- A Codex or OpenCode session can do the same: it only has to run antctl's commands.
