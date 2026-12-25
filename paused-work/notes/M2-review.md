# M2 review: money

The findings of the selling review about money that goes back (`m2-findings/review-2.md`, and number 4 of `review-1.md`, which is 8a here). Migration `0240_money_back_review`.

## Verified
0. **A refund that came back while the bank had the money** is told of once we win the dispute: `followRefunds` goes by how things stand (failed, its money with us, no `failed_refund` item yet), not by the news. One item, one email, nothing new on a repeat. The item says when it came back.
1. **A dispute of the whole payment at another day's rate** takes the sale back and puts it back like any other: from 80% of what refunds had left it is all of it (`WHOLE_DISPUTE_PERCENT` in `@sp/config`, `allOfPayment` in `@sp/domain`). 2676, 2731 and 2160 of 2699 are, 2159 and 1000 are a part. M2.34's check uses the same number.
2. **The failed-refund item** says first when nobody is to pay any more: another refund went out, the bank gave the money back, or a dispute is undecided (then: wait). "Record as paid back" is refused in the same three cases, with the same words. "Leave it" no longer says that the buyer keeps the game.
3. **Refunds that nobody looked at again:** the nightly job `open-disputes` also asks about refunds that wait at Stripe, and about those that Stripe called done while our own copy of its balance shows the money back (`openRefunds`). New alert `refunds_waiting` after a day.
4. **A dispute that we won** is asked about every night until its money is back. The console says so as well ("... once the bank has sent the money back").
5. **A fee without an exchange rate** (settlement in another currency) counts at the rate of the dispute's own withdrawal, and nothing is nothing without any rate. The stand-in names no rate for a movement of 0 any more.
6. **What we owe is worked out in cents** (`owing`): a dispute is accepted for a refund that never arrived only if that refund was of all that is left, and not if a founder chose "Leave it". A few dollars that failed, with or without a second try, no longer give the whole payment away.
7. **A sale whose whole refund is on its way** is held (`refund_pending`, a hold reason of its own with its own words) until the buyer has the money or it comes back. No founder is asked.
8. **An order counts as open** while a failed refund waits for a founder and while a bank's question or a dispute is undecided: the buyer's address, and how they played, stay for that long after they delete their account. After a refund their address stays for 25 days, since a bank can still send it back (inside the 30 days of Privacy Policy 23.1). The item says when no email went out.
9. **A refund that a founder paid some other way** is confirmed to the buyer by email, without a word about the card, and the bank reads how it was paid.

Two things found on the way:

- **A refund that Stripe answered with a failure of its own** got the same answer for a day, since every try had the same idempotency key. After a no, the next try is a request of its own (`refunds.tries`); without an answer it stays the same one. It cannot go back twice: each try comes after a look at what went back, and is for all that is left. The stand-in repeats a 500 now, as Stripe does.
- Where M2.15 meets M2.18: **a request that its buyer let lapse** ends as `canceled` without Stripe's number, exactly like a refund that we had decided on and called off because the bank was faster. The dispute answer would have taken it for money we owe and accepted the dispute. `refunds.called_off` marks the second kind only.

**Tests:** @@COUNTS@@

## Deviations
- **P4, whole disputes** (1): the plan knows disputes of a part and of the whole. From 80% on a dispute counts as the whole; the cents between are nobody's and show in the nightly checks.
- **A new hold reason** (7): the row for it is in Creator Terms 27.2 (the founder helper's commit).

## Owners
- The 80% above.

## For later tasks
- **M2.37 (Stripe's test mode):** where does Stripe list the fee for an answer to a dispute? If it is a movement of its own and not in the dispute's `balance_transactions`, `disputes.counter_fee_cents` stays 0 and nobody records what the answer cost: then count it from `stripe_balance_transactions`.
- **M2.37:** Stripe repeats an answer, a 500 included, for the same idempotency key for about a day. A payment page and now a refund ask with a new key after a no; the evidence for a dispute does not (`dispute:<id>:<stage>`), so after a 500 it goes a day later, which is still in time.
- **Not covered:** a refund of ours that was called off because the bank had the money, and a dispute that we then win all the same. We accept such disputes within ten minutes, so it takes a founder who contests one by hand.
