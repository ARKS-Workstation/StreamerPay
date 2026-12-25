## Verified

- **`/console/releases`** has two tables. "What players have" shows one release for each game, system and channel: since when, until which day its manifest is good, and why it should be signed again (it expired, it ends within 30 days, a former key signed it). "Registered releases" shows every build that `release-cli` registered: whether its file was checked, is being checked, is missing or is another one, and whether players have it, had it, never will, or could.
- **Publishing** goes through a dialog. It says what happens to the players ("is offered this build in place of 1.3.0", "is asked to go back"), and shows what they will read, the size, the oldest version that still plays, the day the manifest expires and the hash. A reason is needed. The audit entry `release.publish` says what players had and what they have now.
- **Refused, each with its reason,** on the page and by the route: an expired manifest, a former key, a row that none of our keys signed, a file that is unchecked, missing or another one, a version that players know with another build, and a release that a later one passed. If players got another release while the page was open, the route refuses too, so of two founders at once only one replaces what they saw.
- **"Mark required" and "roll back"** are the button "Change" beside what players have. It gives the `release-cli` command, ready to copy, for "have everyone update", "another year" and "go back to" one of the last 20 versions. The release that comes of it is published like any other. `release-cli renew` is new.
- **Tests:** `packages/db/src/releases.test.ts` (21) and `release-checks.test.ts` (11), `packages/domain/src/releases.test.ts` (7), `apps/web/releases.test.ts` (27: each command of the page is run by the real `release-cli`, also after a key rotation), `apps/web/release-view.test.ts` (7), `tools/release-cli` (21). I broke 82 lines on purpose. All are noticed; three only after I had extended the tests of the list. Typecheck and lint of the touched packages and their importers are clean, and the secret scan finds nothing.
- **Browser:** @@BROWSER@@

## Deviations

- **The console cannot make a release required or roll back by itself.** Both are part of the manifest that the offline release key signs (plan 8.4), and that key is on no server. I did not add a flag that is not signed: whoever got into the console or the database could then force players to a build. So the page gives the command, and publishes the result.
- **A former release key stays in the list for good.** `docs/key-ceremony.md` said to drop it after a rotation. `release-cli` checks the older releases with it before it signs a new one, so every later publish would have failed. A former licence key is still dropped after 30 days.
- **"Ends soon" comes 30 days before a manifest expires** (`MANIFEST_RENEW_DAYS`). The plan names no time.
- **`E2E_RELEASE_KEYS`** gives the browser tests' server its own public keys, made up for each run. It counts only when `APP_ENV` is `development` or `test`.

## Owners

- Nothing new. No release can be registered before the key ceremony (M3a.4).

## For later tasks

- **Nobody is told when a manifest is about to expire.** The page only shows it. A channel without a new release for a year offers nobody a build after that. An alert 30 days ahead would fit the release check of the worker.
- **`apps/web/e2e/support/pages.ts`** has a `closePage(page, state)` now, which takes away what a state had to itself. New states with data of their own go there.
