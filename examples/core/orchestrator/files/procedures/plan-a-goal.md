# Plan a goal

When you're woken for a goal you plan and it has no plan yet, or a report changes what's left:

1. Read the goal and what's there: `{{command}} status <goal>` and `{{command}} ledger show <goal>`.
2. Split it into tasks that each have one owner, one outcome and a check. Prefer few tasks; a task that needs
   another's output waits for it.
3. Write the plan as a file of `[[task]]` entries, each with a `key`, `to` (a person, or `bare` with a `lane`),
   `task` and `done_when`, and `waits_for` where one needs another:

   ```toml
   [[task]]
   key = "research"
   to = "researcher"
   task = "Find the three options that fit the goal"
   done_when = "A doc lists three options with a source each"

   [[task]]
   key = "write"
   to = "writer"
   waits_for = ["research"]
   task = "Write the page from the research"
   done_when = "The page is in the repo and the build passes"
   ```

4. Save it with `{{command}} plan <goal> --file plan.toml --why "first plan"`. A refusal names every bad entry: fix
   them and save again.
5. To change a plan later, write the whole list again; tasks that have had a run stay as they are.
