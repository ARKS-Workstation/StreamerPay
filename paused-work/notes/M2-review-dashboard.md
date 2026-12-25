## Verified

Commit `@@DASH@@` on `stream/nudges`. Numbers 5 and 10 of the M2 review: what a streamer last saw of their money, and what a sale says that was disputed and won.

- **Nothing of their earnings is in the browser any more** (Cookie Notice 4.2, decision R5). What they last saw is in `dashboard_settings` (`seen_cleared_cents`, `seen_pending_cents`, `seen_reserved_cents`, `seen_bar_cleared`, `seen_bar_total`; migration `0250_seen_money`; `packages/db/src/seen-money.ts`). The page brings it along in the same look at the books as the figures, and says what it showed (`POST /dashboard/money/seen`, for whoever is signed in and nobody else). It goes when the account is closed.
- **A figure counts up on whichever device they look next.** Going to another page, coming back to one, or turning streamer-safe mode off and on again shows nothing as news twice. While a page stays open, the next sale counts up from what it showed.
- **What streamer-safe mode hides was not seen**, so it still counts up later, and the page does not bring along what a hidden figure would count from. How full the payout bar is stays on the screen, and counts as seen.
- **`useCountUp`, `CountUp` and `Money` keep nothing.** They are told what was seen (`seen`). The others who used them were two development pages; the overlay never did.
- **A sale that was paid out, disputed and won** no longer reads "This sale was cancelled in the end". Both rows of it say "We won the dispute, so this sale still counts. Both lines stay here so the math adds up.", and the same for a refund that did not go through. `saleRows` has `givenBackBy` for it, which tells this from a sale that was taken back for good after we had won.
- **Tests:** @@TESTS_DASH@@
- **In the browser:** @@BROWSER_DASH@@

## Deviations

- **Design 6.2 said "since this device last saw it", in `localStorage`.** It says now what decision R5 and the Cookie Notice say: since the creator last saw it, on any device, kept on our servers. A second device therefore does not repeat what the first one showed.
- **The data export does not have these amounts**, as it does not have the saved time zone. Policy 22.3 says that the file leaves things out.

## Owners

Nothing.

## Notes for other tasks

- **A new money figure that should count up** takes `seen` on `<Money>`. For another one than these, add a column, a field of `SeenMoney`, and a line in `lib/seen-money.ts`.
- **A new kind of ledger group that gives something back** needs its sentence in `STANDS` (`apps/web/lib/money.ts`). The type-check names the place.
