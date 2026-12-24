# Decision memo: cookies, device IDs and hashes

- **For:** the owners' lawyer
- **From:** the StreamerPay build
- **Date:** 2026-12-24
- **Status:** open. Sign-ups in production wait for this decision (plan 17.2, task M1a.44)
- **Goes with:** `content/legal/cookies.md` and `content/legal/privacy.md`, both drafts

This memo is not legal advice. The legal points in it come from general knowledge. This session could not open any legal source, so every rule named here needs checking. The facts about the software come from the build plan (`docs/build-plan.md`) and the code.

## 1. The question and the recommended answer

**Question.** For each thing we store on a person's device or read from it: may we do it without asking, must we ask first, or should we stop doing it?

**Recommended answer.** No consent banner, on one condition: we first cut back the few items that are hard to defend.

1. Keep the two sign-in cookies, the Code cookie, and the theme and motion cookies.
2. Set the device ID only on a Creator's dashboard and at checkout. Do not set it when someone opens a Creator's link.
3. Set the time zone cookie only for people who are signed in.
4. Move the dashboard's "last-seen figures" from the browser to our servers.
5. Load Cloudflare's bot check only when someone starts to fill in a form.
6. Load Twitch's player only after a press on "Play stream".
7. In the Games, ask before sending a crash log, and send chapter events only from Creator copies.

If the lawyer finds that the device ID still needs consent, we recommend dropping it, not asking for it. Section 5.3 says why.

The two public drafts describe the plan as it stands today, not this recommendation. Section 9.2 has the replacement text to use if the recommendation is accepted.

## 2. Facts that matter for the answer

- The company sells PC games to buyers in many countries, the EU and the UK included (plan 6.1, 6.8).
- The company's own country is not decided in the documents. Plan 8.7 hints at a UAE company.
- The site, database and jobs run in DigitalOcean's Amsterdam region (`infra/app-spec.production.yaml`, `region: ams`).
- We expect most visitors to arrive from a stream, a chat or a video, through a link such as `/games/horror?code=MAYA`.
- There are no advertising cookies, no analytics service and no tracking pixels, on the site or in emails.
- A Creator is paid only if their Code is on the paid Order. "Cookies alone earn nothing" (plan T11).
- "Built" below means that it is in the code today. "Planned" means that the plan describes it and it is not built.

## 3. What we store on, or read from, a person's device

### 3.1 The website

| No. | Item                               | Status                                                      | Set when                                                        | Holds                                                                            | Lifetime                                                                    | Purpose                                                           | Source                                                               |
| --- | ---------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------- |
| D1  | Cookie `__Host-sp_session`         | Built                                                       | Sign-in                                                         | 32 random bytes. The server keeps only a SHA-256 of it                           | 30 days at most, 7 days without use. Founders: 12 hours and 30 minutes      | Keeps a person signed in                                          | `packages/domain/src/sessions.ts`, `packages/config/src/sessions.ts` |
| D2  | Cookie `__Host-sp_sign_in`         | Built                                                       | Press on "Sign in with Twitch" (Google to follow)               | 32 random bytes                                                                  | 10 minutes, deleted on return                                               | Stops someone from signing you in to their account                | `packages/domain/src/sign-in-state.ts`                               |
| D3  | Cookie `sp_theme`                  | Built                                                       | Only when the person picks a theme                              | `dark`, `light` or `system`                                                      | 1 year                                                                      | Remembers the choice                                              | `packages/ui/src/theme.ts`                                           |
| D4  | Cookie `sp_motion`                 | Built                                                       | Only when the person picks a motion setting                     | `system`, `reduce` or `full`                                                     | 1 year                                                                      | Remembers the choice; an accessibility setting                    | `packages/ui/src/motion/reduced-motion.ts`                           |
| D5  | Cookie `tz`                        | Built                                                       | First page load, for everyone, without a choice                 | The time zone's name, up to 64 characters                                        | 1 year                                                                      | Shows dates in local time                                         | `apps/web/app/time-zone-cookie.tsx`                                  |
| D6  | Browser storage: last-seen figures | Built as a component; used today only on a development page | When a dashboard figure shows                                   | One amount of money in cents per Creator and figure                              | No end                                                                      | Lets a number count up from its last value                        | `packages/ui/src/motion/use-count-up.tsx`, design 6.2                |
| D7  | Code cookie (no name yet)          | Planned, M1a.29b                                            | A link with a Code opens, or a Code is typed                    | The Code, its source (link or typed), and the link's tag                         | "Kept in the session" (plan 6.1). We read this as: until the browser closes | Shows and applies the 10% discount; carries the Code to the Order | Plan 6.1, 6.2, 6.3, T11                                              |
| D8  | Device ID cookie (no name yet)     | Planned, M1a.30, M1a.33, M2.9                               | A Creator's link opens, a dashboard opens, or a checkout starts | A random number                                                                  | Not decided. The drafts assume 90 days                                      | Fraud checks and activation evidence. See section 5               | Plan 10.3, 10.6, 12.3, 13, P18, P28, P30                             |
| D9  | Cloudflare Turnstile, invisible    | Server half built; form half planned (M1a.31, M2.1)         | A page with the notify-me form or the email-code form loads     | Decided by Cloudflare. Our server also sends Cloudflare the visitor's IP address | Decided by Cloudflare                                                       | Bot check                                                         | Plan 3.10, `packages/integrations/src/turnstile.ts`                  |
| D10 | Twitch player                      | Planned, M1b.42                                             | A Creator's page opens while the Creator is live                | Twitch's own cookies                                                             | Decided by Twitch                                                           | Shows the stream                                                  | Plan 9.9                                                             |

