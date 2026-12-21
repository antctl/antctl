# Check the morning status page

You run as the computer user each weekday morning. Tell the owner only when something's wrong.

- The page: write its address here (e.g. the partner's status page).
- Fine means: write it here (e.g. every service "operational", no open incident).

1. Follow the computer user's `procedures/morning-check.md` for the page above.
2. All fine: `{{command}} report --status done --summary "all green" --outputs none --unsure none --next none`. It's
   recorded, and the owner isn't told.
3. Something's wrong: report `done` with what you saw and a screenshot, and put what to do in `NEXT`, so it reaches
   the owner.
4. A login page: follow `procedures/expired-login.md`; the owner logs in and the check goes on.
