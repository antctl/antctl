# Use Codex and Gemini from Claude Code

You work in Claude Code, and you also pay for ChatGPT or Google AI. With antctl your Claude Code session can hand work to Codex and to Gemini (through Antigravity CLI), wait for them, and bring the answers back to you. You stay in one conversation.

## Set it up

1. Install antctl and check which tools are ready:

   ```sh
   npm i -g antctl
   antctl doctor
   ```

2. Start Claude Code in your project, as always. antctl adds nothing to it: no plugin, no server, no change to its settings. Claude Code uses antctl by running its commands.

## Ask for it by name

A session doesn't know about antctl until you say so. Name it in the request:

> Use antctl to get two opinions on price.js: one from Codex and one from Gemini. Ask each for the one thing it would change first, read only. Then tell me where they agree.

The first time, Claude Code may ask whether it may run `antctl` commands. If it doesn't know how to use antctl, tell it to run `antctl guide` first: one page for agents, with the commands and examples.

## What came back in a real run

Claude Code gave the job to both, waited, and answered after a minute and a half:

> They agree: the first thing to change is to validate `item.qty` in `total()`, before it's multiplied at `price.js:9`.

It also said what went wrong on the way. With read-only tools, Codex couldn't open the file on Windows, so Claude Code pasted the file into a second job for Codex. It checked the finding in the code itself before it reported.

## Requests that work well

- "Use antctl to have Gemini review my last commit."
- "Use antctl to let Codex write the tests for this file while we go on here."
- "With antctl, start the flow second-opinion for this change." See [Have another model review it](review-with-another-model.md).

## Good to know

- **Questions come back to your session.** When an agent needs a decision, Claude Code sees it while it waits for the job, or the next time it runs an antctl command. The UI shows it at once.
- **Watch it.** Run `antctl` in a second terminal window to see what each agent is doing.
- **Limits.** "Read only" becomes `--tools read` on the job, as far as the other tool allows it. antctl is not a sandbox: see [Security](../../SECURITY.md).
- A Codex or OpenCode session can do the same: it only has to run antctl's commands.