The referral code on an invite link uses no cookie of its own. It travels in the web address and in the sealed sign-in state (plan P26). It still needs D2, as every sign-in does.

### 3.2 The Games

None of this is built. It comes with M3a.

| No. | Item                                        | What happens                                                           | Lifetime                                     | Purpose                                                                                 | Source                               |
| --- | ------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------ |
| D11 | Install ID                                  | A random number is stored on the computer and sent with every call     | Until the data is deleted                    | Limit of 3 devices; ties the licence to one installation                                | Plan 8.1, 8.3, P11                   |
| D12 | Licence token and refresh token             | Stored in the system's protected storage, or in an encrypted file      | 30 days offline; renewed when over 1 day old | Lets the person play                                                                    | Plan 8.3, 8.6                        |
| D13 | Play sessions and a signal every 60 seconds | Created in the Game, queued offline for up to 30 days, sent to us      | Queue: 30 days                               | The refund rule (14 days, under 2 hours), dispute evidence, matching play to a stream   | Plan 8.5, T22, T60                   |
| D14 | Chapter and checkpoint events               | The same queue                                                         | Queue: 30 days                               | Progress of a Creator's series (T60, P24). The plan names no use for a Buyer's chapters | Plan 8.2, 11.4                       |
| D15 | Crash log                                   | After an unclean stop, the last log is read and sent at the next start | Queue: 30 days; our copy: 90 days            | Fixing faults; "the game doesn't work" refunds                                          | Plan 8.6, 6.6, P20                   |
| D16 | Computer's name                             | Read once, at activation                                               | Our record; no limit set                     | Shows the person which device they approve, against phishing                            | Plan 8.2, `device_codes.device_name` |
| D17 | Number of the last accepted update          | Stored on the computer                                                 | Until the data is deleted                    | Refuses an older, unsafe version                                                        | Plan 8.4                             |

## 4. What we keep on our servers instead of raw values

These are not stored on the person's device. They matter here for two reasons: some come from the device, and they are the alternative to a cookie.

| No. | Record                                                 | How it is made                                                                              | Where it is kept                                          | Purpose                                                 | How long                                                                                              |
| --- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| H1  | IP hash                                                | HMAC-SHA-256 with a secret key; the key version is stored next to it                        | `visits`, `notify_signups`, `orders`, `account_sightings` | Own purchases, fake sign-ups, own visits, invite checks | Visits: 90 days (P20). The others: no limit set. The drafts propose 90 days, and 13 months for Orders |
| H2  | Try counter                                            | HMAC under the same key, with a separate label. An IPv6 address counts by its first 64 bits | `rate_limit_hits`                                         | Rate limits                                             | Deleted after 1 day                                                                                   |
| H3  | Device hash                                            | A hash of D8                                                                                | `visits.device_hash`, `account_sightings`                 | See section 5                                           | As H1                                                                                                 |
| H4  | Device ID on an Order                                  | The column `orders.device_id` is plain text, not a hash                                     | `orders`                                                  | See section 5                                           | No limit set. The draft proposes 13 months                                                            |
| H5  | Bank account hash                                      | HMAC with its own key, which changes rarely                                                 | `payout_profiles.account_hmac`                            | One bank account used by two Creators                   | With the payout records                                                                               |
| H6  | Card fingerprint                                       | Made by Stripe, not by us                                                                   | `orders.card_fingerprint`                                 | Own purchases, different Buyers                         | No limit set. The draft proposes 13 months                                                            |
| H7  | Session, sign-in code, overlay and confirmation hashes | SHA-256 of a random secret (the hash for sign-in codes is not chosen yet)                   | `sessions`, `overlay_tokens`, `notify_signups` and others | A stolen database cannot be used to sign in             | Sessions: 30 days after they end                                                                      |

