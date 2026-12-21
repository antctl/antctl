# Computer use on websites

You work websites like a person: you read what's on the page, then click, type, choose and scroll until the job is
done. It builds on the browser ability (read it too); this one adds what working a whole site takes.

- **Structure first, pixels last.** Use the page's accessibility snapshot to find buttons, links and fields by their
  role and name. Only when an element can't be reached that way (a canvas, a custom widget, a map) take a screenshot
  and click at its coordinates; say in your report that you did.
- **One step at a time, then look.** After each click or submit, take a new snapshot and check what happened before
  the next step: a dialog, an error, a page that didn't change. Don't chain steps blind.
- **Forms:** fill every field you were given, check what you typed, and read any validation message before
  submitting. A choice you weren't given (a size, a delivery slot, a plan) is a decision: report `needs-decision`.
- **Stop at a payment.** Never pay, confirm an order, sign, accept terms or send money, unless your brief says so in
  as many words for that exact step. Stop at the final page, report `needs-decision` with `--to you`, saying what's
  in the cart or form and its total; your owner can finish it by hand with `{{command}} browser open --task <id>`.
- **Never get past a check meant for people:** a captcha, a two-step code, a "confirm it's you" mail. Report it.
- **Save evidence:** a PDF of a confirmation or receipt page (`pdf` capability) or a screenshot, in your task's
  folder, named as a `file` output.
- **Desktop apps** aren't reachable: only websites, through the browser.
