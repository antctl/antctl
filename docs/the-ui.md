# The UI

```sh
antctl
```

The antctl UI shows, in a terminal, what all your coding agents are doing: Claude Code, Codex, Antigravity CLI, OpenCode and [any you added](guides/add-your-own-agent-tool.md), in one tree. `antctl` with no command opens it. `antctl ui [folder]` opens it for another folder. The UI works in any terminal. Open it in a terminal window of its own, such as a second PowerShell window, next to your agent session.

The UI is for watching, and for finishing what a job left: merge it, look at its change, open its files, try it again or drop it. You give jobs and answer questions in your session. Closing the UI stops nothing, and opening it again shows everything as it is. The window must be at least 60 columns wide and 12 rows high.

![The antctl UI: a flow of five steps on the left, and on the right what the reviewer said](https://antctl.com/assets/ui.png)

## What it shows

The UI shows the work of one folder's project: the tree of agents, tasks and flow runs on the left, and the one you select on the right.

**The header** shows the folder, how many agent sessions are open, how many agents are working (and how many are queued), how many things wait for you, how many finished changes are not in your folder yet (`1 to merge`), the tokens used, and the clock. It warns when the background helper is not running while something waits for it and, where there is room, names the command that starts it. The `[ Setup ]` button at its right end opens [Setup](#setup). In a narrow window the header shortens or leaves out the less needed words; the button, what waits for you and the warning stay.

In a folder where nothing has run yet, the UI says how to begin and which of your agent tools are ready.

**The tree** starts with sessions: the agent sessions you work in. Work hangs under the session that started it. Work started from a terminal with no session shows under `started without a session`.

Under each session the work is in groups, in this order:

- `waits for you`: questions a live agent asks you, and ended jobs that are yours to decide: stopped short, blocked or waiting for a review.
- `working now`: what runs or is queued.
- `on, nothing to do`: agents that [stay on](commands.md#agents-that-stay-on) and wait or sleep. Nothing runs for them. Select one to read its whole conversation.
- `done`: everything else that ended, failed and stopped included. Jobs you stopped yourself, or that an agent decides, are marked `to decide`.

Flow runs show their steps, one row per step.

A done job whose work is in a copy says so on its row: `not in your folder yet`, `merged`, `undone`, `conflicted with main` when its last merge stopped on a conflict, or `only a part merged` when it committed again after its merge. One that is [sent back](guides/review-with-another-model.md#send-it-back) says `being fixed by <id>`, `fixed by <id>`, then `merged with <id>`, or that its fix stopped short or waits for an answer.

Each row has two lines. The first starts with a state icon:

| Icon | State         |
| ---- | ------------- |
| `●`  | working       |
| `○`  | queued        |
| `?`  | waits for you |
| `!`  | held          |
| `◌`  | on, waiting   |
| `✓`  | done          |
| `×`  | failed        |
| `■`  | stopped       |

At the end of an ended row's first line you see how it ended, for instance `→ done` or `→ failed`.

The second line is dim: the time span, why it failed if it did, what started it, and more. A task that only your cap on a model holds back reads `waits: capped by you`, with the command that lifts it.

**The right side** shows the selected agent, step or run. For something that waits for you it says why, what is asked, and in which session to answer. For a job to decide it shows the command to go on with, ready to copy: `antctl merge <id>`, or `antctl task <id> retry`, `accept`, `fail` or `drop`. A question shows none: it is answered in the session. An agent reads like a chat, while it works and after: what it says in full, and the tools it used between two messages as one line with their count:

```
The tests need a small change first.
▸ 25 tool uses · 1 failed
Now the login page.
▸ 8 tool uses
```

Click a count to see each use and what came back, or press `t` to open or close them all. While the agent works, the view follows the newest line. Scroll up and it stays where you are; scroll to the end to follow again.

A command step shows its command and what it prints while it runs. Press `enter` to see the right side full size.

## Keys

| Key           | What it does                                                               |
| ------------- | -------------------------------------------------------------------------- |
| `↑` `↓`       | Pick a row.                                                                |
| `←` `→`       | Fold or open a branch.                                                     |
| `enter`       | Show the right side full size. `esc` goes back.                            |
| `w`           | Go to the next thing that waits for you. A click on `N wait for you` too.  |
| `t`           | Open or close every count of tool uses.                                    |
| `s`           | Stop the agent, or the flow run, and everything under it. It asks first.   |
| `m`           | Put a finished change in your folder, as `antctl merge` does. It asks first. |
| `v`           | See what the job or the flow changed. `v` or `esc` goes back.              |
| `o`           | Open a file the job made or changed in its usual program.                  |
| `r`           | Try a job again that stopped short, with the same model. It asks first.    |
| `d`           | Drop a job that stopped short or has not started. It asks first.           |
| `pgup` `pgdn` | Page the tree. In the full-size view, scroll it.                           |
| `[` `]`       | Scroll the right side. The mouse wheel works there too.                    |
| `home` `end`  | The first and the last row (`g` and `G` do the same).                      |
| `x`           | Hide the row and everything under it. What is open there still counts.     |
| `X`           | Show or hide the hidden items.                                             |
| `tab`         | Open Setup, and go back. A click on `[ Setup ]` opens it too.              |
| `f`           | Open `Suggest flows` on Setup.                                             |
| `?`           | Show the icons and keys. The arrows, page keys and the wheel scroll them.  |
| `q`           | Close the UI. The work goes on.                                            |

The keys `m`, `v`, `o`, `r` and `d` show in the key bar only when they work on the row you picked. What came of one shows on the right side. After a merge the row says how to undo it: `antctl undo <id>`. With several files, `o` lists them to pick from. A file that could run, such as a script or a program, is never opened: its folder is.

In a narrow window the key bar at the bottom leaves some keys out; `?` lists them all. A click on a key in the bar does the same as pressing it, on Setup too.

When hidden rows have something open, the button says so: `show 2 hidden, 1 waits for you, 1 to decide`.

A click selects a row. A click on an arrow or a group row folds it. Older sessions show 10 at a time under a row `show 10 more`.

## Colors

The UI asks your terminal whether its background is light or dark and picks its colors to match; when the terminal doesn't answer, it uses the dark ones. To choose yourself, set `colors` under `[ui]` in `~/.antctl/colonies/main/antctl.toml` to `light` or `dark`. With `NO_COLOR` set it uses none.

## Suggest flows

The last row of Setup, `Suggest flows`, lets antctl look at how you worked in this folder before and suggest flows, agents and jobs that fit. It first shows what it would read and about how many tokens that uses. Nothing starts before you press `[ Start ]`.

- The suggestions go to the agent session you last used in this project, or to the next one there that uses antctl. Answer them in that session; nothing is made until you say yes to a suggestion.
- You can close the UI after the start. It goes on in the background.
- `[ Not now ]` is kept for this folder: no session asks about it there again. The row stays, so you can start it later.

Until you gave an answer for the folder, the work screen shows `[ Suggest flows ]` at the top when there are past sessions to read and a model is ready. `f` on the work screen opens the row at any time.

## Copying text

Drag over text and let go: it is on your clipboard, and the bottom of the right side says so. A double click copies one word, such as an id or a path. This works on Setup too.

- Only the side where you started is selected, never the tree and the right side together.
- You get the text as it was written: a sentence, path or command that was wrapped comes back as one line.
- Drag past the top or the bottom to scroll and take more than fits.
- While something is selected that side holds still, also when the agent goes on writing. `esc` lets go of it. A click or another key lets go of it too, and does what it always does.
- `ctrl+c` copies again what is selected. With nothing selected it closes the UI.

Over SSH, antctl asks your terminal to copy. Most terminals do; some need it turned on in their settings. On Linux it uses `wl-copy` or `xclip` when you have one of them.

## Setup

![The Setup screen: the agents, flows and jobs on the left, one agent on the right](https://antctl.com/assets/setup.png)

Setup is a second screen, for looking at what you have set up. Open it with `tab` or the `[ Setup ]` button. The list is on the left, and what you pick shows on the right:

- **Runs by itself:** jobs that start on a schedule or on an event, the next one first. The group shows only when there is one.
- **Agents:** the model with how much of its plan is used, what takes over when that plan is empty, where it works, its limits, how often it was used, its rules, what it can do, and the flows that use it.
- **Flows:** every step in order, who does it, and where it can go back or end. Click a step to see what it is told, what it gets and gives, and what happens when it takes too long.
- **Standing jobs:** jobs that start by themselves or that you keep. Each shows how it starts, its model, where it works and who it reports to.
- **Models and plans:** how much of each plan is used, and who uses which model.

Agents and jobs that work only in other projects are behind `▸ N more in other projects` at the end of their group.

An agent takes a fallback when its own model can't be used, for example because its plan is used up. When it names none, antctl takes an equal model on another plan (see [When a plan is used up](commands.md#when-a-plan-is-used-up)). On the work screen, the first line of such an agent says which model it runs on and why.

Apart from `Suggest flows`, Setup only reads. To change something, tell your session.

A line that starts with `▸` has more behind it: press `enter` or click it to open it. An underlined name takes you to that agent, flow or job; `←` and `→` go between the names on one line. `[ ← Work ]` or `tab` takes you back to the work, which is as you left it; `esc` goes back one step at a time. `!` marks something that can't run; the right side says why.

In a narrow window one side shows at a time: pick a row to see it, and `[ ← List ]` goes back to the list.

## Answering

The UI does not take answers. A question shows as `waits for you` with the session to answer in. Answer there, or with `antctl answer <id> "<answer>"`.

Your session is told once, in full. While you haven't answered, it reminds you in one line, at most once every 30 minutes. In Herdr, antctl types both into the session, the reminder only after one of your turns, so never while nobody works in it. In any other terminal both come with the next `antctl` command the session runs. To change how often, set `remind_minutes` in `~/.antctl/colonies/main/antctl.toml`; `0` turns reminders off.

## Sessions

`antctl here` lists what runs in a folder and what waits for each open session. `antctl leave` takes the current session out of antctl without closing it; its open questions go to another session. `antctl join` brings it back.

The UI also opens by itself, once, when an agent session starts work in a folder and no UI is open for it: in a new PowerShell window on Windows, in Terminal on macOS, and in the desktop's terminal on Linux (skipped when none is found). To turn this off, set `ui_auto_open = false` in `~/.antctl/colonies/main/antctl.toml`.