**Key change for H1.** The key changes every month. The old key is dropped once the new one has been in use for 35 days (`docs/secrets.md`, `docs/runbook.md`). An IP hash can therefore be matched for at most about 66 days: up to 31 days until the key changes, plus 35. After that it is only a random-looking string. Nobody does this automatically today; a person has to change the setting each month.

**We treat all of these as personal data.** While a key exists, someone who holds it can test a guessed address.

## 5. What the device ID is really for

### 5.1 Purpose by purpose

| Purpose                                                                   | Compares                                    | Needs the ID on a link visit? | Needs it on the dashboard? | Needs it at checkout? | Does money depend on it?                                          |
| ------------------------------------------------------------------------- | ------------------------------------------- | ----------------------------- | -------------------------- | --------------------- | ----------------------------------------------------------------- |
| Own purchase (T53, 13)                                                    | The Order with the Creator's dashboard      | No                            | Yes                        | Yes                   | Yes                                                               |
| Different Buyers, for the launch boost and first payout (P30, T25, T54)   | Order with Order                            | No                            | No                         | Yes                   | Yes                                                               |
| Same person on both sides of an invite (P33, T50)                         | Two dashboards, or a dashboard and an Order | No                            | Yes                        | Yes                   | Yes. A soft match only: a founder decides                         |
| Creator's own visits left out of "activated" (P18)                        | The visit with the dashboard                | Yes                           | Yes                        | No                    | No. Being "active" pays nothing                                   |
| Creator's own visits left out of "link live" and invite unlock (P27, P32) | The visit with the dashboard                | Yes                           | Yes                        | No                    | No. It unlocks an invite link. Money follows only from real sales |

So all uses that protect money work with the ID set in two places: the dashboard and the checkout. The link visit needs it only to keep statistics and two status changes clean.

### 5.2 What stands in for it on a link visit

- If the visitor is signed in as that Creator, the visit is theirs. The session cookie D1 already tells us.
- If the visit's IP hash matches a dashboard sighting of the last 30 days, we treat it as theirs.

Left over: a Creator who opens their own link signed out, on a different network. The visit then counts as someone else's. The effect is an earlier "active" mark or invite link. No money moves. The reverse can also happen: a viewer in the same home or on the same mobile network as the Creator is left out.

### 5.3 Why asking for consent does not work for fraud checks

A person who wants to buy with their own Code will simply say no. A fraud check that the cheater can switch off protects nobody. So for the device ID the real choice is between "necessary" and "do not use it".

### 5.4 What is at stake if we drop it

One undetected own purchase of the horror game gives the Creator about $7.62, or about $12.70 if it is boosted, on a game for which they paid $26.99 (plan 5.4, with an estimated card fee). Three checks stay without the device ID: the same account, the same card, and the same IP hash within 30 days. The payout name can also match later.

## 6. The test we applied

From general knowledge, to be checked by the lawyer:

- **EU.** Storing or reading information on a person's device needs consent, unless it is strictly necessary for a service that the person asked for, or only carries out a transmission (ePrivacy Directive, Article 5(3)). "Personal data" is not required, so random numbers and settings count too. Apps and games count as well as websites.
- **EU guidance.** We recall an older opinion of the EU data protection authorities on exempt cookies (Opinion 04/2012), which accepts sign-in, basket and security cookies, and setting cookies within limits. We also recall newer guidelines on the scope of the rule (2/2023), which may reach some uses of IP addresses.
- **UK.** The UK rule is similar (PECR, regulation 6). We recall that a 2025 act added new exceptions, among them for appearance settings and for some statistics, with a clear notice and a way to object. We also recall that it names fraud prevention as an example of "strictly necessary". If that is right, the UK answer is easier than the EU answer.
- **After the storage question comes the data question.** What we then do with the data needs a reason in law, such as our interest in preventing fraud.
- **Other countries.** The company's home law, possibly the UAE's, and US state laws need a separate look.

