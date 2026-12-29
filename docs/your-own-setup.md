# Your own setup

What you set up in your agent tools works in antctl too. When you say nothing, an agent gets what your own session in that folder gets: the project's setup and your personal one. One thing differs: your own session asks before it starts a project's tool servers for the first time, and a job doesn't, as nobody is there to answer. At the `full` tool level they start with the job, with `"project"` as with `"all"`.

```sh
antctl setup own
```

lists what was found in the folder you are in and in your home folder, for which tool, what an agent here gets and why the rest is left out. It never prints a tool server's settings.

## Saying less

| `own_setup` | What the agent gets |
|---|---|
| `"all"` (the default) | the project's and your personal setup |
| `"project"` | only what the project has set up |
| `"skills"` | only the skills, on every tool |
| `"none"` | nothing: the cheapest, and every run the same |
| names, e.g. `["my-review", "db-server"]` | exactly these skills, subagents, commands, tool servers or plug-ins |

The nearest saying wins:

| For | How |
|---|---|
| a job | `antctl assign … --own-setup skills` |
| a flow's step | `own_setup = "none"`, or `agent(…, { own_setup: 'none' })` in a script |
| a person or process | `antctl person set <name> --own-setup <what>` |
| a project | `antctl project set <name> --own-setup <what>` |
| everything | `own_setup = …` under `[runs]` in `antctl.toml` |

`--own-setup default` on `set` takes a saying out. An agent that gives out work may say `skills` or `none`; anything that adds to what a run gets is yours to say. A flow an agent writes for its job is held to that too: a flow of steps that adds to it doesn't start, and a job of a script goes on with the setting in force and says so. These settings are plain files, though, and so are your saved flows: an agent that can change files can change them there.

## Everything but this

A name with a minus is left out. Alone, it means everything else:

```sh
antctl assign ana --task "tidy the notes" --own-setup -notes-server
antctl project set shop --own-setup all,-release-helper,-hooks
antctl person set ana --own-setup project,-release-helper
```

In a file it is `own_setup = ["-notes-server"]`. Hooks have no names, so `-hooks` leaves all of them out; antctl's own settings for the job stay. A plug-in left out takes its skills with it.

