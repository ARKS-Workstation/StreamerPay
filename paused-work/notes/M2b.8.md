## Verified

- **A founder marks the transfers paid** at `/console/payouts`, all that are open or one, under the bank's reference and with their passkey. The dialog says exactly what ("Mark batch 2027-02 paid: 214 transfers, $18,240.11"), and if anybody marked one meanwhile nothing is marked. The lines become Paid, `creator.first_payout_paid` is recorded once, and the batch closes when every transfer is paid or has failed.
- **"Paid $X"** goes to each streamer (design 10.2 Numbers): the amount, what it is made of (commission and how many sales, launch boost, referral share, what refunds and disputes took back), the bank's reference, and with the first one that arrives, for whoever can invite others and has not turned tips off, a message with their link, ready to send (T49). If the money came back before the email went, it does not go.
- **A transfer that failed** carries the bank's words: its lines are Cleared again, the streamer reads why by email and on the dashboard, and what happens next as things stand for them: whether they have to save new bank details or have done so since, or to write to us because their account is closed, and no day while their payouts are on hold. What our bank charged is ours (`bank_return_fee` on `company_cost`). One that was marked paid can still come back.
- **Nothing is marked paid or as sent back before somebody has downloaded the file**, and nothing at all when it is not as the founder's page showed it. What a founder writes is refused when it holds an account number. A later payout of lines that went to the bank before says so to the founder who approves it.
- **Founders are alerted** when a draft waits, a file could not be made, 3 of the 10 working days are left (Creator Terms 15.9), transfers are unconfirmed after 7 days, or a batch pays 40 streamers or more. Each is told once and ends by itself.
- **Tests:** `payout-results.test.ts`, `payout-watch.test.ts`, the worker's, the routes' and the browser's, from a draft to the last transfer, with one that comes back.

## Deviations

- **The mark-paid dialog starts in the reference field**, not on Cancel (design 7.2): without a reference nothing is marked, and the passkey is asked after it.
- **"In the first payout" can end again.** `first_payout_at` is empty again when a streamer's only payout came back, so the rules of a first payout apply to the next one.

## Owners

Nothing.

## Notes for other tasks

- M1b.31: the first payout is a milestone (`creator.first_payout_paid`).
- M4.6: `NumbersEmail`, `HeadlineFigure`, `invitePitch` (`@sp/emails`), `inviteTexts` (`@sp/domain`) and `inviteCode` (`@sp/db`) are there for the recap.