## 7. Is it strictly necessary? Item by item

"Confidence" is the drafter's own guess, meant to show where to look first.

| Item                               | Strictly necessary?                                | Confidence | Why                                                                                                                                                                                                                                                          |
| ---------------------------------- | -------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1 Session                         | Yes                                                | High       | No account without it                                                                                                                                                                                                                                        |
| D2 Sign-in                         | Yes                                                | High       | Security of a sign-in that the person started; 10 minutes                                                                                                                                                                                                    |
| D3 Theme                           | A setting the person asked for                     | High       | Set only on a choice. 1 year may be judged long, so say it next to the control                                                                                                                                                                               |
| D4 Motion                          | The same, and an accessibility setting             | High       | The same                                                                                                                                                                                                                                                     |
| D5 Time zone                       | No                                                 | Medium     | Nobody asked, and the site works in UTC                                                                                                                                                                                                                      |
| D6 Last-seen figures               | No                                                 | High       | A visual effect. It also leaves a balance readable on a shared computer after sign-out                                                                                                                                                                       |
| D7 Code                            | Probably yes                                       | Medium     | The person opened a discount link, sees "Code MAYA applied", and can remove it. Against: it also credits a Creator, and authorities tend to treat affiliate cookies as optional. For: it identifies nobody, ends with the browser, and pays nobody by itself |
| D7, the tag part                   | Doubtful                                           | Medium     | The tag only feeds the Creator's statistics                                                                                                                                                                                                                  |
| D8 Device ID on a link visit       | No                                                 | Medium     | Set before the person asks for anything, and it recognizes the browser for months                                                                                                                                                                            |
| D8 Device ID on the dashboard      | Probably yes                                       | Medium     | The Creator joined a program whose terms bar own purchases                                                                                                                                                                                                   |
| D8 Device ID at checkout           | Probably yes in the UK, less sure in the EU        | Low        | Prevents fraud in a purchase the person started. Against: it protects us, not the Buyer                                                                                                                                                                      |
| D9 Turnstile on page load          | Doubtful                                           | Low        | It would run for every visitor to a Game's page, also those who never use the form                                                                                                                                                                           |
| D9 Turnstile when the form is used | Probably yes                                       | Medium     | Security of a form that the person is filling in                                                                                                                                                                                                             |
| D10 Twitch player on page load     | No                                                 | High       | Third-party cookies for something the person did not ask for                                                                                                                                                                                                 |
| D11, D12, D17                      | Yes                                                | High       | Activation, offline play and safe updates                                                                                                                                                                                                                    |
| D13 Play sessions                  | Probably yes                                       | Medium     | The refund promise depends on them. The person asked to play, and to have that refund right                                                                                                                                                                  |
| D14 Chapters, Buyers               | No                                                 | High       | The plan has no use for them                                                                                                                                                                                                                                 |
| D14 Chapters, Creator copies       | Probably yes                                       | Medium     | Part of the service to the Creator                                                                                                                                                                                                                           |
| D15 Crash log, sent by itself      | No                                                 | Medium     | Useful to us, not needed to play. A log can hold the computer's user name                                                                                                                                                                                    |
| D16 Computer's name                | Yes                                                | Medium     | The person must see which device they approve                                                                                                                                                                                                                |
| H1 to H7                           | The rule on device storage probably does not apply | Low        | We compute them on our servers. The EU's 2/2023 guidelines may see the IP address differently                                                                                                                                                                |

## 8. The options

### 8.1 Option A: no consent, build the plan as it is

We publish the notice, and we ask nobody.

- **What it breaks in the product:** nothing.
- **What it risks:** complaints about D8 on link visits, D5, D6, D10, D14 for Buyers, and D15. These are the items that section 7 rates "no".
- **Work:** none beyond the plan.

### 8.2 Option B: a consent banner

The banner covers D5, D6, D8 on link visits, D10, and perhaps D9. The Games get their own question for D14 and D15.

