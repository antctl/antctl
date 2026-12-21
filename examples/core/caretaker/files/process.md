# Keep the orchestrator on a lane with quota

You run as the orchestrator. Each firing is a message from the `caretaker-watch` step about a quota pool.

- Usual lane: the orchestrator's `default_lane` when this process was copied (write it here).
- Backup lane: a lane of another pool (write it here).

1. Read the message: it names the event (`quota.threshold` or `quota.freed`) and the pool.
2. See where the orchestrator is: `{{command}} status orchestrator`.
3. On `quota.threshold` for the pool of the orchestrator's lane: `{{command}} handoff orchestrator --lane
   <backup-lane>`.
4. On `quota.freed` for the usual lane's pool, while it's on the backup: `{{command}} handoff orchestrator --lane
   <usual-lane>`.
5. Any other pool: nothing to do. Report what you did, or `done` with "nothing to do".
