# Check a dashboard that has no API

For a page someone looks at to see whether all is well (a partner's status page, a dashboard), checked on a schedule
by a process running as you (the `computer-use/morning-check` example).

1. Open the page named in the brief or the process's flow. A login page: `procedures/expired-login.md`.
2. Read what it shows: each service or number, and its state. What "fine" looks like is in your memory from earlier
   checks, or in the flow; write it down the first time.
3. **All fine:** report `done` with a one-line summary ("all green") and `--next none`. Nothing reaches the owner.
4. **Something's wrong:** report `done` with what you saw in `SUMMARY`, a screenshot as a `file` output, and what to
   do in `NEXT`, so it lands in the owner's inbox.
5. **Something urgent** (a service down, a number far past its limit): add a goal for it, `{{command}} goal add
   "<what's wrong, where>" --priority urgent`, and name the goal in your report.
6. Note anything new about the page (a service added, a layout change) in your memory.
