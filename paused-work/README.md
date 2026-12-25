# Paused work

A copy of the work that was under way when the build was paused on 2026-12-25 at 12:17 UTC. Nothing here is ready to be merged as it is. The build itself is on `claude/wonderful-gates-mzp4sc`, at `cb32565` when this was made, with 198 of 289 tasks ticked.

This commit joins every line of work, so each can be read and picked up by its own commit. The files beside this folder are those of the first line, the next batch. The backup from the pause earlier the same day is this commit's first parent. Everything in it is finished or replaced by now.

| Line of work | Commit | How far it is |
| --- | --- | --- |
| The next batch | `de663b6` | 205 tasks ticked. New since the build branch: the overlay with its alerts, its tools in the dashboard and its load test (M4.3a, M4.3b, M4.4, M4.5), the badge settings (M4.12), the panel art (M4.13) and the simulated month (M2.36). It also repairs the two test files that fail on the build branch (`97d95e1` and `1ccacbb`). The tasks pass their own tests. The whole suite has not run on them together, nor lint and types. |
| Trial merge | `08aa1c8` | The next batch with the bank details and all review fixes but the founder console's, conflicts settled. Its whole test run was stopped midway. These files failed until then: the game's conformance and `mistakes` tests, `payout-details`, `payout-batches`, `shown-money`, `account-cases` and `forgetting-buyers`. Some of that comes from migration `0240`, which had left out the hold reason `details_check`: the last commit repairs it and has not been tested. |
| Bank details (M2b.2 to M2b.4) | `c9bb84e` | Written, with the findings of two reviews worked in. Its test files have not run on this state, and one of its six browser checks was failing. Not ready for use. |
| Review of the ledger | `ed5d255` | Written, tests not run yet. |
| Review of refunds and disputes | `41479d1` | Written, tests not run yet. `dcd070f` is the same without two lines of an email check. |
| Review of the checkout | `f12467d` | `8cefa8e` and the two before it: all six findings written, tests not run yet, to become two commits. On top of it the design pass of the buyer's pages (M2.39), just begun. |
| Review of support and replies | `0307740` | Six findings written, to become one commit on top of `cae908e`. |
| Review of accounts, replies and waves | `fbcf04a` | Two commits on top of the trial merge, tests not run on it yet. |
| Review of streams and videos | `8b54b47` | One commit on the next batch. The replay of YouTube's events has to run once more. `302c3f9` is the same on the trial merge, with one comment more. |
| Review of the game's side | `e1f3dcd` | Written, to become three commits: releases, licences, playtime. |
| Review of the dashboard's figures and the Cookie Notice | `f8c9978` | Written, to become two commits: `f934f55` and `582483e`, with a rest in `a96df15`. Its browser checks have not run to the end. `69e7c7a` is the same code. |
| Design pass of the live tools (M4.17) | `0449494` | Begun. |
| Large simulation and load tests | `695a2fc` | LG.3 written, its long run stopped on day 10 of 66. An index for a buyer's orders, which that run showed to be missing. LG.2 written, not run yet. `6e66a7a` is an older state. |
| Pictures | `87ecb8c` | New pictures of the library, the refund steps, the account page, the assistant and part of the dashboard. |
| Older states | `6bbadcd`, `858e418` | M2.32, M2.34, M2.35 and LG.1 as they were handed over. All of it is on the build branch or the next batch, but for one change to a check that is no longer needed. |

## What is left

- **Tasks that need nothing from the owners:** M2b.2, M2b.3, M2b.4, M2.39, M4.17, LG.1 (run `pnpm at:report --require 1-12,15,20-48 --out docs/acceptance-report.md`), LG.2 and LG.3.
- **The review entries** of M1b, M3a and M2 in `docs/PROGRESS.md`, from the notes here.
- **Two independent reviews to run again,** since both were stopped midway: the second half of selling with the payout batches, and the live-stream tools.
- **Pictures** that are missing or out of date, and the browser checks of the pages that came since the build branch.

`notes/` has what was verified, what deviates from the plan and what the owners decide, one file for each task or review that is not in `docs/PROGRESS.md` yet. A word between `@` signs in them is a result that was still to come.
