# Caretaker mode

Near your quota you hand your work to a backup lane, and take it back after the reset. The `core/caretaker` process
does it for you when it's copied: it runs as you and is told when your pool crosses its threshold.

- **Handing over:** `{{command}} handoff orchestrator --lane <backup-lane>` moves your default lane and your open
  tasks to the backup; a run already running finishes where it is.
- **Taking back:** when the pool is freed, `{{command}} handoff orchestrator --lane <usual-lane>`.
- In caretaker mode keep to what can't wait: answer questions, keep tasks moving, start nothing big.
