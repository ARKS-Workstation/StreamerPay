# M2 review: ledger, balances, payouts and the checks (review-3: numbers 0, 1, 2, 3, 4 and 6)

## Verified

- **0. A closed account's final payout stuck behind one held line** (`waitsForSales` in `balances.ts`): it waits for sales to clear and to be 30 days old, and no longer for holds. What is held follows with the next batch after its hold. Creator Terms 30.5 (a), two emails and `docs/db.md` say so.
- **1. Commission on a stolen-card sale payable after the refund bounced** (`followWarning` in `settlement.ts`): while the money of a sale with a fraud warning is with us, what it earns is held (`fraud_review`), and a `fraud_flag` about the order has a founder take the sale back or release it. It ends by itself when the money goes back after all, or when we win a dispute about it. What a founder decided is never undone by a later event.
- **2. "Release the share" on an old page** (`caseReadUpTo`): a decision on less than was found is refused, and the page says that there is something new. A hard match on a case that was open already makes the first of the two flags urgent, so the founders hear of it at once.
- **3. A match found after the approval** (`standingHolds` in `payout-batches.ts`): a payout with a share in the sales of somebody whose newest check did not pass, or whose invitation was voided, stops the bank file and its download, and the batch says why. The daily check still compares the two until a founder has taken the file along. A voided share is held in `balances.ts` too, for the hour until it has moved.
- **4. A won-back risky sale held for ever** (`probablyStolen`, used in `clearing.ts`): a won dispute outweighs the warning, so the sale is let go, clears and has its boost.
- **6. IPv6 hashed whole** (`hashIp`): by its /64 now, as the rate limits do. Older hashes of whole addresses stay as they are and match nothing any more.
- **The 19 checks** look after every test of risky and stolen cards (`risky-payments.test.ts`), and at a store with the final payout of a closed account that has a held share. They find nothing wrong.
- **A dispute of most of the payment** (80% of what was left) counts as all of it in the checks, as `saleMoney` will have it (review-2, number 1). Merge the two together: with the old `saleMoney`, the check `standing` rightly reports such an order. Whoever is merged second puts `WHOLE_DISPUTE_PERCENT` of `@sp/config` in the place of `WHOLE_PERCENT` in `money-checks.ts`.

No migration: 0251 to 0254 are free.

## Deviations

- **Creator Terms 30.5 (a)**, draft. Old: "It goes out with the first monthly batch after your last sale has cleared, every hold has ended and your sales are at least 30 days old." New: "... after your last sale has cleared and your sales are at least 30 days old. Money that is still Held then does not delay the rest: we pay it with the next batch after its hold ends."
- **Creator Terms 27.2**, draft: one more reason in the table of holds, for a stolen card whose refund came back.
- **Privacy Policy 10.2 and 10.6**, draft: of an IPv6 address we hash the first 64 bits.
- **The reason that a streamer reads for a fraud review** is "we're checking for signs of fraud". It said "we saw signs that our Creator Terms were broken", which blames the streamer for a buyer's stolen card.

## Owners

- Sign off the two clauses of the Creator Terms above.

## For later tasks

- **M2.37** (test mode), from the reader: `cardFeeCents` takes a settled payment without any `stripe_fee` line as "not known yet". If Stripe ever settles one without (fee credits, or a plan that bills fees apart), its sale is never posted, and all that happens is the daily alert.
- **M2b.2 to M2b.4** (payout details, not merged yet) touch the same lines of `payout-batches.ts`, `referral-checks.test.ts` and `account-notices.ts`: only imports and one sentence. Their union of both is right, and `HELD_FOR` in `payout-view.ts` needs both new reasons.
- **The tracker's note on the activation detector** accepts whole IPv6 addresses for link visits. They are compared by /64 now.
