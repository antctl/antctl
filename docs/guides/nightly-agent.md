# Run a coding agent every night

A flow with a schedule starts by itself. This one runs your tests at night and lets a small model write a note for the morning: what changed, what broke, what to look at first.

## The flow

Save this as `nightly-check.toml`. `project` is the name antctl has for your project: `antctl project list` shows it, and `antctl project add shop` in the project's folder adds it.

```toml
name = "nightly-check"
when = { schedule = "0 3 * * *", project = "shop" }   # every night at 03:00

[[step]]
id = "test"
cmd = "npm test"
gives = ["test"]
next = { pass = "read", fail = "read" }

[[step]]
id = "read"
who = "claude-code/haiku"
does = "Read the last day's commits and the test result. Write at most five lines: what changed, what broke, what to look at first."
gets = ["test"]
gives = ["morning"]
tools = "shell"
```

The test step hands what it printed to the next one (`gives` and `gets`), and both answers lead there, so you get a note after a failure too.

## Turn it on

```sh
antctl create flow nightly-check -f nightly-check.toml
antctl flow explain nightly-check
antctl daemon --detach
```

`flow explain` says in words when it starts. The background helper (`daemon`) is what starts it, so it has to be running.

Try it once without waiting for the night:

```sh
antctl flow start nightly-check --project shop
```

## In the morning

```sh
antctl flow runs
antctl flow output <run> morning
```

From a real run, started by its schedule:

> - **Broke:** Nothing. `node --test` passes 6 of 6, 0 failing.
> - **Look at first:** The `total()` error path for items with no price (commit 12dccfa), since it was the last behaviour change.

It took about ten seconds and 17,000 tokens.

## What has to be true at 03:00

- **The computer is on and awake.** antctl doesn't wake it.
- **The background helper runs.** It isn't a system service: after a restart of the computer, start it again with `antctl daemon --detach`.
- **You are logged in to the agent tool,** and its plan has quota left.

A time missed while the helper was off starts the flow once, when the helper is back. A new run waits until the one before has ended.

## The schedule

Five fields, in your local time: minute, hour, day of the month, month, day of the week. `0 7 * * 1-5` is Monday to Friday at 07:00. Remove the `when` line to stop it, and save the flow again.

`tools = "shell"` lets the agent run commands, such as `git log`. It runs as you while you sleep, so give a nightly agent work that only reads or reports, and look at its changes before you keep them. antctl is not a sandbox: see [Security](../../SECURITY.md).
