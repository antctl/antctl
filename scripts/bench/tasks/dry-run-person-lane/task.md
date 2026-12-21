# Task: the flow dry run prices a person's step on that person's lane

In this repository (the antctl CLI), `antctl flow start <flow> --dry-run` shows a cost range per step, read by
`costReader` in `src/flows/costs.ts`. A step's lane is found only from its `lane` key or a `who` that names a lane
(`claude-code/haiku`). A step whose `who` is a person (or a process) gets no lane, so its cost always says "no history",
even when that person's lane has runs.

Change it so that:

- A step whose `who` names a person or a process is priced on that agent's own lane (`lane` in its `person.toml` or
  `process.toml`), unless the step has its own `lane` key, which still wins.
- When the step's lane is known but has no runs to price it on, its cost still names the lane: in
  `flow start <flow> --dry-run --json`, the step's `cost` is `{ "basis": "none", "lane": "<lane>", ... }`, and the text
  output says which lane has no history.
- A step whose lane can't be found keeps today's "no history" with no lane.

Keep the change small and in the style of the surrounding code. You may add or update tests. Don't run the whole
test suite (it takes over ten minutes); run only the tests you touch.
