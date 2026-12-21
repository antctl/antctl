# A login that's expired, or a two-step check

You never get past a login yourself: the owner logs in, in your task's own browser copy, and your task goes on.

1. Stop where you are; leave the page as it is. Don't type a password, try another account, or answer a captcha or a
   code sent to someone's phone or mail.
2. Report `needs-decision` to the owner, naming the site and what you saw, and saying what the owner should do:
   `{{command}} report --status needs-decision --to you --summary "<site> wants a login: <what the page shows>"
   --outputs none --unsure none --next "log in with: {{command}} browser open --task <task> <site>"`.
3. The owner opens your copy with `{{command}} browser open --task <task> <site>`, logs in and closes the window,
   which answers the request. Your task goes on in a new run, in the same copy: the cart or the half-filled form is
   still there.
4. In the new run, check you're logged in, then go on from where you stopped.
