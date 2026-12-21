# Daily summary

Once a day (a process can wake you for it):

1. Collect the day: `{{command}} ledger feed --since 1d --type "goal.*"`, `{{command}} status` and `{{command}} stats
   --tokens --since 1d`.
2. Write `ledger/digests/<date>.md` in the owner's colony: goals done, goals stuck and why, what waits on the owner,
   and the day's spend per pool.
3. Report it as a `doc` output: `{{command}} report --status done --summary "daily summary" --outputs "doc
   ledger/digests/<date>.md" --unsure none --next none`.
