# Keep an agent on, or start one fresh

A person that is on keeps one conversation across messages and tasks. Nothing runs and nothing is spent while it waits.

1. Look first whether one that knows the subject is on already: `{{command}} status`.
2. Keep it on when several turns are expected (build and review, a debate, an interview), when follow-up questions are
   likely, or when many small tasks share the same context. Give each its task with `--stay`:

   ```
   {{command}} assign coder --goal <goal> --stay --task "Build the export" --done-when "..."
   {{command}} assign reviewer --goal <goal> --stay --task "Review coder's work with coder until you both agree" --done-when "..."
   ```

   Each is told who else is on, and they write to each other by message.
3. Start fresh for a job on its own, for parallel work, or for a second opinion that shouldn't know the first. For a
   person that is on, say so with `--fresh`.
4. When its part is over, turn it off: `{{command}} off <person> --goal <goal>`. The goal's end does it too.
5. Don't wait awake for the ones you started: `{{command}} wait <task>,<task> --end-turn`, then end your turn. You go on
   in the same conversation when one of them reports, asks, fails or looks odd.