| What it breaks                                                                                                                                                                  | Where in the plan      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| We expect many visitors to come from a live stream on a phone. A banner would be the first thing they see, and fewer would reach the Code, the notify-me form or the Buy button | T35, T36, 9.5          |
| The device ID is missing for everyone who says no, so the fraud checks only see honest people                                                                                   | 13, T53, P30, P33      |
| Activation and invite unlock miss visits from people who say no                                                                                                                 | P18, P27               |
| Turnstile behind consent means that the notify-me and sign-in code forms stop for people who say no, or lose their bot check                                                    | 3.10                   |
| "No" must be as easy as "yes", the choice must be stored (one more cookie), proven and changeable, in every place we sell                                                       | New work in M1a and M2 |
| The page gets heavier and busier                                                                                                                                                | Design 12.7            |

- **What it solves:** the clearest legal position for D5, D6, D10 and D15.
- **Work:** a banner component, a settings page, consent records, tests, and conditions around each item.

### 8.3 Option C: avoid the storage altogether

We drop D5 to D10, and in the Games D14 and D15. The sign-in cookies D1 and D2 cannot be dropped.

| What it breaks                                                                                                                                             | Where in the plan                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Own purchases are caught by account, card and IP hash only. A Creator with a second account and a second card on mobile data is missed                     | T53, 13, AT-26 (it names the device) |
| "Different Buyers" rests on account, card and email only                                                                                                   | P30, T25, T54                        |
| The invite check loses its device match. T50 names it                                                                                                      | T50, P33                             |
| Without D7, the Code must stay in every web address. A visitor who leaves the page or types the address loses the discount, and the Creator loses the sale | T10, T11, 6.1                        |
| Per-video sales counts need the tag to reach the Order, with the same problem                                                                              | 9.4, M2.21b                          |
| Dates show in UTC for signed-in people too, unless their account stores the zone                                                                           | Design 4.3                           |
| Without Turnstile, only our own limits and the list of throwaway email services stand against fake sign-ups                                                | 3.10, T57                            |
| Creators' pages lose the live player; a link to Twitch stays                                                                                               | 9.9, M1b.42                          |
| Founders lose crash logs, which they need for "the game doesn't work" refunds                                                                              | 6.6, 8.6                             |

- **What it solves:** almost every question in this memo.
- **Work:** less code, but changes to agreed terms (T50, T53) and to acceptance test 26.

### 8.4 The options side by side

| Item                                               | Option A          | Option B                   | Option C                         | Recommended                                                 |
| -------------------------------------------------- | ----------------- | -------------------------- | -------------------------------- | ----------------------------------------------------------- |
| D1, D2 Sign-in                                     | Keep              | Keep                       | Keep                             | Keep                                                        |
| D3, D4 Theme, motion                               | Keep              | Keep                       | Keep or drop                     | Keep, and say "Saved in a cookie for 1 year" at the control |
| D5 Time zone                                       | Keep for everyone | Ask                        | Drop                             | Only for signed-in people                                   |
| D6 Last-seen figures                               | Keep              | Ask                        | Drop                             | Keep on our servers, not in the browser                     |
| D7 Code                                            | Keep              | Keep, or ask               | Web address only                 | Keep until the browser closes, with no identifier           |
| D8 Device ID, link visit                           | Keep              | Ask                        | Drop                             | Drop                                                        |
| D8 Device ID, dashboard and checkout               | Keep              | Useless with consent (5.3) | Drop                             | Keep, 90 days                                               |
| D9 Turnstile                                       | On page load      | Ask, or on page load       | Drop the check                   | Load when the form is first used                            |
| D10 Twitch player                                  | On page load      | Ask                        | Link only                        | Load after a press on "Play stream"                         |
| D11, D12, D16, D17 Activation, licence and updates | Keep              | Keep                       | Keep                             | Keep                                                        |
| D13 Play sessions                                  | Keep              | Keep                       | Keep; the refund rule needs them | Keep                                                        |
| D14 Chapters                                       | Everyone          | Ask                        | Drop                             | Creator copies only                                         |
| D15 Crash logs                                     | Sent by itself    | Ask                        | Drop                             | Ask after a crash                                           |

## 9. Recommended position

### 9.1 What to build

