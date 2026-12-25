## Verified

- **`/dashboard/settings/payout-details`** asks for a legal name, a country and the account in the form that is used there (IBAN, US routing and account number, otherwise SWIFT code and account number), each checked as they leave it and put right as they type. Settings has the part "Payout details" with the masked account (`•••• 7466`). Both are there only once something was earned (T27), and streamer-safe mode takes them off the screen and out of the page's source.
- **One account is given in one way.** An account in a country with IBANs is taken only as an IBAN and one in the US only with its routing number, so two streamers with the same account have the same `account_hmac` and the referral check finds them (12.3).
- **Sealed.** The details are sealed under a key version (AES-256-GCM) for their streamer and version and open nowhere else; the end of the number is sealed by itself (`ending_encrypted`), so the dashboard shows it while `payout-export` stays the only code that opens the rest. Nothing that was typed is in an answer, a log or an error.
- **Somebody with money and no account** is asked to add one before they close theirs (Creator Terms 30.5 (d)).
- **Tests:** `payout-details.test.ts` in db (16) and web (21), `bank-fields.test.ts`, and the browser's `payout-details.e2e.ts` (5).

## Deviations

- **The form has a page of its own**, linked from the part in Settings (design 7.3 has it in Settings). It begins with a sign-in, ends with an email, and is where "Add bank details" leads.
- **The first details need a fresh sign-in as well**, not only a change (7.4). They count at once, so whoever finds a session open could otherwise have the first payout sent to themselves.

## Owners

Nothing.
