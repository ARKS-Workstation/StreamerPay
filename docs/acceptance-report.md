# Acceptance report

The acceptance tests of plan section 16. `pnpm at:report --out` writes this page: do not change it by hand.

- **Commit:** `def46d9cab5726c745bf54176b1b54b7cd14b9f6`
- **Result:** 48 passed, 0 failed, 0 without a test
- **Required:** 1-48. All of them passed.

| Number | What the plan says | Carried by | Result |
| --- | --- | --- | --- |
| AT-01 | The 5.4 table and the cozy, SZR and no-code examples reproduce to the cent. | `apps/worker/src/settlement.test.ts`<br>`packages/ledger/src/allocation.test.ts` (2) | Passed |
| AT-02 | Property test over random N from 1 cent to $100,000 and every case: lines sum to N, no account's net allocation for an order is negative, and the boosted streamer total equals rhu(N x 5000, 10000). | `packages/ledger/src/allocation.test.ts` | Passed |
| AT-03 | At N = $8.01 the boosted streamer total is $4.01. | `packages/ledger/src/allocation.test.ts` | Passed |
| AT-04 | Only the first 5 cleared sales from distinct buyers get a boost. A second sale from the same buyer gets none. | `packages/db/src/cleared-sales.test.ts` | Passed |
| AT-05 | Two clearing workers racing cannot create a sixth boost. | `packages/db/src/cleared-sales.test.ts` (2) | Passed |
| AT-06 | A full refund nets every line of the order to zero, and the company's absorbed total equals F. A partial refund posts nothing, holds the order's lines and opens a founder-queue item. | `apps/worker/src/refund-requests.test.ts`<br>`apps/worker/src/refunds.test.ts` (2)<br>`packages/db/src/partial-refunds.test.ts` (9)<br>`packages/db/src/reversals.test.ts` (7) | Passed |
| AT-07 | A won dispute reinstates every line exactly; an absorbed referrer part returns to `company_cost`. Dispute fees come from Stripe's balance transactions. | `apps/worker/src/disputes.test.ts`<br>`packages/db/src/disputes.test.ts` (9) | Passed |
| AT-08 | A failed refund is reinstated line for line, and the entitlement is restored. | `apps/worker/src/refunds.test.ts`<br>`packages/db/src/order-state.test.ts`<br>`packages/db/src/reversals.test.ts` (15) | Passed |
| AT-09 | Each Stripe event delivered three times, out of order, gives one allocation and one reversal. | `apps/worker/src/replay.test.ts` | Passed |
| AT-10 | A game API POST repeated with the same `Idempotency-Key` returns the same response and creates nothing new. | `apps/api/src/game/activation.test.ts` (2)<br>`apps/api/src/game/licences.test.ts` (2)<br>`apps/api/src/game/scope.test.ts` (11) | Passed |
| AT-11 | A ledger post repeated with the same idempotency key fails harmlessly. | `packages/db/src/ledger.test.ts` (2) | Passed |
| AT-12 | Two checkouts started in parallel for the same buyer and game end with one paid order; a duplicate paid order is refunded automatically. | `apps/web/checkout.test.ts` (2)<br>`apps/worker/src/payments.test.ts`<br>`packages/db/src/orders.test.ts` | Passed |
| AT-13 | A refund after the streamer was paid creates a negative balance, recovered from the next payout. No debit instruction is ever produced. | `packages/db/src/balances.test.ts` | Passed |
| AT-14 | A refund after the referrer was paid, or while the referrer's line sits in an exported batch, leaves the referrer's balance unchanged and posts `referrer_absorbed`. | `packages/db/src/payout-refunds.test.ts` (7)<br>`packages/db/src/payout-results.test.ts` | Passed |
| AT-15 | Unreturned fees and dispute fees never appear on a streamer account. | `apps/worker/src/disputes.test.ts`<br>`packages/db/src/reversals.test.ts` (7) | Passed |
| AT-16 | $24.99 available gives no payout; it rolls over. | `packages/db/src/balances.test.ts` | Passed |
| AT-17 | A sale 29 days old at cutoff is Reserved and paid in a later batch. | `packages/db/src/balances.test.ts` | Passed |
| AT-18 | Two distinct buyers give no first payout, even above $25. | `packages/db/src/balances.test.ts` | Passed |
| AT-19 | After the first payout, $49.99 gives no payout and $50.00 does. | `packages/db/src/balances.test.ts` | Passed |
| AT-20 | A refers B, B refers C. C's sale posts B's referral line and nothing for A. | `apps/worker/src/settlement.test.ts` | Passed |
| AT-21 | The application's database role cannot update or delete a referral. The correction function rejects a change after 30 days, or after the recruit's first sale. | `packages/db/src/definer.test.ts` (3)<br>`packages/db/src/referrals.test.ts` | Passed |
| AT-22 | A referral is rejected when the referrer is the recruit, or when the referrer signed up after the recruit. | `packages/db/src/referrals.test.ts` (2) | Passed |
| AT-23 | No API response gives a referrer any per-recruit amount or sale. | `apps/api/src/privacy.test.ts` | Passed |
| AT-24 | A shared bank account keeps referral lines held and raises a flag. After a void, new sales post no referral line, and the held lines move to the platform line. | `apps/worker/src/referrals.test.ts`<br>`packages/db/src/follow-referrals.test.ts`<br>`packages/db/src/referral-checks.test.ts` | Passed |
| AT-25 | A signed-in streamer cannot apply their own code. | `apps/web/creator-code.test.ts` (3)<br>`apps/web/creator-page.test.ts`<br>`packages/db/src/codes.test.ts`<br>`packages/db/src/orders.test.ts` | Passed |
| AT-26 | A card fingerprint, device or IP match posts no streamer line, fires no alert, adds no count, and stores the reason. An IP hashed under last month's key still matches. | `apps/worker/src/settlement.test.ts`<br>`packages/db/src/attribution.test.ts`<br>`packages/domain/src/keys.test.ts` | Passed |
| AT-27 | The same account cannot buy the same game twice. | `apps/web/game-page.test.ts`<br>`packages/db/src/commerce.test.ts` (5)<br>`packages/db/src/library.test.ts`<br>`packages/db/src/order-state.test.ts`<br>`packages/db/src/orders.test.ts` (3) | Passed |
| AT-28 | Two devices overlapping for 30 minutes count those 30 minutes once. | `apps/api/src/game/play.test.ts` | Passed |
| AT-29 | Replayed heartbeats and a re-sent offline batch add no minutes. | `apps/api/src/game/play.test.ts` (2)<br>`packages/db/src/offline-play.test.ts` | Passed |
| AT-30 | Offline minutes outside the token's validity, or beyond elapsed time, are not counted. | `apps/api/src/game/play.test.ts`<br>`packages/db/src/offline-play.test.ts` (9) | Passed |
| AT-31 | A refund request at 119 minutes is eligible; at 120 it is not. An activated licence with no data asks the buyer to sync and goes to review after 48 hours. | `packages/db/src/refund-play.test.ts` (2)<br>`packages/db/src/refund-requests.test.ts` (2)<br>`packages/domain/src/refund-eligibility.test.ts` (2) | Passed |
| AT-32 | A manifest with any changed byte fails verification, and the SDK keeps the current version. | `packages/domain/src/manifests.test.ts` (2)<br>`sdks/conformance/src/manifests.test.ts` (27) | Passed |
| AT-33 | A manifest with a lower sequence than the last accepted one is rejected. | `packages/domain/src/manifests.test.ts` (2)<br>`sdks/conformance/src/manifests.test.ts` (6) | Passed |
| AT-34 | A release whose stored file's SHA-256 differs from the manifest cannot be published. | `apps/worker/src/release-check.test.ts` (2)<br>`packages/db/src/release-checks.test.ts` | Passed |
| AT-35 | A download URL stops working after its lifetime; a request without an entitlement gets 403. | `apps/api/src/game/releases.test.ts` (2)<br>`apps/web/downloads.test.ts` (2) | Passed |
| AT-36 | Streamer-facing responses contain no buyer email, name, country or per-sale price. | `apps/api/src/privacy.test.ts`<br>`apps/web/money.test.ts`<br>`packages/db/src/shown-money.test.ts` | Passed |
| AT-37 | The overlay and badge payload schemas have no price, country or earnings fields, and no overlay token appears in server logs. | `apps/api/src/game/badge.test.ts`<br>`apps/api/src/overlay.test.ts` (2)<br>`apps/web/overlay.test.ts`<br>`packages/api-contract/src/contract.test.ts`<br>`packages/db/src/badge.test.ts` | Passed |
| AT-38 | Events for streams of other games are not stored. | `apps/api/src/twitch-webhook.test.ts` (4)<br>`apps/worker/src/twitch-replay.test.ts`<br>`apps/worker/src/youtube-replay.test.ts` | Passed |
| AT-39 | Notify-me emails are never visible to streamers. | `apps/web/notify.test.ts` | Passed |
| AT-40 | A chat hit without a matching channel header does not count as evidence. | `apps/api/src/chat.test.ts` | Passed |
| AT-41 | A link check never fetches a private, loopback or cloud-metadata address. | `packages/integrations/src/link-check.test.ts` (96) | Passed |
| AT-42 | One-click unsubscribe suppresses within a minute; afterwards only receipts and payout notices are sent. | `apps/web/unsubscribe.test.ts` | Passed |
| AT-43 | An "unsubscribe" reply is suppressed even when the Claude API is unavailable. | `apps/worker/src/replies.test.ts` | Passed |
| AT-44 | A paused streamer gets no agent-initiated message until the pause ends. | `apps/worker/src/nudges.test.ts` | Passed |
| AT-45 | Any streamer action cancels queued nudges. | `apps/worker/src/nudges.test.ts`<br>`packages/domain/src/message-gate.test.ts` | Passed |
| AT-46 | No agent-initiated message is sent while the streamer is live or maybe live, and never two within 14 days. | `apps/worker/src/nudge-month.test.ts`<br>`apps/worker/src/nudges.test.ts`<br>`packages/domain/src/message-gate.test.ts` | Passed |
| AT-47 | A lead never receives more than 3 pre-engagement emails. | `apps/worker/src/sequence.test.ts`<br>`packages/db/src/messages.test.ts` (2) | Passed |
| AT-48 | A model draft containing a digit, currency sign or percent sign outside a slot, or a foreign link, is rejected. | `apps/worker/src/reply-draft.test.ts` (8)<br>`packages/emails/src/draft-check.test.ts` | Passed |