| No. | Change                                                                                                                                                                                                                                  | Task it belongs to                                         |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| R1  | Visits keep the Code, tag, Game, minute, IP hash and browser family, and no device ID. The Creator's own visits are left out by session, and by IP hash within 30 days                                                                  | M1a.30, M1b.29, M1b.30                                     |
| R2  | The device ID cookie is set only when a Creator opens the dashboard and when a checkout starts. Lifetime 90 days, not extended. Scripts cannot read it. Only a hash is stored, also on Orders                                           | M1a.33, M2.1, M2.9                                         |
| R3  | The Code cookie ends with the browser session. It holds the Code, its source and the tag, and nothing that identifies a person                                                                                                          | M1a.29b                                                    |
| R4  | The time zone cookie is written only on pages for signed-in people. Visitors see dates in UTC, or a script writes them in local time and stores nothing                                                                                 | Small change to `time-zone-cookie.tsx` and the root layout |
| R5  | Last-seen figures are kept with the account on our servers. If that is too much work, delete them at sign-out                                                                                                                           | M2.21a                                                     |
| R6  | Next to the theme and motion controls: "Saved in a cookie for 1 year"                                                                                                                                                                   | M1a.37 and the footer                                      |
| R7  | Turnstile loads when the email field is first used, not with the page                                                                                                                                                                   | M1a.31, M2.1                                               |
| R8  | Twitch's player loads after a press on "Play stream", like the trailers                                                                                                                                                                 | M1b.42                                                     |
| R9  | After a crash, the Game asks: "Send the crash log?" with "Send", "Always send" and "Don't send". The refund form asks again if the log is needed                                                                                        | M3a.19, M3a.33, M2.28                                      |
| R10 | Chapter events are sent only from Creator copies                                                                                                                                                                                        | M3a.18, M3a.32                                             |
| R11 | A browser test opens the home page, a Game's page and a Creator's page as a new visitor, and fails if any cookie other than the Code cookie appears. Run it once against staging too, because the host's own network could add a cookie | M1a.38                                                     |
| R12 | No banner                                                                                                                                                                                                                               | None                                                       |

R1, R9 and R10 change what the plan says, so the owners must agree (P18, 8.2, 8.6).

### 9.2 Replacement text for the public drafts

Use this if the lawyer accepts the recommendation. In the Cookie and Device Notice:

- **Clause 3.1, Device ID cookie, "When we set it":** "When you open your dashboard as a Creator, or start a checkout. We do not set it when you only look around or open a Creator's link."
- **Clause 3.1, Device ID cookie, "What it is for":** "Helps us see when a Creator buys with their own Code, or when one person poses as several Buyers."
- **Clause 3.1, tz, "When we set it":** "When you are signed in."
- **Clause 3.3, last sentence:** "In our records we keep only a hash of it."
- **Section 4:** "Our site keeps no records in your browser's storage." Delete the row "Last-seen figures" in clause 10.2.
- **Clause 5.2:** "Turnstile starts only when you begin to fill in one of those two forms."
- **Clause 5.3:** "The Twitch player loads only after you press 'Play stream'. Until then, Twitch gets nothing from your browser."
- **Clause 6.3 (b):** "In a Creator copy only: the chapters and checkpoints that you reach."
- **Clause 6.3 (c):** "After a crash, if you agree: the Game's own log file."

In the Privacy Policy:

- **Clause 4.1, the row on visits, "Data":** "A visit through a Creator's link or page: the Code, the Game, any tag in the link, the time, a keyed hash of your IP address, and your browser's family name". In the last column, delete "and no device hash".
- **Clause 4.5:** "On a Creator's page you can press 'Play stream' while the Creator is live. Twitch then receives your IP address and can use its own cookies."
- **Clause 9.1, the row on chapters:** add "In a Creator copy only."
- **Clause 9.1, the row on crash reports, "Reason in law":** "Consent".
- **Clause 16.4:** "If the Game stopped without closing properly, it asks you the next time if it may send the last log."
- **Clause 22.6:** "An example is a visit through a link. It has no name, email address or device ID."

The Game Licence needs matching changes in its section 9.

## 10. What the recommendation breaks

