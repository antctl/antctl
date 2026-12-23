# Flows

A flow is a set of steps. Each step says who does it. A flow can ask you for a decision along the way. antctl runs it in the background and records each step.

A flow starts when you or an agent starts it, or by itself on a schedule in its file:

```toml
when = { schedule = "0 7 * * 1-5", project = "shop" }   # Monday to Friday at 07:00, in the project shop
```

The schedule has five fields: minute, hour, day of the month, month and day of the week, in your local time. The background helper starts the flow, so it has to run (`antctl daemon --detach`). A time missed while it was off starts the flow once. A new run waits until the one before has ended. To stop it, remove the line.

Flows are files. antctl comes with examples (for instance `summary`, `nightly-check` and `plan-build-review`).

```sh
antctl flow list                  # your flows, then the examples and how to copy each
antctl flow explain <name>        # the flow in words: who does what, in which order
antctl flow check <name>          # errors and warnings, with the line and how to fix it
antctl flow start <name>          # start a run (--dry-run shows what a start would do)
antctl flow runs                  # your flow runs, newest first
antctl flow show <run>            # each step's state, answer, cost and outputs
antctl flow wait <run>            # wait until the run is done or needs a decision
antctl flow answer <run> <text>   # answer a step that is for you; --note "<text>" tells the next step more
antctl flow output <run> [name]   # a run's latest output of that name
antctl flow stop <run>            # stop a run
antctl flow schema                # a flow file's keys and what they mean
```

Files a run leaves behind (long outputs and what its commands printed) are deleted 30 days after it ended. `flow_files_days` under `[disk]` in `antctl.toml` changes that.

A flow run shows in the UI under the session that started it, with one row per step. A step that waits for you shows as `waits for you`.

Your agent session can also write a flow for you from a plain request. `antctl guide` gives agents the commands and examples for that.
