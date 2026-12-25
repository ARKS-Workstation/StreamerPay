# LG.2 Checkout load test, local

## Verified

Commit `@HASH@`, on top of M4.5's `tools/load` (`f1cbc38`): the same start of the production builds, the same place for the targets. `pnpm load:checkouts` (after `pnpm build`) sends 700 buyers through the checkout in an hour, or in as many minutes as `--minutes` says: the harder test.

- **What runs** (`stack.ts`): the built web app, api and worker, each a process of its own with the application's login (a member of `sp_app`), on a throwaway PostgreSQL 16 with every migration. Stripe is the stand-in, over HTTP, which the SDK in each of them talks to.
- **What a buyer does** (`checkout.ts`, autocannon 9.0.0): opens a game behind a streamer's link, reads the summary, presses "Continue to payment", goes on from our page to Stripe's, pays, and comes back to "It's yours". Each is one of its own, with a session, an address and the cookies that the pages before have set, and sends back what those pages said. So a page that lacks something counts as an error, and not only one that does not answer. Each buyer opens a page a second.
- **What a payment does** (`checkouts.ts`): the stand-in's signed event goes to the api's webhook, and the test waits until the worker has given the buyer the game and posted the sale. In the end every payment has its order, its licence and its posting, no order is open, no job has failed or waits for another try, and no service has written an error into its log.
- **Targets** (`CHECKOUT_TARGETS` in `targets.ts`), since the plan names none: 95 of 100 pages within 500 ms and 99 within a second; "Continue to payment", which has Stripe make its page, 800 ms and 1.5 s; our answer to Stripe 500 ms and a second; the game in the library and the sale in the ledger 5 and 10 seconds after the payment (the worker looks every two seconds).
- **Result:** @RESULT@
- **Tests:** `tools/load/src/checkout.test.ts` 2, against a small shop that answers like ours: every buyer's way with what their browser has by then; a page that fails, one that leads nowhere and one that does not know of the payment are each an error, and the next buyer goes on.

## Deviations

- **The targets are ours.** The plan asks for "the latency targets written in the script" and gives no figures.
- **Buyers are signed in beforehand.** The code by email is not part of the load: its limits are for one person, and M1a.24's tests hold them.

## Owners

Nothing. LG.7 runs the same against staging.

## For later tasks

- **Coordinator, CLAUDE.md, "Commands":** `| pnpm load:checkouts | Send 700 buyers through the checkout of a finished pnpm build and hold it to its targets (LG.2); --minutes 10 is the harder test |`
- **LG.7 (staging):** `startStack` gives way to the addresses of staging; `loadCheckouts` takes them as they are. Payments need Stripe's test mode there.
