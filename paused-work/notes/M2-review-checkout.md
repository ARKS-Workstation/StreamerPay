## Verified

Review 4 of milestone M2 (checkout and signing in), in two commits. VERIFIED-BLOCK

**"M2 review: a code by email opens no dashboard"**

- **What the code of an email opens** in a streamer's account are the games: `/library`, `/account`, `/activate` and the checkout. Everything under `/dashboard` and the steps of `/join` take a session made with Twitch or Google (`currentCreator` in `apps/web/lib/creator.ts` knows no other). Whoever came by code is led to `/join?signin=by_code`, which says: "The code from our email opens your games, but not your dashboard. Sign in the way you signed up, with Twitch or Google."
- **`creatorBehind`** is for what only asks who is there: visits, activation, the streamer's own code at the checkout, whether an account has a streamer's side. Sightings count every session as before; only the time zone is saved from a streamer's own sign-in.
- **`/account`** shows somebody who came by code neither the streamer's data nor a way to delete the account. Their file leaves out the linked Twitch and Google accounts and the Creator Terms while there is a streamer's side. The route that deletes an account refuses it too. Before, a session by code could end a streamer's account there.
- **Bank details:** saving them asked for a fresh Twitch or Google sign-in already. The page behind the emailed link and its button took any session. That was the way round, since the same mailbox gets the code and the link. Both are closed now, and the same holds for a new email address.
- **Streamer-safe mode** still hides the email for a streamer who came by code, on the checkout and on `/account`.
- **Test:** `apps/web/streamer-sign-in.test.ts` asks every page and every route under `/dashboard` and `/join` with such a session, as the app itself loads them, so one that is added later is held to it as well.

**"M2 review: checkout"**

- **1, emails:** two leave at a time, and a worker looks for the next one half a second after it began the last: about four a second instead of one every two. A sign-in code goes before a receipt, and a receipt before all the rest. A send holds one connection and never asks for a second (the mailer looks the address up on the connection of the send), so it cannot wait for itself. The test queues sixteen at once for a pool of only two connections, and proves that all of them leave and that two were on their way at a time.
- **2, buying again:** an order gives up its place as soon as it is decided that all of its money goes back (`orders.given_back_at`). The game can be bought again from that moment, however long Stripe takes, for instance with the code that was forgotten. If the refund fails after that, the newer order stands (AT-08), and a founder pays the first one back some other way.
- **3, paid twice:** the payment that was made first stands, also when we hear of it last. Its order takes over the licence, with the devices and the playtime, and the later order is refunded in full by itself, as the sale that it was until then. The buyer's email says so. This is only so while nothing else has come of the later one: after a refund, a dispute, a card network's warning, a founder's stop or a sale that has cleared, the payment that we hear of last goes back, as before. A free copy stays in any case.
- **4, a lost receipt:** `payment-sweep` sends another one, an hour after the last was given up, then after twice as long, a day at most, for a month (`packages/db/src/receipts.ts`). Any receipt that left counts for the right to withdraw and for what we answer a bank. Nobody gets one whose game went back or whose address takes no mail from us.
- **5, locking somebody out:** tries are no longer counted by address, so a stranger cannot keep its owner out. A code ends with its third wrong try instead of its fifth.
- **From the money stream:** a stolen card's refund that the bank sent back no longer claims that we emailed the buyer. A sale that a founder took back as fraud counts as flagged from the start. A payment too many counts neither as an earlier refund of its buyer nor for the 15% of T54.

## Deviations

- **Emails, two at a time and not four with a pool of ten.** The smallest database plan has 22 connections, `pnpm infra:check` counts them in CI, and one was left. The worker's pool goes from 2 to 3, so the budget is 22 of 22 (docs/infra.md). Each send holds its connection while Resend answers, and payments need one meanwhile. Two at a time every half second are twice what four at a time every two seconds would be. If it is ever too slow, the next step is a bigger database plan.
- **Three tries for a code, not five.** Without a limit per address, five codes with five tries each would be 25 guesses in 15 minutes. With three it is 15: up to 1,440 a day, a chance of about 1 in 700 to get in. The question to the owners in the tracker has the new numbers.
- **Of two payments on pages of one order** the first that we hear of stays, whichever was made first. Both cost the same, so the buyer loses nothing. An order keeps the payment that its amounts are of (0111).
- **The library** could say more while a refund is on its way. It says "Refunded on …" from the moment that it is decided, as M2.17 built it.

## Owners

- **A daily limit on guesses?** The question in "Ask the owners" is rewritten: what a code opens now, and how likely a guess is.
- **Founders who are creators too:** a passkey session does not open their own dashboard any more, because it is no sign-in with Twitch or Google. They sign in with one of those; the browser has one session at a time.

## Notes for other tasks

- **`currentCreator` is strict now.** Use it for whatever shows or changes something of a streamer's, and `creatorBehind` only for who is there. A new page under `/dashboard` needs nothing else, and `streamer-sign-in.test.ts` asks it by itself.
- **An order can be `paid` and out of the way:** ask for `given_back_at IS NULL` wherever "they have bought it" is meant. `orders_one_open_per_buyer_and_game` does so.
- **An order can be paid and have no licence:** the later one of two payments, once the earlier has taken the licence over. `followOrder` gives it none again.
- **What remains of finding 0:** whoever reads a mailbox can still make a Google account with that address and sign in with Google, since one address is one account (Creator Terms 4.4). Against that stand the notice about a new way of signing in, and the 30 days for bank details (16.9).
- **The header** still says "Dashboard" to a streamer who came by code. It leads to the line on `/join`.
- **Tracker line on M3a.21** ("the message `receipt:<order_id>` has `sent_at`"): any receipt of the order counts now.
