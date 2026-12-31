<p align="center"><img src="assets/logo.png" width="120" alt=""></p>

<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/wordmark-dark.svg">
    <img src="assets/wordmark-light.svg" height="56" alt="antctl">
  </picture>
</h1>

<p align="center"><b>Run your coding agents as one team.</b><br>Claude Code, Codex, Antigravity and OpenCode, working together on the subscriptions you already pay for. Or <a href="https://antctl.com/docs/guides/add-your-own-agent-tool/">add another</a>: see <code>antctl create tool --list</code>.</p>

<p align="center"><a href="https://antctl.com">antctl.com</a></p>

<p align="center"><img src="https://raw.githubusercontent.com/antctl/antctl/main/assets/readme/flow.gif" width="900" alt="A request in Claude Code starts a flow in antctl: Claude plans, GPT builds, the tests run, Gemini reviews, and it waits for a yes"></p>

<p align="center"><sub>A real run on a small sample project. Waiting is sped up.</sub></p>

You ask for work in plain words, in the agent session you already use. antctl gives each part to an agent, runs it on the agent tools you have logged in to, and shows you all of it in one tree. Every run, answer and change is recorded in a local ledger on your machine.

antctl has no chat of its own. Your agent session is where you ask. The antctl UI is where you watch, and where you put a finished change in your folder, look at it, or drop it.

## What you can do with it

- **Give one request to a whole team.** A [flow](https://antctl.com/docs/flows/) gives each step to an agent or a command, checks the result, and asks you when a decision is needed.
- **Do the parts at the same time.** Work that splits into parts is done sooner, for more tokens. In our own test, six small modules took 58 seconds instead of 112 in one Claude Code session, and 24 modules took 110 instead of 307, with tokens worth 1.6 to 2 times as much. One small job alone is not faster.
- **Let another company's model check the work.** Your own words, the reviewer that comes with Claude Code or Codex, or a skill of yours: [who reviews](https://antctl.com/docs/guides/review-with-another-model/). For a job that is already done, `antctl second-opinion` does it in one command.
- **Keep going when a plan is empty.** An equal model on another plan takes the job, and antctl says so. A model you name as the only one is waited for: [when a plan is used up](https://antctl.com/docs/commands/#when-a-plan-is-used-up).
- **Use the skills you already have.** A skill made for one tool works with all four; tool servers and instructions come along too: [your own setup](https://antctl.com/docs/your-own-setup/).
- **Give an agent what the job needs.** A browser, a website you are logged in to, a key, web search or a memory. They stay with the agent when you move it to another tool: [what an agent can use](https://antctl.com/docs/what-an-agent-can-use/).
- **See everything, and how it is set up.** [The UI](https://antctl.com/docs/the-ui/) shows who does what, live. When a job is done, one key merges its change, shows the diff or opens its files. Press `tab` for Setup:

<p align="center"><img src="https://raw.githubusercontent.com/antctl/antctl/main/assets/readme/setup.gif" width="900" alt="The Setup screen of antctl: an agent and who takes over when its plan is empty, a flow and one of its steps, and how much of each plan is used"></p>

## Requirements

- Node 24 or newer.
- At least one agent tool installed and logged in: Claude Code, Codex, Antigravity CLI or OpenCode, or [your own](https://antctl.com/docs/guides/add-your-own-agent-tool/). For a known tool there may be a ready adapter, filled in from the tool's own docs and not tried by us: look in `antctl create tool --list` first.
- Windows is the main platform. Linux works (it is checked on Node 24 and 26 in Docker). macOS works too: people run it on their Macs. Reports are welcome.

## Install

```sh
npm i -g antctl
```

## First run

```sh
antctl doctor
```

`doctor` checks your agent tools (installed, logged in, which models) and your machine. The first antctl command sets up a folder of your own at `~/.antctl`; your projects are not touched.

Then open the UI:

```sh
antctl
```

Open the UI in a terminal window of its own, for example a second PowerShell window, next to the agent session you work in. Closing it stops nothing.

Now ask your agent session for something, or give a job from a terminal:

```sh
antctl assign "sum up notes.md in SUMMARY.md"
```

To see two models work together first, there is an [example that takes two minutes](https://antctl.com/docs/getting-started/#try-it-in-two-minutes): one writes, the tests run, the other reviews, and you decide. [Getting started](https://antctl.com/docs/getting-started/) has the rest.

## Agents with a name

Give an agent a name, a model and its rules once. After that, a job is one line:

```sh
antctl create person tester --lane claude-code/haiku --about "Writes small, clear tests." --rules "Run the tests before you report."
antctl assign tester --task "Add tests for an empty basket to price.test.js."
```

## Everyday commands

| Command                     | What it does                                              |
| --------------------------- | --------------------------------------------------------- |
| `antctl`                    | Open the UI: watch your agents and their work.            |
| `antctl assign "<job>"`     | Give a job to an agent. It runs in the background.        |
| `antctl status`             | What waits for you, what is running and what is done.         |
| `antctl wait <id>`          | Wait for a task to finish, then print its result.         |
| `antctl second-opinion`     | Have another company's model review the last finished job. |
| `antctl undo <id>`          | Take back what a job changed in your folder.              |
| `antctl doctor`             | Check this machine and your agent tools.                  |
| `antctl here`               | What runs in this folder and what waits for this session. |
| `antctl flow list`          | List your flows and the examples.                         |
| `antctl lane cap all cheap` | Use only cheap models.                                    |
| `antctl lane similar`       | Which models take over when a plan is used up.            |

`antctl --help all` lists every command. `antctl <command> --help` shows one. See [Commands](https://antctl.com/docs/commands/).

## How it works

- **Agents.** A person is an agent with a name, a model and rules. A process is a job that runs on its own, on a schedule or an event. Your session can create either from a plain request.
- **Flows.** A flow is a set of steps and who does each one. You can check, explain and run them. When the steps only become clear during the work, a flow can be a [script](https://antctl.com/docs/flow-scripts/) that decides them. See [Flows](https://antctl.com/docs/flows/).
- **The background helper.** `antctl daemon --detach` starts it. It starts and watches the runs. Closing a terminal or the UI does not stop the work. `antctl daemon stop` stops it.
- **The ledger.** antctl writes everything that happens to a local ledger, so you can look at it later: `antctl history`, `antctl ledger`, `antctl stats`.
- **Limits.** `antctl lane` pauses a model or a whole tool. `antctl limit` sets a limit on a person, a process or a project. Nothing is limited until you ask.

## Status

This is an early release. Expect rough edges.

Two dependencies are pre-releases on purpose. `playwright-core` is pinned to the version `@playwright/mcp` needs. The latest release of `@lydell/node-pty` is a beta.

## More

- [antctl.com](https://antctl.com): see it at work
- [Getting started](https://antctl.com/docs/getting-started/)
- [The UI](https://antctl.com/docs/the-ui/)
- [Commands](https://antctl.com/docs/commands/)
- [Flows](https://antctl.com/docs/flows/)
- [Guides](https://antctl.com/docs/#guides): another model reviews the work, several agents at once, an agent every night, and more
- [Contributing](CONTRIBUTING.md)
- [Security](SECURITY.md)

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
