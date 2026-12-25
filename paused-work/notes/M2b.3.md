## Verified

- **Nothing is taken for a country that we may not pay to** (`NO_PAYOUT_COUNTRIES` in `@sp/config`), neither where somebody lives nor where the account is. The form says "We can't send payouts to this country yet." If a country joins the list later, nobody there is drafted any more, the export stops before an account there, and Settings says that their money stays on record until the law lets us pay it (Creator Terms 3.6).
- **Every new name is checked** through `PayeeScreener` (`@sp/domain`). `listScreener` compares it with `SANCTIONED_NAMES`, whatever the order of the words, their accents or punctuation. No match, and they can be paid at once.
- **A match, or no list yet, opens a `payee_check`** in the founder queue with the name, the country and what was found, and nobody is paid before a founder has cleared it. A founder who cannot rule it out holds the payouts (`sanctions_match`); the streamer hears that their payouts are on hold, once (16.5). The payouts page says how many names wait.
- **Tests:** `payee-screening.test.ts`, db `payout-details.test.ts`, `payout-export.test.ts`, `founder-queue.test.ts`.

## Deviations

- **There is no list yet**, so every new payee waits for a founder who looks the name up by hand. That is safe, and it is work: about a minute each.

## Owners

- The list of names to screen against and how often, which the bank says with O8. `SANCTIONED_NAMES` (`packages/config/src/screening.ts`) is empty until then.
- The countries that we may not pay to are a proposal for the lawyer and the bank: Belarus, Cuba, Iran, North Korea, Russia and Syria (`packages/config/src/payout-countries.ts`).

## Notes for other tasks

- M2b.10: once the bank says how it wants names screened, that is one more `PayeeScreener`, and whether names are checked again before each batch is decided there.
