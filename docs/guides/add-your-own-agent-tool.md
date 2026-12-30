# Add your own agent tool to antctl

Claude Code, Codex, Antigravity CLI and OpenCode are ready to use. Any other agent tool that has a command line and takes a prompt can be added: you write a small adapter, two files in your own antctl folder. The easy way is to tell the agent session you already work in: "add `<tool>` to antctl, following https://antctl.com/docs/guides/add-your-own-agent-tool.md".

**Look in the list first.** For a known tool there may be a ready adapter:

```sh
antctl create tool --list
```

It shows the known tools, with the version whose docs were read and the date (`--json` works too). A ready adapter is already filled in: program, models, "don't ask" flags, session, output and login. It comes from the tool's own docs and wasn't tried by us. The check is what tells whether it works on your computer:

```sh
antctl create tool copilot
antctl check --tool copilot
```

The check runs a small job on the tool. `--model`, `--program`, `--label`, `--company` and `--dont-ask` replace only what they name. The adapter is then your own file to change; antctl doesn't update it later.

If a step fails, fix `index.js`: look up the message under "When the check says ..." below, then look at the constants at the top (`PROGRAM`, `VERSION_ARGS`, `MODELS`, `DONT_ASK`, `LOGIN_ARGS`, `LOGGED_OUT`, `SESSION`) and at `turnArgs` and `answerIn`. Then please [send us the fix](https://github.com/antctl/antctl/issues/new?template=adapter.yml).

For a few known tools the docs leave out something antctl needs. The list names them, and `create tool` writes the adapter to fill in and says what is missing.

The rest of this page is for a tool that isn't in the list, or for fixing an adapter.

If you are that agent: look in the list first. When there is no ready adapter, do what the sections below say, in order, and run `<tool> --help` first.

## Before you start

The tool has to:

- start from a command, with a prompt, print an answer and end by itself;
- go on in an earlier conversation, when you give it that conversation's id;
- run commands without asking you, or never ask at all.

A tool that can't go on in an earlier conversation gives only one turn per run, and `check --tool` doesn't pass for it.

Find these in the tool's `--help`:

- How do you pass a prompt: on its input (stdin), or as an argument?
- Which flag picks the model? Which model names does it take? Is there a command that lists them?
- Which flag lets it work without asking? Look for words like "yolo", "auto-approve" or "skip permissions".
- How does it name a conversation: can you give it an id of your own (`SESSION = 'chosen'` below), or does it make and print one (`'printed'`)? How do you go on in one?
- How do you print the version? How do you log in, and what does it print when you are logged out? Is there a command that says whether you are logged in?
- Does it print plain text or JSON? Does it print as it works, or only when it is done?

**Where antctl finds the program.** antctl starts it without a shell. On Windows it finds an `.exe`, or a command that npm installed (a `.cmd` file of npm's form). A `.cmd` or `.ps1` file you wrote by hand is not found. The background helper must see the program too: it has to be on your normal `PATH`, not only on one you set in a single terminal. The helper may run already: after you install the tool, stop it with `antctl daemon stop`. The next job starts it again. This stops the agents that are running.

## An example, from nothing to a flow

The tool here is made up. It is called Quill, its command is `quill`, and it takes these flags: `--version`, `--model <name>`, `--session-id <id>` for a new conversation, `--resume <id>` to go on in one, and `--auto` to work without asking. It reads the prompt from its input.

### 1. Make the adapter

```sh
antctl create tool quill --model quill-mini --model quill-large --dont-ask "--auto" --company acme
```

```
created the adapter of Quill:
  wrote ~/.antctl/colonies/main/adapters/quill/adapter.toml
  wrote ~/.antctl/colonies/main/adapters/quill/index.js
next:
  1. run `quill --help`, then fill in the top of ~/.antctl/colonies/main/adapters/quill/index.js
  2. antctl check --tool quill     goes through it step by step and says what to fix
  3. antctl assign --bare --lane quill/quill-mini --task "..."
```

The first model is the cheap one, and the one the check uses. Options: `--program` when the command isn't the name, `--label` for the name people see, `--company` for who runs the models (it decides which projects may use them).

### 2. Fill in the top of index.js

The file holds the functions antctl calls, and above them the constants you fill in. `create tool` has written most of them from your options:

```js
const PROGRAM = "quill";
const VERSION_ARGS = ['--version'];
const MODELS = [
  { id: "quill-mini", tier: "cheap" },
  { id: "quill-large", tier: "mid" },
];
const LIST_MODELS_ARGS = null;
const VENDOR = "acme";
const DONT_ASK = ["--auto"];
```

Look at each, and at the ones further down. `LOGIN_ARGS` is a free command that tells whether the tool is logged in, such as `['auth', 'status']`; with `null` nobody looks, and only the first turn shows it. Put the tool's own words for logged out in `LOGGED_OUT`, and what to do then in `LOGIN`. `INSTALL` is said when the program isn't found. Then change three things: how one turn starts (`turnArgs`), how to read the answer (`answerIn`) and how a conversation goes on (`SESSION`). The file says this:

```js
function turnArgs({ model, prompt, session, resume, dontAsk }) {
  const args = [...dontAsk];
  if (model !== 'default') args.push('--model', model);
  // e.g. if (session) args.push(resume ? '--resume' : '--session-id', session);
  return { args, stdin: prompt };
}
...
const SESSION = null;
```

Quill takes an id that we make up, so `SESSION` becomes `'chosen'` and the comment comes off the session line:

```js
  if (session) args.push(resume ? '--resume' : '--session-id', session);
...
const SESSION = 'chosen';
```

Keep the "don't ask" flags in `turnArgs`: they come in as `dontAsk`.

Then look at `adapter.toml`. `create tool` wrote `prints_at_end = true` there, which is right for a tool that prints nothing until it is done. If yours prints as it works, remove the line (see "When it prints" below).

### 3. Check it

```sh
antctl check --tool quill
```

The check uses two short turns of the tool's cheapest model. In the first it says a word to remember. In the second it asks the agent to hand in a report with that word. This is what it printed:

```
ok         adapter       quill, from your colony (~/.antctl/colonies/main/adapters/quill)
ok         functions     all 6 required
note       functions     without interactiveCommand: its terminal can't be taken over
note       functions     without supports: it gets no agent whose abilities need a program, a tool server, a browser, a credential or the web
note       functions     without trim: it keeps its own base prompt and all of its tools
note       functions     without parseUsage: its use is counted as runs
note       functions     without isLimitError: a used-up quota isn't told apart from other failures
note       functions     without historySource: it has no history of past sessions to read
ok         found         .../quill-bin/quill.mjs, version 0.4.2
note       logged in     its adapter doesn't look (LOGIN_ARGS): the first turn shows it
ok         models        2: quill/quill-mini, quill/quill-large
ok         don't ask     --auto (its adapter's own)
ok         first turn    quill/quill-mini answered in 2 s
ok         second turn   the same session went on
ok         report        handed in with `antctl report`
quill works: every step passed
```

A `note` is not a failure: it says what the tool can't do yet. The first time, the `models` line also says which lanes it added to `lanes.toml`. A lane is one model on one tool, for example `quill/quill-mini`.

### 4. Give it a job

In your project's folder:

```sh
antctl assign --bare --lane quill/quill-mini --task "Say what this folder holds."
antctl wait <task>
antctl task <task>
```

```
done by quill/quill-mini
changed   nothing
checked   nothing was checked
  ...
  report (run ...):
    STATUS: done
    SUMMARY: The folder holds one flow file, quill-flow.toml. Nothing was changed.
    OUTPUTS: none
    UNSURE: none
    NEXT: none
  tokens: 1 run, no count
```

### 5. Use it in a flow

Save this as `quill-flow.toml`. Quill plans, a command checks, and you say yes or no:

```toml
name = "quill-flow"

[[step]]
id = "plan"
who = "quill/quill-mini"
does = "Plan the change in at most five short lines. Change nothing."
gets = ["input"]
gives = ["plan"]

[[step]]
id = "test"
cmd = "node --version"

[[step]]
id = "ship"
who = "you"
does = "The plan is made and the check passed. Keep it?"
answers = ["yes", "no"]
```

Put your project's test command in the place of `node --version`.

```sh
cat quill-flow.toml | antctl create flow quill-flow -f -
antctl flow start quill-flow --input "Add a FRIEND5 code that takes 5% off"
antctl wait <run>
antctl answer <run> yes
antctl flow show <run>
```

```
flow run ...: quill-flow (version ...), ended (done)
  input: Add a FRIEND5 code that takes 5% off
  plan pass 1: answered done (implied); 1 turn, 599ms; gave plan (text, 148 B)
  test pass 1: answered pass (exit); 262ms
  ship pass 1: answered yes; 13s
```

See [Flows](../flows.md). The `cat` line works in PowerShell too; antctl reads a flow file from its input, not from a project's folder. Windows PowerShell 5 garbles letters such as é on the way; there, use `cmd /c "antctl create flow quill-flow -f - < quill-flow.toml"`. If the start says that no background helper is running, start it with `antctl daemon --detach`. If a model can't be used, a step goes on with a model of another tool, so a finished flow doesn't prove that yours ran: `antctl flow explain quill-flow` shows which may take over, and `fallback = "none"` in the step stops that.

## When the check says ...

Run `antctl check --tool <name>` again after each fix. Steps after a failed one say `not tried`. A model whose check turn failed because of the adapter is paused until a check of the tool passes.

| Step and message                                           | What to do                                                                                                             |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `adapter`: there's no adapter named ...                    | Make it with `antctl create tool <name>`. The message lists the ones there are.                                        |
| `functions`: missing: ...                                  | Export those functions from `index.js`.                                                                                |
| `functions`: an error from the code                        | Fix `index.js`: it has to load as a JavaScript module.                                                                 |
| `found`: `<command>` wasn't found                          | Install the tool, or fix `PROGRAM`. On Windows see "Where antctl finds the program" above.                             |
| `found`: not installed (...)                               | The version command failed. Run it yourself and fix `VERSION_ARGS`.                                                    |
| `found` or `logged in`: an error from the adapter          | Fix `detect` or `parseDetect`.                                                                                         |
| `logged in`: not logged in                                 | Log in to the tool with its own command.                                                                               |
| `logged in`: a note that its adapter doesn't look          | Fine when the tool has no command for it. Else put that command in `LOGIN_ARGS`.                                       |
| `first turn`: failed, the tool printed nothing              | Run it by hand. Some tools say nothing in plain text when they are logged out, and give the reason with JSON output.   |
| `first turn`: not logged in                                | Log in to the tool. If you are logged in, `LOGGED_OUT` matches too much.                                               |
| `models`: parseDetect returned no model                    | Put at least one model in `MODELS`.                                                                                    |
| `models`: couldn't be added to lanes.toml                  | Check again in a moment.                                                                                               |
| `don't ask`: the turn's arguments lack the "don't ask" flags | Put `dontAsk` in the arguments of every turn, also of a resumed one.                                                 |
| `don't ask`: still passes its own flags                    | The owner set other flags. Use `run.dontAskFlags` when it is there, not your constant.                                 |
| `first turn`: failed                                       | The lines below it show what the tool printed last. Try the same command yourself. `antctl watch <task> --full --last 50` shows more. |
| `first turn`: the tool printed nothing within 60 s | It prints only when it is done: set `prints_at_end = true` under `[adapter]` in `adapter.toml`. If it should print as it works, it hangs: run it by hand. |
| `don't ask`: a note that your flags aren't passed at some tool levels | Fine when the adapter keeps the tool from asking there in another way, such as a sandbox. Else use `run.dontAskFlags` there too. |
| `second turn`: the tool gave no session id                 | Set `SESSION` to `'chosen'` or `'printed'`, and pass the session on in `turnArgs`.                                     |
| `second turn`: it didn't know the word                     | `resumeCommand` started a new conversation. Pass the tool's resume flag with the id.                                   |
| `second turn`: the report came in the first turn           | Run the check again: the first turn asks for no report.                                                                |
| `report`: it reported blocked or failed                    | Read its summary. Often the tool couldn't run the command: give it the "don't ask" flag.                               |
| `report`: warning, printed, not handed in                  | Runs work. But if the tool's shell can't run `antctl`, its agents can't ask or give work. Fix that in the tool.        |
| `first turn`: not tried                                    | The line says why: the model is paused or capped, or its plan is out. Lift it, or wait.                                |

For example, with `SESSION = null`:

```
ok         first turn    quill/quill-mini answered in 1 s
failed     second turn   the tool gave no session id, so there is no second turn: its adapter must return `session` from startCommand, or read it in parseTurn
```

## Going further

Each of these is one more exported function in `index.js`. The reference below has what each takes and returns.

**The session.** With `SESSION = 'chosen'`, `startCommand` returns `session`, an id antctl made. With `'printed'`, `parseTurn` reads it from the output; the file's `sessionIn` finds "session id: ..." and you change it to fit. If the tool makes a new conversation without saying so when the old one is gone, add `sessionCheck`: it gives a command to run and the text it prints then. Add `cleanup` to remove a finished job's conversations from the tool.

**Plain text and JSON answers.** For plain text, `answerIn` returns what was printed. For JSON, parse it and return the answer's text; some tools print one object, others a list of events with the answer in one of them. Run the tool once by hand to see. `parseTurn` can also list the tool's actions and refused actions, so you see them in `watch`. Without them you see only whether a turn failed. For an action that ran a shell command, give the whole command as `command`: antctl reads from it which files it writes (bash and PowerShell). Give `writes` for the files an edit tool wrote.

**When it prints.** A turn that has printed nothing on its output 60 seconds after its start is stopped as hanging, its models are paused and the job goes to another model. `prints_at_end = true` under `[adapter]` in `adapter.toml` turns that off, for a tool that prints only when it is done. Its turns still have their time limit, and a run with no sign of work for long is still reported and in the end stopped. Remove the line for a tool that prints as it works, so that a hanging turn ends early.

**A tool that never asks.** Set `DONT_ASK = []`. The check then says "none in its adapter: fine for a tool that never asks; any other may ask", since it can't tell which yours is. (When you emptied the flags yourself with `lane flags --none`, it says so instead.) `permissionFlags` returns the empty list.

**Changing the "don't ask" flags.** You can set other flags than the adapter's own with `antctl lane flags <tool> '--' <flags>`, and go back with `--reset`. Only you can change them, typing a code in your own terminal; an agent can't. They reach the adapter as `run.dontAskFlags`, so pass those on.

**Usage and limits.** Without them antctl counts each turn as one run. Add `parseUsage` to read tokens from the output, or from files that `afterTurn` names. Add `isLimitError` so a used-up quota is told apart from other failures, with the time it comes back. `quotaCheck` and `parseQuota` read how much of the plan is used with no model call.

**Taking over its terminal.** `interactiveCommand` gives the command that opens the tool's own interactive mode on a conversation. Without it you can't take over its terminal. Add `askFlags` when the tool has a mode that asks first.

**More.** `supports` names the kinds of abilities it can take, such as a browser or a tool server; `startCommand` and `resumeCommand` must then turn `run.needs` into the tool's own arguments or config files. `trim` keeps a job to fewer tools: without it `--tools read` doesn't hold this tool back. `ownSetup` says where the tool keeps your skills and servers. `historySource` and `parseSession` let `antctl sync` read its past sessions.

## Reference

The adapter is a folder in `~/.antctl/colonies/main/adapters/<name>/` with `adapter.toml` and the code that `entry` names. The top of `adapter.toml`, as `create tool` writes it: `schema`, `name`, `kind = "adapter"`, `version`, `description`, `antctl` (the antctl versions it works with) and `entry`.

<!-- tables: made by scripts/adapter-doc.mjs, do not change by hand -->

### The functions

| Function | Needed | Takes | Returns | Without it |
| --- | --- | --- | --- | --- |
| `detect` | yes | nothing | the commands that tell installed, logged in and models |  |
| `parseDetect` | yes | whether the program was found, its path and what the commands printed | the tool's state, version, models and pools |  |
| `supports` | no | nothing | the kinds of ability need it can turn on | it gets no agent whose abilities need a program, a tool server, a browser, a credential or the web |
| `testModel` | no | the model names, the cheapest tier first | the model a test task uses: the cheapest | a test task uses the first model of its cheapest tier |
| `startCommand` | yes | the run | argv with the model and effort, stdin, setting variables, config files, the session id |  |
| `resumeCommand` | yes | the run, the session id and the new message | the same for the next turn of the same session |  |
| `sessionCheck` | no | the run and the session id | how to tell that a session to go on in is gone, when the tool makes a new one silently | a tool that silently replaces a lost session isn't noticed |
| `interactiveCommand` | no | the run, and the session to open, the context file and whether not to ask | argv, variables and files for the tool's interactive mode on a session, or a first turn first | its terminal can't be taken over |
| `ownSetup` | no | nothing | where the tool keeps the skills, subagents, commands, tool servers, hooks and plug-ins you set up, and which a run can get | its runs get only your skills, listed by antctl |
| `reviewer` | no | nothing | the tool's own reviewer, or null | a built-in review uses antctl's review text |
| `reviewResult` | no | the review turn's output and what afterTurn's steps read | what the tool's own reviewer found | findings its own reviewer keeps outside its answer can't be read |
| `permissionFlags` | yes | nothing | the tool's "don't ask" flags |  |
| `askFlags` | no | nothing | the tool's "ask first" flags for its interactive mode, or null | it counts as a tool that can't ask first |
| `trim` | no | the platform | whether the tool can take antctl's short base prompt, and how closely it keeps a tool level | it keeps its own base prompt and all of its tools |
| `parseTurn` | no | the turn's output | session id, actions, refusals, and what a failure points at | its session id, actions and refusals aren't read, only whether a turn failed |
| `parseReport` | yes | the turn's output | the run's last output, where a report may be |  |
| `afterTurn` | no | the run | commands and session files to read for usage | nothing more is read after a turn to count its use |
| `parseUsage` | no | the turn's output, what afterTurn's steps read and the session's earlier totals | tokens or runs, reported or estimated, and window shares | its use is counted as runs |
| `isLimitError` | no | the turn's output | whether the tool hit its quota, and the reset time | a used-up quota isn't told apart from other failures |
| `quotaCheck` | no | nothing | commands that tell the pool's window shares with no model call | its limits can't be checked without a run |
| `parseQuota` | no | what quotaCheck's steps read | the window shares in quotaCheck's outputs | what its quota check reads isn't understood |
| `cleanup` | no | the run | how to remove a final task's sessions from the tool | its sessions stay in the tool |
| `userFiles` | no | nothing | your user-level files of the tool | changes to your own files of the tool aren't noted |
| `historySource` | no | the folder | where the tool keeps a folder's sessions, how one is matched, and its own instruction and memory files | it has no history of past sessions to read |
| `parseSession` | no | a session's text | one session: id, folder, start and end, model and vendor, the messages in order | its past sessions can't be read |

`antctl check --tool` and `antctl doctor` name these when they are missing: `interactiveCommand`, `supports`, `trim`, `parseUsage`, `isLimitError`, `historySource`.

### The `[adapter]` keys of `adapter.toml`

A key that starts with `session.` goes in the `[adapter.session]` table.

| Key | Needed | What it means |
| --- | --- | --- |
| `tool` | yes | The agent tool's name |
| `short` | no | The tool's name in a few letters, for lists and sentences; `tool` without it |
| `instruction_files` | no | The instruction files the tool reads from a repo, e.g. AGENTS.md |
| `skips_instruction_files` | no | False when the tool's own loading of those files can't be turned off |
| `skips_web_tools` | no | False when the tool's own web tools can't be turned off |
| `runs_models` | no | The company that runs its models, or "{provider}" for the model id's part before "/" |
| `providers` | no | Providers that go by another company's name, as provider = company |
| `login` | no | How to log the tool in, in words |
| `paid_marker` | no | A regular expression an output line matches when a run is on paid use |
| `prints_at_end` | no | True when the tool prints nothing until it is done; without it, a turn that has printed nothing 60 s after its start is stopped |
| `session` | no | A table saying how a shell inside the tool is told apart |
| `session.name` | yes, in its table | What a session in the tool is called: lowercase letters, digits and dashes |
| `session.env` | yes, in its table | Variables of which any one set means the shell runs inside the tool |
| `session.id` | no | The variable with the session's id |
| `session.pid` | no | The variable with the tool's process id |
| `session.program` | no | The program names the tool runs as, a list |

### What each function returns

The result is checked against this shape before it is used. `?` marks a field you may leave out.

```text
detect: {
  program: {
    command: string
    native?: string[]
    paths?: string[]
  }
  env?: { [name]: string }
  commands: {
    id: string
    args: string[]
    stdin?: string
    env?: { [name]: string }
    timeoutSeconds?: number
  }[]
}

parseDetect: {
  status: "not-installed" | "not-logged-in" | "ready"
  version?: string
  models: {
    model: string
    name?: string
    vendor: string
    tier: "strong" | "mid" | "cheap" | "unconfirmed"
    efforts?: ("low" | "medium" | "high" | "xhigh" | "max")[]
    strengths: string[]
    pool: string
  }[]
  pools: {
    name: string
    windows: {
      name?: string
      period?: "5h" | "daily" | "weekly" | "monthly"
      source: "reported" | "default"
      quota_estimate?: number
    }[]
  }[]
  loginUnchecked?: boolean
  fix?: string
  skipped?: {
    count: number
    note: string
  }
  partial?: string
}

supports: ("program" | "tool-server" | "browser" | "credential" | "web")[]

testModel: string | null

startCommand: {
  args: string[]
  stdin: string
  env?: { [name]: string }
  notFromStore?: string[]
  files?: {
    path: string
    content: string
  }[]
  session?: string
}

resumeCommand: {
  args: string[]
  stdin: string
  env?: { [name]: string }
  notFromStore?: string[]
  files?: {
    path: string
    content: string
  }[]
  session?: string
}

sessionCheck: {
  command: {
    id: string
    args: string[]
    stdin?: string
    env?: { [name]: string }
    timeoutSeconds?: number
  }
  gone: string
}

interactiveCommand: {
  firstTurn: true
} | {
  args: string[]
  env?: { [name]: string }
  files?: {
    path: string
    content: string
  }[]
  session?: string
} | null

ownSetup: {
  project?: {
    skills?: string[]
    subagents?: string[]
    commands?: string[]
    plugins?: string[]
    instructions?: string[]
    tables?: {
      kind: "server" | "hook" | "plugin" | "accounts"
      file: string
      format: "json" | "toml"
      key: string
      byFolder?: string
      installed?: string
    }[]
  }
  personal?: {
    skills?: string[]
    subagents?: string[]
    commands?: string[]
    plugins?: string[]
    instructions?: string[]
    tables?: {
      kind: "server" | "hook" | "plugin" | "accounts"
      file: string
      format: "json" | "toml"
      key: string
      byFolder?: string
      installed?: string
    }[]
  }
  loads: {
    project: ("skill" | "subagent" | "command" | "server" | "hook" | "plugin" | "instructions")[]
    all: ("skill" | "subagent" | "command" | "server" | "hook" | "plugin" | "instructions")[]
  }
  named: ("skill" | "subagent" | "command" | "server" | "hook" | "plugin" | "instructions")[]
  leaves?: ("skill" | "subagent" | "command" | "server" | "hook" | "plugin" | "instructions")[]
  leavesByListing?: boolean
  belowFull: ("skill" | "subagent" | "command" | "server" | "hook" | "plugin" | "instructions")[]
  projectSkills?: string[]
  skillsNeedFull?: boolean
  projectNeedsFull?: boolean
  instructionFiles?: string[]
  moved?: boolean
  accounts?: boolean
}

reviewer: {
  name: string
  skill?: string
  ask?: string
  reads?: boolean
} | null

reviewResult: {
  findings: {
    file: string
    line?: number
    what: string
  }[]
} | null

permissionFlags: string[]

askFlags: string[] | null

trim: {
  base: boolean
  tools: "exact" | "coarse" | "none"
  baseAtFull?: boolean
  allTools?: ("none" | "read" | "edit" | "shell" | "full")[]
  lists?: boolean
}

parseTurn: {
  session?: string
  actions: {
    kind: "command" | "tool" | "message" | "other"
    text: string
    ok?: boolean
    command?: string
    writes?: string[]
  }[]
  refusals: string[]
  sessionGone?: boolean
  failure?: {
    kind: "adapter" | "login" | "other"
    message: string
  }
}

parseReport: {
  text: string | null
}

afterTurn: {
  commands?: {
    id: string
    args: string[]
    stdin?: string
    env?: { [name]: string }
    timeoutSeconds?: number
  }[]
  files?: {
    dir: string
    depth?: number
    removeEmpty?: boolean
    newest?: number
  }[]
}

parseUsage: {
  unit: "tokens" | "runs"
  source: "reported" | "estimated"
  amounts: { [name]: number }
  totals?: { [name]: number }
  context?: number
  windows?: {
    name: string
    period?: "5h" | "daily" | "weekly" | "monthly"
    minutes?: number
    used: number
    resetsAt?: string
    pool?: string
  }[]
} | null

isLimitError: {
  limited: boolean
  resetAt?: string
  paid?: boolean
  message?: string
}

quotaCheck: {
  commands?: {
    id: string
    args: string[]
    stdin?: string
    env?: { [name]: string }
    timeoutSeconds?: number
  }[]
  files?: {
    dir: string
    depth?: number
    removeEmpty?: boolean
    newest?: number
  }[]
}

parseQuota: {
  name: string
  period?: "5h" | "daily" | "weekly" | "monthly"
  minutes?: number
  used: number
  resetsAt?: string
  pool?: string
}[]

cleanup: {
  commands?: {
    id: string
    args: string[]
    stdin?: string
    env?: { [name]: string }
    timeoutSeconds?: number
  }[]
  files?: {
    dir: string
    depth?: number
    removeEmpty?: boolean
    newest?: number
  }[]
}

userFiles: string[]

historySource: {
  none: string
} | {
  roots: string[]
  sessions: ({
    kind: "files"
    dirs: string[]
    depth?: number
    name: string
    match: "place" | "field"
  } | {
    kind: "sqlite"
    files: string[]
    sessions: string
    read: {
      name: string
      sql: string
    }[]
  })[]
  files: {
    kind: "instructions" | "memory"
    dirs: string[]
    depth?: number
    name: string
  }[]
}

parseSession: {
  id?: string
  folder?: string
  start?: string
  end?: string
  model?: string
  vendor?: string
  messages: {
    role: "user" | "agent" | "tool"
    text: string
    at?: string
  }[]
}
```

<!-- end of the tables -->

### The run a function gets

`startCommand`, `resumeCommand`, `interactiveCommand`, `afterTurn` and `cleanup` get the run. These are the fields an adapter needs:

| Field             | What it is                                                                             |
| ----------------- | -------------------------------------------------------------------------------------- |
| `model`           | The model's id, as in your list.                                                       |
| `effort`          | `low`, `medium`, `high`, `xhigh` or `max`; absent when the model has none.             |
| `prompt`          | The job. It is the first turn's message; a later one comes to `resumeCommand`.         |
| `contextText`     | Who the agent is and its rules. `context` is a file with the same text.                |
| `uuid`            | A new id, for a tool whose conversation id you choose.                                 |
| `session`         | The conversation's id, once known.                                                     |
| `turn`            | 1 for the first turn.                                                                  |
| `dir`, `cwd`      | The job's own folder (config files go there) and the folder the tool starts in.        |
| `platform`        | The system, as Node names it, for example `win32`.                                     |
| `dontAskFlags`    | The owner's own flags; only there when they were set. Use them in place of yours.      |
| `tools`           | The job's tool level: `none`, `read`, `edit`, `shell` or `full`; needs `trim`.         |
| `base`            | `slim`: use `baseText` in place of the tool's own base prompt; `full`: keep it. Needs `trim`. |
| `baseText`        | With `slim`: antctl's short base prompt, then the text of `contextText`.               |
| `needs`           | What the agent's abilities need; its shape is below.                                   |
| `own`             | What of your own setup the job gets; only there when `ownSetup` says it can.            |
| `review`          | True for a review by the tool's own reviewer, which changes no file.                   |

What `startCommand` returns is under "What each function returns": `args`, `stdin`, `env`, `files` and `session`.

`needs` is `{ servers: { name, command, args, env }[], web: boolean, browser: boolean, adapters }`. `servers` are tool servers to give the tool, `web` says whether its own web tools may be on, and `adapters` holds each ability's data for your adapter, by ability.

The other input: `parseDetect` gets `{ found: false }`, or `{ found: true, program, outputs }` with each command's `code`, `stdout`, `stderr` and `timedOut`, by its id. The output readers get a turn's `stdout`, `stderr`, `code`, `signal`, `timedOut` and `error`. `parseUsage` gets that output, then `{ outputs, files }` with what `afterTurn` asked for, then the conversation's earlier `totals`. `interactiveCommand` gets the run, then `{ session, contextFile, dontAsk }`: no `session` means a new one, and `dontAsk: false` means the tool must ask first.

## Limits

- A tool with no command line can't be added.
- "Doing now" in the UI, and the warnings about odd behaviour, stay empty for a tool you add.
- An adapter is code that antctl runs. Read one that you got from someone else before you use it.
