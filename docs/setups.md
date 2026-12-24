<!-- Generated from examples/setups/ by scripts/setups-doc.mjs: change those, not this file. -->

# Ready setups

A setup is a ready way to work with antctl: a flow or an agent, with the models it asks for. Each one says when it fits and what it needs. Nothing is active until you pick one, and what it makes is then yours to change.

```sh
antctl setups                # the list
antctl setups show <name>    # what one would make
antctl setups use <name>     # set it up
```

Options of `show` and `use`:

- `--model <slot>=<model>` picks the model for one of its slots.
- `--set <blank>=<text>` answers one of its questions.
- `--name <part>=<name>` gives a part another name.

## nightly-check

Runs your tests on a schedule and writes a short note for the morning.

**Fits:** A project that changes daily, where you want to know each morning what broke.

**Needs:** a project in git.

**Models:**

- reader: a cheap model, reads the result and the day's commits, and writes the note

**Asks:**

- when: When should it start? Five fields: minute, hour, day, month, weekday (default: `0 3 * * *`)
- test: Which command runs this project's tests?

**Use it:** `antctl setups use nightly-check --set test="<text>"`. Then start it:

`antctl flow start nightly-check`

That tries it at once. For the schedule the background helper has to run: antctl daemon --detach.

**A real run used:** one night of a small project: 24k tokens, 20k of them re-read from the cache, in 10 seconds, on claude-code/haiku

More in [the guide](guides/nightly-agent.md).

## parallel-agents

A builder for several small jobs at once, each in its own copy of the project.

**Fits:** Several small jobs that touch different parts of the code.

**Needs:** a project in git.

**Models:**

- builder: a mid model, builds each job

**Use it:** `antctl setups use parallel-agents`. Then start it:

`antctl assign parallel-builder --worktree fresh --task "<job>"`

Once per job. When one is done, look at it with antctl diff \<task> and take it with antctl merge \<task>.

**A real run used:** two small jobs at once: 99k tokens, 84k of them re-read from the cache, in 14 seconds, on claude-code/haiku

More in [the guide](guides/parallel-agents.md).

## plan-build-review

A plan with a second look, your go, then build, test and review.

**Fits:** Bigger changes, where you want to see the plan before anything is built.

**Needs:** models from 2 vendors and a project in git.

**Models:**

- planner: a strong model, plans the change
- checker: a mid model of another vendor than planner, looks at the plan and reviews the work
- builder: a mid model, builds it

**Asks:**

- test: Which command runs this project's tests?

**Use it:** `antctl setups use plan-build-review --set test="<text>"`. Then start it:

`antctl flow start plan-build-review --input "<what to change>"`

**A real run used:** one small function, three times: 65k to 78k tokens, 39k to 54k of them re-read from the cache, in about 50 seconds without the wait for your go, on claude-code/haiku and codex/gpt-6-luna

More in [the guide](flows.md).

## reviewer

A reviewer that finds bugs and says how bad each one is.

**Fits:** You often ask for a review and type the same instructions each time.

**Needs:** one model, nothing else.

**Models:**

- reviewer: a cheap model, reviews what you give it

**Use it:** `antctl setups use reviewer`. Then start it:

`antctl assign reviewer --task "Review <file>." --done-when "Every finding is in the summary, with its file and line and how bad it is."`

**A real run used:** one short file: 20k tokens, 10k of them re-read from the cache, in 12 seconds, on codex/gpt-6-luna

More in [the guide](guides/reusable-agents.md).

## second-opinion

One model writes, your tests run, a model of another vendor reviews, you decide.

**Fits:** Changes where a missed mistake is expensive.

**Needs:** models from 2 vendors and a project in git.

**Models:**

- writer: a mid model, writes the change
- reviewer: a cheap model of another vendor than writer, reviews it

**Asks:**

- test: Which command runs this project's tests?

**Use it:** `antctl setups use second-opinion --set test="<text>"`. Then start it:

`antctl flow start second-opinion --input "<what to change>"`

**A real run used:** one small function: 35k tokens when it passed at once, 111k when the reviewer sent it back twice, on claude-code/haiku and codex/gpt-6-luna

More in [the guide](guides/review-with-another-model.md).

## spare-quota

A cheap worker for jobs that wait until its plan has room.

**Fits:** Small jobs that can wait, so that quota you would not use goes into them.

**Needs:** a project in git.

**Models:**

- worker: a cheap model, does the jobs; it keeps this model and waits until that model's plan has room

**Use it:** `antctl setups use spare-quota`. Then start it:

`antctl later spare-worker --task "<job>"`

It keeps its own model. Without a person, antctl later "\<job>" takes the plan with the most room.

**A real run used:** one small job: 42k tokens, 35k of them re-read from the cache, in 11 seconds, on claude-code/haiku

More in [the guide](guides/spare-quota.md).
