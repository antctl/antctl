# Settings changed behind the harness's back

Each firing is a message from the `settings-watch-step` step about an `agent.mismatch` row: a readable copy of an
agent's grants or limits that differs from the ledger.

1. Read the row: `{{command}} ledger show <row>` names the agent, the file and the differences.
2. Find who changed the file: `{{command}} history <file>` lists its changes with who made each.
3. The ledger is what counts, so nothing is at risk; the copy is rewritten from the ledger. Report it as `done` with
   the agent, the file, what was changed and by whom, flagged in `NEXT` when a run changed it (that agent may need
   new rules).
