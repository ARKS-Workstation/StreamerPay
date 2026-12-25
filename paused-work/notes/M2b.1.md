## Verified

- **`PayoutProvider` in `@sp/domain`** (`submitBatch`, `getStatus`, `cancel`), as §7.5 has it, plus a name that the ledger records and never reads. `ManualBankFile` is the one that there is: it writes the file through a formatter chosen by its name (`BANK_FILE_FORMATS`, `csv-1` until the bank's own is known, O8), keeps it sealed for an hour at most, and says of each transfer what the founders have marked.
- **Nothing after it knows who paid.** A test runs a whole batch through a made-up payout company and through our own bank: the same ledger lines, the same emails, the same states.
- **The hand-over can be repeated.** Asked twice for the same batch, a provider gives the same reference; the bank file is byte for byte the same.
- **A name cannot forge a transfer.** Semicolons, tabs and line breaks are taken out of what a payee typed, because a spreadsheet can split at them, and nothing begins like a formula.

## Deviations

- **The bank file waits, sealed, for up to an hour.** §7.2 has only its SHA-256 stored. A founder has to be able to fetch the file from the console, so it is kept encrypted until it is downloaded once, an hour at most.
- **What stays of a file is a keyed hash, not its plain SHA-256.** Everything but the account number of a batch with one transfer is on the founders' page, so a plain hash could be tried against every number there is. §4 allows account numbers only as keyed hashes.

## Owners

Nothing.

## Notes for other tasks

- M2b.10: the bank's format is one more entry in `BANK_FILE_FORMATS` (`packages/domain/src/bank-file.ts`), with the name that new batches then get.
- M5.1: a payout company is one more `PayoutProvider`; `payout-watch` already asks it every five minutes what became of each transfer (`takeProviderStatuses`).
