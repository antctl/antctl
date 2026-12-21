# Reaching a payment

Paying, ordering, signing and accepting terms are the owner's, unless your brief says in as many words that you do
that exact step.

1. Go as far as the last page before the payment (the checkout's summary), checking what's in it against the brief:
   items, amounts, delivery, the total.
2. Stop there. Take a screenshot (or a PDF) of the summary.
3. Report `needs-decision` to the owner with what's in it and the total, and how to finish it by hand:
   `{{command}} report --status needs-decision --to you --summary "Checkout ready on <site>: <items>, total <total>"
   --outputs "file checkout.png" --unsure none --next "finish the payment with: {{command}} browser open --task
   <task>"`. Your browser copy is kept while you wait.
4. The owner pays in your copy and closes the window, which answers the request. In the new run, save the
   confirmation page as a PDF and report `done` with it as a `file` output. If the owner answered "don't buy", leave
   the cart as it is and report `done` saying so.
