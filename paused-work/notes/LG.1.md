# LG.1 Acceptance report

## Verified

- **`pnpm at:report --require 1-12,15,20-48 --out docs/acceptance-report.md`** (`tools/at-report`) runs the suite, prints what it printed before, and writes the page: the commit that is checked out (and "with changes that were not committed" if there are any), how many passed, failed or have no test, whether the required ones all passed, and a line for each number: what plan section 16 says in its own words, the files whose tests carry it (with how many, if several), and Passed, **Failed** or No test.
- **The same run on another machine or day gives the same page**: no times, no folder of the machine, the files in one order. Prettier leaves the page alone (`.prettierignore`).
- **`--from <vitest json>`** makes the page of a run that is over, so the suite need not run twice. It names the commit that is checked out at that moment.
- **Tests**: `tools/at-report` 8 (the page word for word, another machine and order, the plan's 48 statements, the command line).

Not done: the run itself, which waits for the merged branch, and its page.

## Deviations

None.

## Owners

Nothing.
