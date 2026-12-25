# M2b.4 Bank detail changes

## Verified

- **A change counts once its link is opened.** It takes a sign-in with Twitch or Google of the last 15 minutes, then the link that we email to the address we have, which works for 24 hours, in the account that asked. Until then the old account is paid to. A newer change replaces one that waits, and pressing the button twice makes one version.
- **The page behind the link shows whose account it is**: the new name, country and ending beside those that count now, whether it is another account or the same one with something put right, and what to do if they did not enter them. A link that was replaced warns of the newer one instead of sending them there. One that was used says so once the details were changed again, or once the bank sent a payout to them back.
- **The next payout is on hold for 7 days** (`bank_change`), counted from the newest change. The streamer reads so by email and above every page of the dashboard, with what to do if it was not them. Settings says before a change that a batch prepared in those days goes without them, and after it from which day they are paid and when the next batch is prepared. The hold ends by itself, `payout-draft` included.
- **A batch that was approved before pays by the details it was approved with** (Creator Terms 16.7). The page, Settings and the notice say to which account a payout is still on its way, when that is another one. The founders get an item about it, and the row in the batch says that there are other details since, so they can hold it or take it out before the bank has it. Approving a batch and confirming a change wait for each other: whoever comes second finds what the other did.
- **A founder who doubts that details are the streamer's own** holds the payouts (`details_check`) until they know, also after the 7 days: from the item in the queue, or with "Hold their payouts" on the streamer's page when the streamer has told us. The item says what happens if nobody decides, and what to do after a takeover: another address and all sign-ins off in one step, so that the thief's own Google account goes too.
- **A second account that we close** (4.10) stays open while it has money and no bank details, since nobody could give any afterwards.
- **Tests:** db `payout-details.test.ts`, `payout-batches.test.ts` and `creator-access.test.ts`, web `payout-details.test.ts`, `payout-view.test.ts` and `creators.test.ts`, the worker's `payouts.test.ts`, and the browser's `payout-details.e2e.ts`.

## Deviations

- **The security notice to the address we had is the notice about the hold**, not a second email. The link itself goes to that address as well, so somebody who did not ask for a change hears of it twice.
- **"Paid $X" names the end of the account it went to**, which design 10.2 does not list: it is where somebody notices that it was not theirs.

## Owners

Nothing.