| Feature                                      | Effect                                                                                | How serious                                 | What softens it                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------- |
| "Active" status and invite unlock (P18, P27) | A Creator can trigger them with their own visit from another network while signed out | Low. No money moves                         | The IP hash and session checks; verified chat commands also count as evidence |
| "Link live" metric (P32)                     | The same                                                                              | Low                                         | It is only a statistic                                                        |
| Counting different visitors per link         | Not possible. The plan does not count them                                            | None                                        |                                                                               |
| Own purchase, different Buyers, invite check | No change. Dashboard and checkout still set the ID                                    | None                                        |                                                                               |
| Acceptance test 26                           | No change. It compares an Order with the dashboard                                    | None                                        |                                                                               |
| Dates for visitors                           | UTC, or local time without storage                                                    | Very low                                    | Few public pages show dates                                                   |
| Count-up effect                              | Needs a small server record                                                           | Low                                         | It then also works across devices                                             |
| Live player on Creators' pages               | One more press                                                                        | Low                                         | The page also loads faster                                                    |
| Crash logs                                   | Fewer logs                                                                            | Medium. Founders need them for some refunds | The refund form asks for the log at the moment it helps the Buyer             |
| Notify-me form                               | The bot check starts a moment later                                                   | Very low                                    |                                                                               |

## 11. If the lawyer disagrees on one item

| If this needs consent after all | Then we would                                                                                                               |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Device ID at checkout           | Drop it there. Own purchases then rest on account, card and IP hash. Change T53, P30 and acceptance test 26 with the owners |
| Device ID on the dashboard      | Drop it everywhere, since the checkout ID then has nothing to compare with, except for "different Buyers"                   |
| Code cookie                     | Ask in place, not in a banner: the page shows "Code MAYA: 10% off" with a button "Keep it while I shop"                     |
| The tag inside the Code cookie  | Leave out the tag. Creators then see visits per video but not sales per video                                               |
| Theme and motion for 1 year     | Keep them until the browser closes, or for 30 days                                                                          |
| Turnstile when the form is used | Replace it with our own limits per IP hash, which exist already                                                             |
| Play sessions                   | Ask when the Game first starts, and say plainly that without them a change-of-mind refund goes to a person for review       |

## 12. Questions for the lawyer

1. Is the test in section 6 right for the EU, the UK, the company's home country and the US?
2. Which items in section 7 do you rate differently?
3. May the device ID be set at checkout and on the dashboard without consent, to prevent fraud? Is 90 days acceptable?
4. Is the Code cookie necessary, or is it an affiliate cookie that needs consent? Does the tag change the answer?
5. Do the theme and motion cookies need a shorter life than 1 year, or a line next to the control?
6. Does the rule on device storage reach our IP hashes?
7. May Turnstile run without consent when the person starts to use the form?
8. For the Games: are play sessions necessary because of the refund promise? Is a question after a crash enough for crash logs?
9. Does the notice have to name the exact lifetime of Cloudflare's and Twitch's storage?
10. May sign-ups open without a banner once the changes in section 9.1 are built?

## 13. Questions for the owners

1. Do you agree to the changes R1 to R10? R1, R9 and R10 change the plan.
2. Is it fine that a Creator could sometimes unlock their invite link with their own visit? No money depends on it.
3. Who changes the IP hash key each month, or should we build that as an automatic job?
4. How long should IP hashes, device IDs and card fingerprints stay on Orders? The drafts propose 13 months.

## 14. Where the facts come from

- Plan sections 2 (T11, T22, T50, T53, T54, T60), 3.10, 4, 5.4, 6.1 to 6.3, 8.1 to 8.6, 9.5, 9.7, 9.9, 10.3, 10.6, 11.4, 12.1 to 12.3, 13, 17.2; proposals P11, P18, P20, P26 to P28, P30, P32, P33.
- Code: the files named in section 3.1; `packages/domain/src/keys.ts`; `packages/db/migrations/0002_commerce.sql`, `0011_payouts_game.sql`, `0012_monitoring_ops.sql`, `0015_rate_limits.sql`, `0016_sessions.sql`; `apps/worker/src/maintenance.ts`; `apps/web/lib/security-headers.ts`.
- Operations: `docs/secrets.md`, `docs/runbook.md`, `docs/infra.md`, `docs/email-dns.md`.
- A search of `apps` and `packages` for cookies, `localStorage`, `sessionStorage` and `indexedDB` on 2026-12-24 found D1 to D6 and nothing else.
- Not checked: whether DigitalOcean's network adds a cookie of its own. The code cannot show that. Look at the staging site once it runs (M0.33).
