# M2b.3 Sanctions screening and blocked countries

## Verified

- **Nothing is taken for a country that we may not pay to** (`NO_PAYOUT_COUNTRIES` in `@sp/config`), neither where somebody lives nor where the account is. The form says "We can't send payouts to this country yet." If a country joins the list later, nobody there is drafted any more, the export stops before an account there and says which of the two it is, and Settings and the notice about a failed payout say that the money stays on record until the law lets us pay it (Creator Terms 3.6).
- **Every new name is checked** through `PayeeScreener` (`@sp/domain`), the first one while its link still waits. `listScreener` compares it with `SANCTIONED_NAMES`, whatever the order of the words, their accents or punctuation, one letter more, less or other, and without the signs that nobody sees. No match, and they can be paid at once. A name in other letters than Latin ones is for a founder to look at, since the lists have none.
- **A match, a name in other letters, or no list yet opens a `payee_check`** in the founder queue with the name, the country, the details before and after it, since when they count, who else gave the same account, and what was found. Nobody is paid before a founder has cleared that version, with their passkey, and nobody comes free by giving another name while a match is open. The payouts page says how many streamers wait, a draft says how many could be paid by now who are not in it, and the founders are alerted while a draft stands and names wait. A name with a typing mistake that was put right keeps nobody waiting.
- **A hold stays until a founder ends it.** A founder who cannot rule a match out holds the payouts (`sanctions_match`); the streamer hears that their payouts are on hold, once (16.5). There is one hold and one item for each streamer and reason, however many names it was placed for. The item says when, for which names and why, and ends all of it with a reason and a passkey: every name that has no open item of its own counts as checked. Another name or another check ends nothing.
- **Birth dates and papers stay out of the log:** where a founder writes how they decided, the field asks for that and not for what they saw, since it is kept for good.
- **Tests:** `payee-screening.test.ts`, db `payout-details.test.ts`, `payout-batches.test.ts`, `payout-export.test.ts`, `payout-watch.test.ts` and `founder-queue.test.ts`, web `queue.test.ts`.

## Deviations

- **There is no list yet**, so every new payee waits for a founder who looks the name up by hand. That is safe, and it is work: about a minute each.

## Owners

- The list of names to screen against and how often, which the bank says with O8. `SANCTIONED_NAMES` (`packages/config/src/screening.ts`) is empty until then.
- The countries that we may not pay to are a proposal for the lawyer and the bank: Belarus, Cuba, Iran, North Korea, Russia and Syria (`packages/config/src/payout-countries.ts`).

## Notes for other tasks

- M2b.10: once the bank says how it wants names screened, that is one more `PayeeScreener`, and whether names are checked again before each batch is decided there.
