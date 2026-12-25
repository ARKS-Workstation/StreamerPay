## Verified

- **One job opens bank details, and nothing else does** (`payout-export`, `packages/db/src/payout-export.ts`). It runs once a batch is approved, writes the file, stores its keyed hash, moves every payout to exported (their lines read "In payout") and writes the audit row, all in one transaction or not at all.
- **What stands in the way is on the batch in words** ("The bank details of maya can’t be opened."), never an account number, and a founder tries again from the console. A failure that could pass by itself is tried twice more first.
- **A founder downloads the file once**, with their passkey, from `/console/payouts`; it is gone here after that, or after an hour. It can be made again until the bank has made one of its transfers, and then no more.
- **Nobody is paid twice by a second file.** An independent review found ways to that, all closed now: a job that the queue runs once more makes none (a file is made only while a founder waits for one); the page says who downloaded a file and when, and what another one would do; and a founder whose page is older than that download can neither have another made, nor download one, nor take somebody out of the batch.
- **Money on hold does not leave.** A hold that comes after the approval, on a streamer's payouts or on one of the sales, stops the file and its download until they are taken out or the hold ends. Taking somebody out before anybody has the file makes a new one for the others by itself.
- **No row is ever negative**, or zero, or without a name or an account: a property test over 500 random batches, and the database refuses a payout of nothing or less.
- **Tests:** `payout-export.test.ts` (25), `bank-file.test.ts`, the worker's `payouts.test.ts`, the routes' `payouts.test.ts` and the browser's `console-payouts.e2e.ts`.

## Deviations

- **A file made again leaves out whoever was taken out of the batch meanwhile**, so its hash changes. The batch keeps the newest, and the audit log every one.
- **More takes the passkey than design 8.2 lists** (approving and marking paid): the download, another file, a failed transfer, and letting a first payout go. Each can send money, or send it once more. So do a new passkey of a signed-in founder and a recovery link for another owner (M0.24), which let somebody with nothing but a stolen session stay for good.

## Owners

Nothing.
