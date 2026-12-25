# M1b review: accounts, and replies and waves

Two commits on `@@BASE@@` (`stream/try7`; I hand them over as the local ref `refs/backup/founder-review`): `@@ONE@@` (accounts: `ms-findings/review-4.md`, with numbers 6 and 9 of `m2-findings/review-1.md`) and `@@TWO@@` (replies, waves and playtest emails: `ms-findings/review-3.md`). One migration, `0260_leaving_and_back`: it was 0215, but `0245_review_support` replaces `forget_closed_creator` as well, so mine comes after it and holds both changes.

## Verified

### Accounts (review-4)

- **0, closing freezes all of an inviter's money.** Fixed by the ledger review's wider rule: nothing that is held holds up the rest of a closed account's last payout (Creator Terms 30.5 (a)). Mine is one more test: a share that passes the check later gets a payout of its own.
- **1, a forwarded invitation mixes two people.** Fixed: a letter is a streamer's only from the mailbox of their account (`accountAt`, `senderOf`), and stays the lead's else, with no earnings beside it. The export has the record from the form, its emails and letters only where that address is the account's own; else it says that our invitation to another address led here. The link stays for the funnel, and a "stop" still covers both (a wrong stop costs one email).
- **2, another spelling of an address opens that person's account.** Fixed, but not by refusing (owner: nothing may stall a sign-up): Twitch and Google open an account by its address only where both spellings are surely one mailbox (`sameMailbox`: written the same, or at Gmail, Outlook, iCloud, Proton or Fastmail, which ignore tags). Anybody else gets an account of their own. `users.email_normalized` then has one of the two with its tag, and different buyers are still counted by the simplified address, so nobody gains by it at the first payout, the launch boost or the perks. Support, a pause of emails and the closed accounts whose address we keep know both forms (`accountKeys`).
- **3, leaving and coming back wipes a warning, an announced closing or a confirmed review.** Fixed: a case that ended because its owner closed the account is open again when they return, with the days from our first notice. The notices keep when their email went (`account_notices.emailed_at`, `undelivered`), since its record goes with the account; that also lets a referral be voided after the inviter has left. One that ended because we closed the account stays ended.
- **4, the export tells when an invited streamer became active.** Fixed: `referral.*` is left out of the milestones.
- **5, after coming back a streamer's own card is not known.** Fixed in all four places, by every account that a streamer has had: own purchases at the payment and later, and the identity check by `accountsOfCreators`; free copies by the game review's two separate lookups (`hasCopy`), which stay fast with many creators.
- **6, one sign-in stops the last payout for 90 days.** Fixed: until they agree to the terms again they count as gone for payouts (`hasLeft`).
- **7, a refund after the last payout is taken from who comes back.** Left as it is: T23 is the owners' rule (commission that was paid is recovered from later earnings). Creator Terms 30.6 say so now, and a test holds it. See Owners.
- **8, who deleted their account is invited again by the next import.** Fixed: a keyed hash of the simplified address stays for 12 months (`left_leads`, key `ACCOUNT_HASH_KEYS`). No key is in the database, so the closing writes the address down and the worker hashes it within the hour (`left-leads`). The import says "Was a creator, and deleted their account".
- **9, the export has no commission, payouts or invited count.** Fixed: sales, boosts and what was taken back (by the day, as the dashboard has it), payouts, what the invited streamers brought together and how many they are, all as the dashboard shows it (`shown-money.ts`), and nothing of a buyer.
- **m2 review 6, coming back undoes a founder's pause of a free copy.** Fixed for creator and playtest copies: one that a founder paused or ended does not come back by itself.
- **m2 review 9, Settings tells an inviter that their recruit has a checkout.** Fixed: the dialog says it as a condition, "If there's money to settle, we keep your email address until that's done", whether there is any or not. The bank details had the same leak and take `owed` from what the streamer is shown by now.

### Replies, waves and playtest emails (review-3)

- **0, `lead_waves` off does not stop queued playtest emails.** Fixed for playtest and launch emails: the send job asks the switch itself (`leadMailRuns`). One that never left is cancelled and queued again once the switch is on. The switch's text names both.
- **1, a done wave over its complaint limit still gets E3.** Fixed: a wave pauses itself while any of its leads may still get E3, and the console offers Pause on such a wave.
- **2, the 20 replies a day count a spelling.** Fixed: they count the person, and what may be forged in their name is counted apart from what is surely theirs.
- **3, a sign-in email after "I don't stream".** Fixed: a reply that closed the lead later wins over an earlier one that still waits.
- **4, a bounced invitation counts as heard.** Fixed: it does not, and goes again once mail reaches them, at a new address or at the same one.
- **5, the invitation goes twice after a suspension.** Fixed: what somebody was told counts for each person and playtest, not for each copy.
- **6, the item for Resend's list names the wrong spelling.** Fixed: it names the address as we write it, and the one they wrote from beside it.
- **7, a reply from before the complaint lifts the block.** Fixed: only what reached us after the block does.

**Tests:** @@TESTS@@

## Deviations

Clauses that changed, old and new:

- **Creator Terms 30.6.** Old: "If a sale is refunded after your final payout, that is our cost." New: "If a sale is refunded after your final payout, that is our cost. If you come back (clause 30.7), it comes off what you earn after that, as clause 17.5 says."
- **Creator Terms 17.6**, at the end, new: "If you come back later, it comes off what you earn then (clause 30.7)." The summaries (Schedule 2) say nothing of either.
- **Creator Terms 27.2** has a new row, for the money stream's hold `refund_pending`: "A payment is being refunded in full, and the money is still on its way | The money from that sale | When the Buyer has the money and your Commission is reversed (clause 12.1), or when the refund fails. This is automatic".
- **Creator Terms 30.7**, after "Your launch boosts go on where they stopped (clause 10.8).", new: "So do a warning, an announced closing and a review (section 27), and their days count from our first notice."
- **Buyer Terms 4.5**, at the end, new: "There is one exception. If you sign in with Twitch or Google, and the address there has a tag that your account's address does not have, we open that account only where we know that your email provider ignores tags. At other providers the two can be two people's mailboxes, so you get an account of your own."
- **Privacy Policy 10.9**, new: "If you joined from our form (section 6) and delete your account, we keep a keyed hash of your simplified address for 12 months. The form's file still has your row, and this is how a later copy of that file does not bring you in again." The table in 23.2 names it under "Kept" for a Creator.

- **The address of an inviter who left** stays as long as one of their shares waits for the check, since money is then still waiting for them (Privacy Policy 23.1). That can be for good; it belongs to the open question O9.

## Owners

- **A refund after somebody's last payout** (Creator Terms 30.6): it comes off what they earn if they come back, as T23 says. If it should be our cost for good, say so.
- **A share whose check can never pass** (O9): what becomes of it once the inviter has left.

## For later tasks

- **`buyer-export.ts`** can take `dollars` from `export-money.ts`.
