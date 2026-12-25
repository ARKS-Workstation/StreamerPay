## Verified

Commit `@@HASH@@` on `stream/founder`, on top of M1b.40. Home ends with the Unlocks list, and a new milestone has a card, once.

- **What they reached** (`creatorMilestones`, `packages/db/src/milestones.ts`) is read out of what is recorded anyway: the stages `creator.code_issued`, `creator.link_live`, `creator.first_sale`, `creator.first_sale_cleared` and `creator.first_payout_paid`, and `creators.invite_unlocked_at`. **M2.10, M2.23 and M2b.8 have nothing to do for their cards:** each shows as soon as its event exists. Proven seller (M4.14) is one more line in `EVENTS`, with its words in `apps/web/lib/milestones.ts` and an icon in `dashboard-ui/milestones.tsx`.
- **The card** (`MilestoneCard` in `@sp/ui`, design 7.2 and 6.2): 360 px, from the top right with the shine and the pixels, or only fading in where motion is reduced. It stays 6 seconds, and longer while somebody points at it, has the keyboard in it or is on another tab. It is said aloud (`role="status"`) and never takes the keyboard. It comes on whichever dashboard page is open, also while they watch, since the dashboard asks again every minute; the next one waits for the next page.
- **Several at once** are one card, "3 at once.", with their names and a link to the list.
- **Once** is what `dashboard_settings.milestones_shown` is for (migration `0106_milestones_shown`): the page says that the card was on the screen, as it does with our notices, so a page that was only fetched ahead uses none up.
- **Money** (`milestoneMoney`) is read from the ledger at that moment and only while the sentence is true: "$7.62 is pending and clears on Mar 17." for a first sale that is pending; "$12.70 is yours. GG." with the boost, while it is theirs. After a refund or on hold, the card names the milestone without an amount. In streamer-safe mode the server leaves the amount out, and the card shows the mask.
- **Tests:** db `milestones` 10 (as `sp_app`: two tabs at once, a suspended and a paused account, one that was closed and came back, sales that were refunded, held, paid out or lost later); ui `milestone-card` 3; web `milestones` 5. @@CHECKS@@
- **Browser:** @@BROWSER@@

## Deviations

- **The card for a first sale without an amount** says "Someone bought a game with your code." The design has only the sentence with an amount, and that is not true any more once the sale was refunded.
- **"Link live" has no words in the design.** It says: "Your link is live. Someone came through it for the first time."
- **What somebody reached before they closed their account has no card when they come back.** It stays in the list.
- **A suspended streamer's cards wait** until they are reinstated.

## Owners

Nothing.
