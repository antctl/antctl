# Pick a lane and effort

1. Look at the scorecard: `{{command}} stats --by lane,kind --kind <kind>` shows how each lane did on this kind of
   task, and `{{command}} status` shows which lanes are ready and how full their pools are.
2. Take the cheapest ready lane whose results on this kind are good; a new kind starts on a cheap lane at `low`
   effort.
3. Raise the effort (`--effort medium`, then `high`) before moving to a stronger tier.
4. A task that failed twice on one lane goes up a tier: `{{command}} task <task> retry --lane <lane>`.
