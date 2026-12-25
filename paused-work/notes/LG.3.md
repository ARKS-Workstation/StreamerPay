# LG.3 Simulated Q2 month

## Verified

Commit `@HASH@`, on top of M2.36. `pnpm sim:month --volume 15000 --fixtures` runs a month at the volume of Q2 and counts what comes to the founders, by kind and week (`tools/sim/src/queue-weeks.ts`). From 1,000 sales on the command ends with 1 when that is more than 40 items a week (plan 15, P36), or when anything is unmatched.

- **Every kind counts** that the console knows (`QUEUE_KINDS`), also those that brought nothing, and what the queue's own rules decided counts too, since a founder may look at it before.
- **Replies and support are in it** (`letters.ts`): each week 200 leads get our emails, and some answer in the days after with one of the labelled replies of `tools/eval-replies`. The worker's own `reply-intake`, `reply-classify`, `reply-draft`, `reply-actions` and `reply-checks` do the rest, with the answers that were recorded for Claude; nothing is asked of the API. Some buyers write to support, as whoever the assistant could not help (`sendSupportRequest`).
- **The rates are constants** (`rates.ts`), each with its place in the plan or marked as a guess, and none is bent to make a month fit. The plan names few: it says from which refund rate (15%) and dispute rate (1%) on a code is suspicious (P28), and an ordinary month is taken to be at a third of both.
- **The long run**, with every real handler of M2.36: @RUN@

@TABLE@

- **What the jobs took at that volume** (one run each, on this busy machine): @JOBS@
- **Tests:** `tools/sim` 17: the table has a row for every kind, its weeks add up, support items are those that somebody wrote, each reply of a lead is settled and none waits, and everything of M2.36.

## Deviations

- **A fifth week has two days.** "A week" in the table is the month's total over 30 days, times 7. The most that came in one week is named beside it.
- **Items that come after the month count into it**, for they came from its sales.

## Owners

@OWNERS@

## For later tasks

- **After the first real weeks:** put the real rates into `tools/sim/src/rates.ts` and run it again.
- **M3, M4:** a new kind of queue item shows as a row of zeros until its job is in `World.startJobs`.
