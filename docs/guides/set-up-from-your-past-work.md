# Get flows that fit how you already work

You have worked in this project with a coding agent for weeks. The steps you repeat are in those sessions: plan, build, test, have it checked. antctl can read them and suggest flows, agents and jobs for the work you do again and again, on the models you have.

## Start it from your agent session

In the project's folder, tell Claude Code, Codex, Antigravity CLI or OpenCode:

> Install antctl with `npm i -g antctl`, run `antctl doctor`, then `antctl guide`, and set it up for this project.

`antctl doctor` finds the agents you have, and `antctl guide` tells the session what it needs to know. In a folder with past sessions that was never set up, it also tells it to ask you one thing: may antctl look at how you worked here before? The session says how many past sessions there are and the most tokens it can use. It starts only after your yes.

With antctl installed already you don't need that sentence. The first time a session uses antctl in such a folder, it asks you.

## Or press a button

Open the UI with `antctl`, then `[ Suggest flows ]` at the top, or press `f`. You see what there is to read and about how much it uses, then `[ Start ]` or `[ Not now ]`.

## Or type it

```sh
antctl sync --list   # what it would read, and about how much that uses; starts nothing
antctl sync          # the same, then it asks you and starts
```

## What it reads

- The past sessions of Claude Code, Codex and OpenCode in this folder, at most the newest 20 from the last 90 days: what you wrote and the agent's last reply to it. Not the tool calls and what they printed. Antigravity CLI keeps its sessions in a form antctl can't read yet.
- The folder's instruction files, such as `AGENTS.md`, and your tools' memory for it.
- The folder's commits.

Your stored passwords are hidden (they show as `[hidden: <name>]`) and other known kinds of secret are removed before anything is sent to a model. If your password store can't be read, nothing is sent. A small model sums the sessions up, a stronger one makes the suggestions. By default one vendor's model reads the sessions of all your tools. To keep each tool's sessions with its own vendor, set `per_vendor = true` under `[sync]` in `~/.antctl/colonies/main/antctl.toml`.

## What you get

A few suggestions, in your session. Each says what was seen, what it does, which model does each step and about how much it uses. In one of our runs, over 9 small sessions, it suggested the ready setup `second-opinion`: one model builds, your tests run, and a model of another vendor reviews. That look used about 99,000 tokens.

If you typed `antctl sync` in a plain terminal, `antctl inbox` shows them there, with the command to answer.

Tell your session which ones you want, and what to change first. Only then are they made, in antctl's own folder. Your project and your tools' settings stay as they are.

If the sessions hold nothing that repeats, it says so and suggests no flow. A [ready setup](../setups.md) is then the quicker start.

## Later

`antctl sync` reads only what is new since the last time. Give it a hint to look for one thing:

```sh
antctl sync "how I deploy"
```

After "not now" no session asks again in that folder, and the button at the top goes away. `f` in the UI and `antctl sync` still work.