| Left out by a minus | Claude Code | Codex | Antigravity | OpenCode |
|---|---|---|---|---|
| Skills antctl lists (every skill the tool doesn't load itself) | yes | yes | yes | yes |
| Skills the tool loads itself | yes | yes (antctl lists the others instead) | yes | no |
| Subagents, commands | yes | not loaded | not loaded | no |
| Tool servers | yes | yes | yours | no |
| Plug-ins | yes | no | no | no |
| Hooks | yes | yes | no | no |

Where a tool can't leave one out, the job says so before it starts, and the part loads. A skill that came with a plug-in goes with the plug-in: it can't be left out on its own.

A name the job's tool can't use is said before the job starts, and on its page (`antctl task <id>`), which also shows in one line what was loaded.

## Skills work with every tool

![Gemini follows a review skill made for Claude Code: three findings and a "Not yet"](https://antctl.com/assets/skill.png)

A skill is a folder with a `SKILL.md`. antctl finds the project's skills and yours, wherever any of the four tools keeps them (`.claude/skills`, `.agents/skills`, `.opencode/skills` and the matching folders of your home, and the skills of your plug-ins). A tool that opens a skill by itself does so; every other agent gets a list with each skill's name, description and path, and opens one when its job needs it. Skills that your Claude account syncs load in Claude Code only.

## What each tool can take

| | Claude Code | Codex | Antigravity | OpenCode |
|---|---|---|---|---|
| Skills | yes | yes | listed by antctl | yes |
| Subagents | yes | no | no | yes |
| Commands | yes | no | no | yes |
| Tool servers | yes | yes | the project's always; yours unless their settings hold values | yes |
| Hooks | yes | yours that you trusted | the project's own | through plug-ins |
| Plug-ins | yes | yes | their skills | yes |
| Personal instructions | yes | yes | yes | yes |

- **Project setup only** (`"project"`): Claude Code takes all of the project's parts, Codex its tool servers, and OpenCode what its project folders hold. Codex still reads your personal `AGENTS.md`.
- **By name:** Claude Code takes subagents, commands, tool servers and plug-ins by name; Codex and Antigravity tool servers; OpenCode skills only.
- **Below the `full` tool level** (`--tools read`, `edit`, `shell`) your tool servers and hooks are left out, so that nothing of yours widens what the job may do. On Claude Code the project's own settings, subagents and commands stay out too, since a settings file can name programs to start; the project's skills and instruction files still come, and yours stay as they are. A variable the project's settings set, such as a proxy, goes in your own settings then. On OpenCode the job then gets your skills only. Antigravity reads a project's own tool servers and hooks at every level, with any setting.
- **Instruction files** of the project (`AGENTS.md`, `CLAUDE.md`) are loaded once: antctl loads them and tells the tool not to, except OpenCode, which reads `AGENTS.md` itself when it gets the project's setup.

## Online accounts are left out

The accounts connected to your Claude account (mail, calendar, files and the like) and Codex's apps are not part of `all`, since agents don't ask before they use a tool. Name one to give it, or `accounts` for all of them:

```sh
antctl assign ana --task "sum up this week's mail" --own-setup all,Gmail
```

## Nobody is there to answer

A job runs with nobody watching. The job's own rules win over a personal instruction that doesn't fit (such as "ask me before you commit"), and the agent is told so. A tool server that doesn't start is noted in the job's actions and the job goes on; one tool call of a server is cut off after ten minutes on Claude Code; a hook has its tool's own time limit, and every turn has antctl's.

Your hooks run in agents' sessions too. A hook that does something when a session starts, stops or reaches a limit does it for them as well.

## Logins and variables of your tool servers

A tool server works in a job with the login it has in your own session, and a job never asks for one.

- **A server that would open a browser to log in isn't started.** The job goes on without it and says so, before it starts and on its page. Log in once in your own session, and the next job has the server. antctl can tell this for servers that log in through `mcp-remote`: when it finds no saved login, it asks the server's address once, with nothing of yours, whether it needs one. An address with a variable, a password or a query in it is never asked, and that server starts. One that opens a browser in a way of its own still does, and `--own-setup -<name>` leaves it out. OpenCode can't leave a server out.
- **Variables that your own servers' settings name**, such as `${NOTES_TOKEN}`, reach the job with your values. A project's servers and plug-ins don't get theirs, as anybody can write them into a repository: the job and `antctl setup own` name them, and `extra_environment` below passes them on. A variable belongs to the whole job, so one that your own server gets can be read by the project's servers in that job too. The background helper takes them as they were when it started: after a change, run `antctl daemon stop` and `antctl daemon --detach`, which ends running jobs. A login to a model's company, such as `OPENAI_API_KEY`, is not passed on, and a credential kept in antctl still needs a grant.
- **A variable that a server reads without naming it, or that a project's server names,** you add yourself, in `~/.antctl/colonies/main/antctl.toml`:

  ```toml
  [runs]
  extra_environment = ["NOTES_HOME"]
  ```

  Every agent gets it then, in every project.

- **Git** never asks in a job either: it uses the login you saved. When it needs one, the job's git command fails, and you log in once by running `git fetch` yourself.

## What it costs

Every part is read again in every turn. Tokens of a first turn that only answers "ok", measured on one computer with a handful of skills, subagents, plug-ins and tool servers:

| `own_setup` | Claude Code | Codex |
|---|---|---|
| `none` | 31,975 | 14,672 |
| `skills` | 32,323 | 14,910 |
| `project` | 32,287 | 14,227 |
| `all` | 39,013 | 16,849 |

Yours will differ. Each job also starts its own tool servers, which takes memory when several jobs run at once.
