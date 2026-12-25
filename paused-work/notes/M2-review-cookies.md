## Verified

Commit `@@COOKIES@@` on `stream/nudges`: the whole site against the Cookie and Device Notice (`content/legal/cookies.md`) and its memo (`docs/legal/cookie-and-device-id-decision.md`).

**Cookies.** The code sets seven, the seven of the notice's table 3.1, each for the time it says there:

| Cookie                  | Set by                                                       | Lasts                          |
| ----------------------- | ------------------------------------------------------------ | ------------------------------ |
| `__Host-sp_session`     | Every sign-in, the console's too                             | 30 days (the console 12 hours) |
| `__Host-sp_sign_in`     | The Twitch and Google buttons                                | 10 minutes                     |
| `__Host-sp_code`        | A link with a code, or a typed one                           | Until the browser closes       |
| `__Host-sp_device`      | The dashboard, and "Continue to payment"                     | 90 days                        |
| `sp_theme`, `sp_motion` | The two settings                                             | 1 year                         |
| `tz`                    | A page that somebody opens who is signed in                  | 1 year                         |

**Storage.** Three places used it:

- **The count-up and the payout bar** kept earnings in `localStorage`. Both are gone with `@@DASH@@`.
- **The assistant (M2.29)** keeps a question that it could not take in `sessionStorage`, while somebody signs in or goes on to the support form (`help-ui/kept-text.ts`). That is worth having and stays in the one tab, so the notice was wrong and names it now (1.3, 4.1).
- Nothing uses `indexedDB`, the Cache API or a service worker. We load no script of Stripe's and no analytics, and Sentry runs on our servers only. Turnstile and Twitch's player come as section 5 says.

**What was wrong on the site, and is corrected:**

- `tz` was set on the dashboard and the console only. The notice says "when you are signed in", and the library reads the deadline of a refund by it. Buyers therefore had their dates in UTC. Every public page sets it now for whoever is signed in (`chrome/public-chrome.tsx`), and design 4.3 says so.

**What was wrong in the notice (a draft), and is corrected:**

- 1.3 and 4.1: the assistant's question, as above.
- 7.4 did not say that the overlay's page remembers something: a ticket, in its place in the page history, so that it goes on after OBS refreshes it. It is no storage and not the secret address.
- 10.2 told somebody who blocks the code cookie to type the code on the game's page. That does not help, because a typed code is kept in the same cookie. It says so for a deleted cookie only now, and that a blocked one means the full price.

**What was out of date in the memo:** R2 (the checkout sets the device cookie), R5, R7 (the sign-in form has the bot check) and R13 (minutes of play are deleted) are built. R9 and R10 are built but for the games themselves. R14 is new: the test below.

- **A test keeps it so:** `apps/web/legal.test.ts` reads our sources. It fails when the code names a cookie that 3.1 does not list or the other way round, when one lasts another time than 3.1 says, and when another page begins to use the browser's storage.
- **Tests:** @@TESTS_COOKIES@@
- **In the browser** (`visitor-cookies.e2e.ts`, now also for a creator, a buyer and a founder who are signed in): @@BROWSER_COOKIES@@

## Deviations

None.

## Owners

- **For the lawyer:** the changed sentences of the Cookie Notice: 1.3 (b), 4.1, 7.4 and the code cookie in 10.2.

## Notes for other tasks

- **M0.33, M0.34:** what stands in front of our apps at DigitalOcean could add a cookie of its own (Cloudflare's `__cf_bm`). No test of ours can see that, so `docs/infra.md` has the check: `curl -sI` on the home page has to show no `Set-Cookie`.
- **A page that wants to keep something in the browser** has to be in the notice first (its clause 12.1). The test names the file.
