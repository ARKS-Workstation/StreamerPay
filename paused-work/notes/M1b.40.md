## Verified

Commit `@@HASH@@` on `stream/founder`, on top of M1b.38b. `Ctrl+K` or `Cmd+K` opens a command palette on every page of the console, and single keys go to a section, move through a list and focus its search.

- **The palette** (`CommandPalette` in `@sp/ui`, on cmdk 1.1.1, which is new in the lockfile): 640 px wide, the arrows move, Enter opens, Esc closes, and the keyboard goes back to where it was. It finds the console's pages at once, and creators, leads, orders and payout batches as the server answers. An order is found by its ID or the first 8 digits of it, a batch by its month ("2027-02", "february"). It asks 200 ms after the last letter, and an answer for letters that are not there any more is dropped.
- **The search** is `POST /console/api/search`, so no address stands in a link, a history or a log. Founders only, five of each kind, and it changes nothing. `findOrders` and `findBatches` are in `packages/db/src/console-search.ts`; creators and leads use the searches of their lists.
- **The keys** (design 8.2): `g` with q, l, c, r, d, p, m, k or a; `/`, `j`, `k`, `Enter`, `x`, `Esc` and `?`. One list, `CONSOLE_CONTROLS`, feeds the sheet that `?` opens. What listens is shared with the dashboard now (`chrome/shortcut-keys.ts`, moved from `dashboard-ui/keys.ts`): never while typing, in a dialog, or with Ctrl, Alt or Cmd held.
- **No key changes anything.** A test reads every file of the console for controls with a key and compares them with a written list: `/`, `?`, `Esc` in the queue, and the palette's own. A new one fails the test until somebody weighs it against the list of design 8.2.
- **They can be switched off** (WCAG 2.1.4) on `/console/account`, for one founder on every device (`founders.shortcuts`, migration `0105_founder_shortcuts`). The palette works either way.
- **Tests:** ui `command-palette` 4, `field`; db `console-search` 4, `console`; web `console-search` 6, `shortcuts` 4. @@CHECKS@@
- **Browser:** @@BROWSER@@

**Meeting points in the merge**
- `CONSOLE_PAGES` in `chrome/nav.ts` needs `{ href: '/console/messages/terms', … }`: the test "knows every page of the console" says so, and for every page that a task adds.
- `lib/paths.ts`: `personPath` is the same line as on your branch.
- An order opens the page of its buyer (`/console/messages/people/<id>`) and a batch `/console/payouts/<month>`. Both pages exist on your branches only.
- **Every picture of a console page changes**: the top bar has a search button and a keyboard button now. This commit has only its own three. Whoever merges last takes the others again, once.

## Deviations

- **The switch is on the founder's own account page, not in Settings.** Design 7.3 makes the console's Settings a read-only table of our terms.
- **It is not in the audit log.** It is a founder's own keyboard.
- **`Esc` also leads back from an open queue item** to its row, or on a phone to the list. On other pages it only closes what is open.
- **On a phone `j` and `k` open the next item at once**, because the open item has taken the place of the list.
- **The palette lists the pages under a section too** (reported pages, free copies, the answer bank), not only the sections of 8.2.

## Owners

Nothing.

## For later tasks

- **M1b.40, after the merge**: a group "Other people" (sign-ups for launch emails, and accounts that are no creator's) from `findPeople` of M1b.39. I add it once my branch stands on yours.
- **Every new console page**: one line in `CONSOLE_PAGES`; and in a list, `data-list-row` on its rows if it is not a `DataTable`.
