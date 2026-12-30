# Use cheap models and the AI quota you don't use up

You pay for one or more AI plans by the month. Some weeks the quota runs out on small jobs, other weeks part of it expires unused. antctl helps with both: small work goes to small models, and jobs that can wait run when a plan has quota to spare.

## Send simple work to a cheap model

Name the model in the job:

```sh
antctl assign --bare --lane claude-code/haiku --tools read --task "List the TODOs in this project."
```

Or name none. `antctl assign "list the TODOs in this project"` takes the cheapest model that is ready: one with the tier `cheap`, else `mid`. It never takes a `strong` one by itself: name that with `--lane`. `antctl status --lanes` shows each model's tier, and `antctl lane tier <model> cheap` changes it.

To use only cheap models until you say otherwise, for example near the end of the week:

```sh
antctl lane cap all cheap
antctl lane cap all all     # every model again
```

A job whose own model is above the cap goes to an equal model that isn't. When there is none, it [waits until you lift the cap](../commands.md#when-a-plan-is-used-up).

In a [flow](../flows.md), give each step the model it needs: a strong one to plan, a cheap one to read a log, and none at all to run the tests.

### What it was worth on three small jobs

The same three jobs, once each on Claude Haiku and on Claude Opus, in a sample project of four files. All six results were right.

| Job | Haiku | Opus |
| --- | --- | --- |
| List the TODOs | $0.003, 13 s | $0.078, 15 s |
| Fix the bug a failing test shows | $0.004, 60 s | $0.110, 67 s |
| Sum the project up in 10 lines | $0.004, 39 s | $0.118, 44 s |

The prices are what Claude Code itself gives for each run, at the prices of the API. On a plan you don't pay them, but they show how much more a strong model weighs. Both used about the same number of tokens. It is one small sample on one computer: on harder work a cheap model can fail and cost a second try.

## Leave jobs for quota you have to spare

```sh
antctl later "List the functions in price.js that no test covers."
```

The job starts when a plan has room, on a cheap or mid model of the plan with the most of it, the one that expires soonest first. A plan counts as spare while less than 70% of it is used; in the last day of a weekly or monthly limit, that is 90%. So what you need yourself stays free.

It works in a copy of your folder, on a branch, so nothing changes under your hands. In a folder without git, add `--tools read` or `--in-place`. `antctl later` lists what is left and why each job waits:

```
backlog, last 24 hours: 1 done; used 12k tokens on antigravity
nothing is left for later; `antctl later "<job>"` adds a job
```

In that run there was room, so the job started at once.

## See where the tokens go

```sh
antctl status              # how much of each plan is used, and when it starts anew
antctl stats --tokens      # tokens per model
```

## What to expect

- **It isn't always cheaper.** Several agents on one request use more tokens than one prompt. You save when a cheap model does work a strong one did before, or when quota would have expired.
- **A cheap model needs a clear job.** Name the files and say what done means (`--done-when`). For work that needs judgement, name a strong model.
- **The computer has to be awake** for jobs that wait. `keep_awake = true` under `[later]` in `~/.antctl/colonies/main/antctl.toml` keeps it awake while such a job can run, on mains power.
- antctl uses each tool with your own login, within that plan's limits. It doesn't raise them, and doesn't go on for money once a plan is used up unless you [allow it](../commands.md#a-plan-that-is-used-up-and-paid-use).
