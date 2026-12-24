# Use cheap models and the AI quota you don't use up

You pay for one or more AI plans by the month. Some weeks the quota runs out on small jobs, other weeks part of it expires unused. antctl helps with both: small work goes to small models, and jobs that can wait run when a plan has quota to spare.

## The quick way

Start with `antctl later "<job>"`. It leaves the job for when a plan has room, and takes the plan with the most room by itself, so you name no model.

To keep a cheap model of your own for small jobs, use the ready setup `spare-quota`. It asks nothing and makes one person, `spare-worker`, for your project: it keeps its cheap model and waits until that model's plan has room. It needs a project in git.

```sh
antctl setups show spare-quota
antctl setups use spare-quota
antctl later spare-worker --task "<job>"
```

antctl picks models you have. `--model <slot>=<model>` names another one; the slots of each setup are in [Ready setups](../setups.md).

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

In a [flow](../flows.md), give each step the model it needs: a strong one to plan, a cheap one to read a log, and none at all to run the tests.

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
- antctl uses each tool with your own login, within that plan's limits. It doesn't raise them.
