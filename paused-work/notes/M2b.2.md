# M2b.2 Payout profile

## Verified

- **`/dashboard/settings/payout-details`** asks for a legal name, a country and the account in the form that is used there (IBAN, US routing and account number, otherwise SWIFT code and account number), each checked as they leave it and put right as they type. Settings has the part "Payout details" with the end of the account (`•••• 7466`) and the initials of the name. Both are there only once they can see that they have earned something (T27): an inviter learns nothing here of what the only streamer they invited sells before the month's batch (36.18). Streamer-safe mode takes them off the screen and out of the page's source; what somebody had typed is there again when it goes off.
- **The first details count once their streamer opens the link that we email to them**, or 7 days after that email went out, whichever comes first. Whoever has only the Twitch or Google account is never paid the next morning, and nobody waits who opens the link. If the email bounces or could not go, the payouts are on hold until a founder knows whose details they are, with an urgent item in the queue.
- **Whatever a thief has to do first is seen** (`aboutToWatch`): another Twitch or Google account that gets in by its address, a new address, coming back to a closed account, or having us change how they sign in. New bank details after any of it go to the founders, one item for each version with every reason, and hold the next payout for 7 days even if they are the first and somebody opened the link. A new sign-in counts for 30 days, the rare ones until the next details, however long that takes.
- **Another Twitch or Google account that signs in** is told by email and on the dashboard, once in 30 days for each. That includes one that has a closed account of its own, and the notice says how to have that one back.
- **One account of several streamers** opens one item for each after the first and holds nothing. What the referral check holds (12.3) is apart from it.
- **One account is given in one way.** An account in a country with IBANs is taken only as an IBAN, of the length that its country gives one, one in the US only with its routing number, and one in Mexico only as a CLABE. Where banks do not all give an IBAN (El Salvador, Honduras, Mongolia, Nicaragua, Yemen), a SWIFT code and number will do too. Digits of every script are read as digits. The end that people see is the part that tells accounts apart: in Hungary not the padding zeros.
- **Sealed.** The details are sealed under a key version (AES-256-GCM) for their streamer and version and open nowhere else; the end of the number is sealed by itself (`ending_encrypted`), never more than half of a short one, so the dashboard shows it while `payout-export` stays the only code that opens the rest. Nothing that was typed is in an answer, a log or an error, and the audit log has the version and not the country. The whole name is on no page but the one behind the link, for the new details alone.
- **Nobody can use up somebody else's tries.** Emails are limited to 5 a day for each sign-in and 30 for the account, and every try to 20 a day for the sign-in; past the limit of the account the page says what to do if somebody else is in it.
- **The page says how things stand:** what an unconfirmed account waits for, from which day new details are paid to and on which day the next batch is prepared, a payout that is on its way to another account, a hold of the founders beside what the bank said, a country that we may not pay to. Before somebody closes their account they read what stands in the way of the last payout, only if their Money page has something that no payout has taken along yet (Creator Terms 30.5 (d)).
- **Two independent reviews** of M2b.2 to M2b.4: the 31 faults of the first and the 40 findings that the second confirmed are fixed. It refuted one of its own: a founder's stop on somebody's emails cannot be made anywhere yet, so nobody is sent to a setting that does not exist. Whoever gives founders that button has to give the refusal its own words, with the way to the contact page.
- **Tests:** db `payout-details.test.ts`, `sign-in.test.ts`, `creator-access.test.ts`, `close-account.test.ts`, `payout-batches.test.ts` and `referral-checks.test.ts`, web `payout-details.test.ts` and `sign-in.test.ts`, domain `bank-fields.test.ts`, `payouts.test.ts` and `payee-screening.test.ts`, emails `account-security.test.tsx`, `account-notices.test.ts` and `notices.test.ts`, and the browser's `payout-details.e2e.ts` (6).

## Deviations

- **The form has a page of its own**, linked from the part in Settings (design 7.3 has it in Settings). It begins with a sign-in, ends with an email, and is where "Add bank details" leads.
- **The first details need a fresh sign-in and the link as well**, not only a change (7.4, P10), and without the link they wait 7 days (clause 16.9 in the draft of the Creator Terms).
- **Settings shows "M••• L•••" and no country**, and the form begins with the country alone. Many streamers are known by their channel, and whoever got into the Twitch or Google account would read who they are.
- **Nothing is taken while our emails do not reach them:** the page sends them to give another address first.

## Owners

- The countries where a bank account does not always have an IBAN are our best knowledge, for the bank to confirm with O8 (`IBAN_NOT_ALWAYS` in `packages/config/src/payout-countries.ts`).

## For later tasks

- **The email "bank details needed"** (M2.23, `withoutBankDetails` in `packages/db/src/money-notices.ts`) goes out with the first line on somebody's account, also when that is a share in a sale of the only streamer they invited. Creator Terms 36.18 keeps that from them until the month's batch: `hasShownMoney` (`packages/db/src/shown-money.ts`) is the question to ask there.
- The streamer's page in the console shows when a Twitch or Google account last signed in, and not since when it can. That would help a founder after a takeover.
- An IBAN that a bank prints with letters of another alphabet that look like Latin ones is refused as not an IBAN.
- One account given in two ways that differ at the end of the number is found only for Mexico and New Zealand. Another country with two such forms needs its line in `accountNumberIn`.
