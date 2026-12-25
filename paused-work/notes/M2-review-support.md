## Verified

- **0, an objection on the form did not stop "End it now":** what somebody writes to a person at any place since we told them now counts for their case (`LicenceCase.elsewhere`), whatever they pick on the form. While some of it waits for an answer the licence does not end (`waits_elsewhere`), and once they have written they get our reasons. The case's item, the page of the person and the item of what they wrote lead to each other. An email without our number counts too, also a streamer's, which goes into the support inbox while a case of theirs is open.
- **2, a closed streamer's answer about money was filed unread:** the address of a closed account stays only while something is on its way to its owner, so whatever comes from there goes before a founder, whatever the model makes of it, with what we still owe them and what became of the last payout (`kept-accounts.ts`). The founder can answer a streamer from the queue. Deleted buyers who wait for a refund are covered too (review 1, number 4, needs only its part in `unsettled`).
- **2, found with it:** the nightly job deleted such a reply 25 days after the closing, read or not. It stays now until somebody has dealt with it, and 25 days more (migration `0245_review_support`).
- **3, `{{pending_total}}` told of the only recruit's sales:** the figures of an answer come from `shownBalances`, as the streamer's own pages do.
- **7, nobody could be paused who had stopped our mail:** a stop on our mail keeps no founder from pausing, keeping, ending, giving up or giving back. What we wrote stays in the conversation, the send job gives the email up, and each dialog says so before. A licence that was never announced to them cannot end by it: only a plan to end one without a pause is still refused.
- **8, a mailing list's header made a buyer's answer a program's:** it does so only for somebody whom neither the replies nor support know.
- **8, found with it:** an email that names a conversation with support, but comes from another address or fails its check, was filed unread as advertising when the model called it "other". It goes before a founder now.
- **11, the data file without support:** it has every conversation with support, the assistant's answers included, and the cases about licences (`supportConversations`, `licenceCaseRecords`; M2.32 can use both for buyers).
- **Tests:** each fix has at least one that fails without it: domain `replies`, db `licence-cases`, `kept-accounts` (new), `replies`, `support`, `ledger-figures`, `account-export`, worker `reply-classify`, web `licences`.

## Deviations

- **Everything they wrote since counts for a case**, not only what is about that copy or about no game: people pick the wrong game. At worst a founder answers something else first, or writes one sentence of reasons more.
- **After a report of spam or a bounce the emails about a licence are not sent** (Privacy Policy 17.5 promises that), but the decision holds.

## Owners

Nothing.

## Files outside my own area

`packages/db/src/closing.ts` (which replies the nightly job deletes), `packages/db/src/ledger.ts` and `shown-money.ts` (the figures of an answer moved from one to the other), `docs/db.md`.
