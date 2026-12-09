# StreamerPay build plan

Revised draft for the owners and the developers. The decided requirements of 8 Dec 2026 are the source of truth.

How to read the labels:
- **T-numbers** are the agreed terms. Each one is stated once, in section 2, whose Source column says whether the owners decided it or it is a working default proposed on 8 Dec that the owners have not objected to. Other sections refer to it by number or by its config key.
- **PROPOSED (P-numbers)** are this plan's recommendations. They need owner sign-off before they count as decided.
- **OPEN (O-numbers)** are owner decisions that have not been made yet.
- **(default)** marks an implementation default. Developers may tune it without owner sign-off.

All money is in integer cents. Card-fee figures are estimates; the real fee always comes from Stripe.

---

## 1. Summary: win streamers first, give the games their API, then sell

**What we build.** A storefront and creator platform on DigitalOcean. It sells the three games through Stripe, credits each sale to the streamer whose code is on the order, records every split in an append-only ledger, and pays streamers by bank transfer. Streamers join in one click with Twitch or Google and leave with a working code and links. The platform then keeps their code in front of viewers without anyone chasing them: an in-game badge, an OBS sale alert, chat-bot commands and a personal page. A code-controlled email workflow, using the Claude API only to sort replies and draft text, turns the existing form leads into active streamers. A game-facing API with SDKs for Unity, Unreal and Godot handles activation, updates, playtime and crash reports.

**Order of work.**

| Step | Milestone | Delivers | Effort (1 dev) | Can start when |
|---|---|---|---|---|
| 1 | M0 Foundations and operations | Repo, CI, environments, database, allocation function, email domain, alerts, backups, kill switches, rate limits, console shell | M (3-4 weeks) | GitHub write access, DigitalOcean, the final domain (O12) with DNS access, and Resend, Sentry and Cloudflare accounts exist |
| 2 | M1a First contact | Lead import, first email waves, Twitch and Google sign-up, codes and links, notify-me pages, dashboard v0 | M (3-4 weeks) | M0; Twitch and Google apps; the lead CSV. Sign-ups open only after the lawyer's review (17.2) |
| 3 | M1b Creator loop | Reply sorting, referrals, chat commands, stream monitoring and detection, missing-link fixes, the message gate | L (5-7 weeks) | M1a; Claude API key |
| 4 | M3a Game API and first SDK | Activation, licences, signed updates, playtime, crash logs, badge API, conformance suite, the SDK for the first game's engine | L (5-8 weeks) | M0 schema and O5 for the first game; engine sample projects, not finished games |
| 5 | M2 Commerce and buyer support | Checkout and tax, ledger posting, refunds, disputes, downloads, help pages, AI support assistant, reconciliation | L (9-12 weeks) | M0 and M3a; the Stripe company account (6.8) |
| 6 | Launch gate, per game | Legal, tax, payments, signing, load and acceptance checks (15) | S per game | M2 and a release-ready build |
| 7 | M2b Payouts | Bank details, payout batches, bank file, mark paid, failures | M (2-3 weeks) | M2; may ship after the first sale, but must pass its tests before launch + 30 days |
| 8 | M4 Live-stream tools | OBS overlay, after-stream recap, stall and no-sale triggers, perks | M-L (4-6 weeks) | M1b, M2, M3a |
| 9 | M3b Other engine SDKs | One SDK per remaining engine, when that game nears playtest | M-L per engine (4-7 weeks) | M3a; that game's engine (O5) |
| 10 | M5 Scale | Payout provider, higher rates for big sellers, partitioning | M per item | The triggers in 15 |

Effort scale: S = up to 1 week, M = 2-4 weeks, L = 1-3 months, for one developer. Week ranges are estimates of effort, not dates. For one developer the serial path is about 26-36 weeks to the first sale and about 40-59 weeks through M3b. That is tight against the one-year sales goal (T2). If the first game should launch within about 6 months of starting, a second developer must take M3a and M3b in parallel from the end of M0. Launch dates are OPEN (O2).

Why this order: the leads are aging (T28), so first contact comes right after M0 and M1a. M3a comes before M2 because game teams need the SDK while they build, and playtests (T36) need M3a but not M2. No sale can happen until a game build exists and M2 and the launch gate are done.

**What is blocked today.**
1. **Code cannot be pushed.** The session's GitHub account has read-only access to the StreamerPay repository. The fix is write access or the Claude GitHub App. The repository should also be made private before any code lands.
2. **Accounts are missing.** Section 17.1 lists them with the milestone each one blocks.
3. **The final domain (O12)** is needed before the first email, because links in streamers' videos must work forever. **Final game names (O1)** are needed for the IGDB listings, which Twitch categories depend on.
4. **Lawyer and accountant work** gates sign-ups and the first sale. Section 17.2 lists what is needed by when.
5. **No game build exists.** That blocks playtests and every sale. M3a itself needs only engine sample projects and O5 for the first game.

---

## 2. Terms: what the owners decided, and the defaults this plan assumes

The Source column says where each term comes from. "Owners, 8 Dec 2026" and "Owners' concept doc" are owner decisions. "Proposed, not yet objected to" means Claude proposed it in the 8 Dec conversation and the owners have not objected: it is the working default, and any owner can change it. Config keys hold the values in code; past orders keep the values in force when they were placed (section 6.3).

| ID | Term | Term as written | Config key | Source |
|---|---|---|---|---|
| T1 | What we build | A storefront for 3 downloadable PC games owned by the founding group. Streamers and YouTubers earn commission on the sales their content brings in. It is a paid-per-sale streamer sales force: a new studio rarely gets enough Steam wishlists, so streamers bring the audience. | | Owners' concept doc v1.0; confirmed 8 Dec |
| T2 | Sales goal | About 300,000 sales in about one year across all three games, with marketing ramped up as sales grow. | | Owners, 8 Dec 2026 |
| T3 | Self-running | Streamers sign up, promote, keep streaming and recruit on their own initiative. No one chases them. | | Owners, 8 Dec 2026 |
| T4 | Build order | Backend first (platform and game APIs) together with the creator marketing side, including stream monitoring and campaign emails. Creator acquisition must work before the games are finished. | | Owners, 8 Dec 2026 |
| T5 | Games and prices | Horror: $29.99, about 20 hours, played as a multi-stream series. Cozy platformer and SZR racing: about 6-8 hours each; prices are not final, with $9.99 and $12.99 as placeholders; both are expected to sell more copies than horror. | `game.horror.list_price_cents = 2999`; placeholders `game.cozy.list_price_cents = 999`, `game.szr.list_price_cents = 1299` | Owners, 8 Dec 2026 |
| T6 | Engines and platforms | Unity, Unreal and Godot. Mostly Windows; the Unity and Godot games also ship on Mac. The games may go on Steam later as a separate build (crediting is OPEN: O3). | | Owners, 8 Dec 2026 |
| T7 | Game updates | The game checks its version and, when a newer one exists, asks the player to download it. | | Owners, 8 Dec 2026 |
| T8 | Codes | One code per streamer, valid on all three games. It is their channel name from day one. It never expires; old codes stay valid forever. | | Owners' concept doc v1.0 (one code, all games); channel-name code and never expiring: proposed |
| T9 | Buyer discount | A creator code gives buyers 10% off. | `code_discount_bps = 1000` | Owners, 8 Dec 2026 |
| T10 | Links | `/games/<slug>?code=CODE` applies the code. `/c/<handle>` is the streamer's page. A tracking tag `&s=...` per video or placement never affects commission. | | Owners' concept doc v1.0 (game links); /c page and tracking tag: proposed |
| T11 | Attribution | The code on the paid order decides commission. Cookies alone earn nothing. One streamer per sale. A code applied from a link stays locked at checkout unless the buyer removes it by hand. | | Owners' concept doc v1.0 (code on the order decides, one streamer); link lock: proposed |
| T12 | No-commission orders | No commission on self-purchases, free review copies or 100%-discounted orders. | | Owners' concept doc v1.0 |
| T13 | Distributable amount N | N = price after the code discount, minus sales tax where it applies, minus the actual card-processing fee. Corporate or income tax and the founders' time are never deducted from streamers' share. | | Owners, 8 Dec 2026 |
| T14 | Seller and tax | The company is the seller of record. Stripe Tax calculates sales tax and VAT at checkout. The company's accountant files. | | Owners, 8 Dec 2026 (seller of record, accountant files); Stripe Tax: proposed |
| T15 | Payment processor | Stripe processes buyer payments. No Stripe Connect. | | Owners' concept doc v1.0 |
| T16 | Normal split | Streamer 30% of N, publisher 65%, platform 5%. On owned games the group keeps both the publisher and platform shares. | `creator_bps = 3000`, `platform_bps = 500` | Owners' concept doc v1.0; confirmed 8 Dec |
| T17 | Referral share | When the selling streamer was onboarded by another streamer, the referrer gets the platform's 5% of N on every sale, forever. The company pays it; it is never deducted from the referred streamer. Strictly one level. It also applies to streamers who were already in the lead list. | `referral_bps = 500` | Owners, 8 Dec 2026 |
| T18 | Launch boost | Each streamer's first 5 cleared sales pay 50% instead of 30%. The extra comes out of the publisher line. | `boost_sales = 5`, `boost_creator_bps = 5000` | Owners, 8 Dec 2026 |
| T19 | Rounding | Integer cents. Streamer, referrer and platform shares are each rounded half-up; the publisher line takes the remainder, so the lines always sum to N. | | Proposed, not yet objected to (the concept gave the remainder cent to the platform) |
| T20 | Pitch wording | "30% of each sale after sales tax and card fees". Never "30% of the price". | | Owners, 8 Dec 2026 |
| T21 | Outside publishers | They would leave the platform $0 on referred sales. Accepted for now; revisit before any outside publisher joins. | | Owners, 8 Dec 2026 |
| T22 | Change-of-mind refunds | Within 14 days and under 2 hours of playtime. Both limits are set per game. Faulty-product and legal-rights cases go through a separate review path. Playtime comes from server-side heartbeats; missing telemetry sends the case to review. | `game.refund_window_days = 14`, `game.refund_max_play_minutes = 120` | Owners' concept doc v1.0 (2-hour intent; 14 days proposed there); per-game limits: proposed |
| T23 | Reversals and costs | Refunds and disputes reverse the original allocations as new ledger entries. Commission already paid is recovered from future earnings, never debited from a bank. Unreturned card fees and the $15 Stripe dispute fee are borne by the company. If a reversal lands after the referrer was paid, the company absorbs the referrer's part. | | Owners' concept doc v1.0 (reversal, recovery from future earnings, company bears unreturned fees); dispute fee and referrer absorption: proposed |
| T24 | Clearing | A sale becomes cleared (available) after the refund window. | uses `game.refund_window_days` | Owners' concept doc v1.0 (proposal: maturity aligned to the refund window) |
| T25 | First payout | $25 minimum. It includes only sales at least 30 days old, from 3 or more distinct buyers. | `first_payout_min_cents = 2500`, `first_payout_min_age_days = 30`, `first_payout_min_buyers = 3` | Owners, 8 Dec 2026 ($25 minimum); 30-day and 3-buyer safety rule: proposed |
| T26 | Later payouts | Monthly batches with a $50 minimum. Balances below a minimum roll over and never expire. | `payout_min_cents = 5000` | Owners, 8 Dec 2026 |
| T27 | Payout method | Bank transfer from company accounts at first; the company pays the transfer fees. Built behind an interface so a batch payout provider can plug in once volume needs it (likely by mid-year). Bank details are collected only when money is waiting, inside the dashboard, never by email. | | Owners' concept doc v1.0 (bank transfer, company bears transfer costs); provider interface: proposed |
| T28 | Lead source | Streamers who gave their email through the company form, which said "We will reach out to you with a prospect of revenue from your streams". They arrive by CSV upload in the ops console. An automatic reply already asked them for their channel link. The leads are about a month old. | | Owners, 8 Dec 2026 |
| T29 | Who may be emailed | Only these leads, self sign-ups and referral sign-ups. No cold outreach in the platform. Email goes through Resend. | | Owners, 8 Dec 2026 |
| T30 | AI use | The Claude API (default model `claude-opus-5-5`) for reply classification and message drafting, inside code-controlled workflows. Not an autonomous agent. | `ai_model = claude-opus-5-5` | Proposed, not yet objected to |
| T31 | Before engagement | At most 3 emails, each with one button: "Sign in with Twitch or YouTube". | `pre_engagement_max_emails = 3` | Proposed, not yet objected to |
| T32 | New value or silence | After activation: at most 1 agent-initiated message per 14 days; none while the streamer is live; any action by the streamer cancels queued nudges; one-click pause; every message leads with the streamer's own money, a specific fix or a new opportunity; every number comes from the ledger through template slots and the AI never writes figures. | `nudge_min_gap_days = 14` | Proposed, not yet objected to |
| T33 | Agent triggers | Agents step in only for a missing link, a stall after a series, or no sale after 3 streams. | | Proposed, not yet objected to |
| T34 | Learning | Up to 3 founder-approved variants per step. Rewards are fast signals: a human reply or sign-in within 72 hours; before launch, the first credited sign-up or first play session. Kill a variant only on harm. No holdouts until volume allows. | `max_variants_per_step = 3`, `fast_signal_hours = 72` | Proposed, not yet objected to |
| T35 | Sign-up | OAuth with Twitch, or with Google for YouTube, gives a working code and links in the same session. No application, no required call (an optional 15-20 minute call for top-fit creators only). Automatic approval; borderline channels get a limited tier instead of a review queue. Until Google verifies the app, YouTube channels are verified with a code placed in the channel description. | | Proposed, not yet objected to |
| T36 | Before the games exist | A "notify me at launch" sign-up on each game page, credited to the streamer whose link brought the viewer (double opt-in, unique non-disposable emails), with a live counter on the dashboard. At launch each sign-up gets an email with that streamer's code applied; the code on the order still wins. Playtest builds go out 2-4 weeks before launch, once a build exists, gated on a verified channel. | | Proposed, not yet objected to |
| T37 | Activation | Published gameplay with a working link or code, detected automatically. Twitch: the game category, or a creator-licence play session overlapping the stream, or the code in the stream title, plus visits or command hits during the stream. YouTube: a description check that the link resolves. Gameplay without a link gets the exact text to paste within an hour. | | Proposed, not yet objected to |
| T38 | In-game badge | Under a creator licence the game shows a small, toggleable corner badge with the streamer's code, so it appears in every stream, VOD and clip. Built into the Unity, Unreal and Godot SDKs. | | Proposed, not yet objected to |
| T39 | OBS overlay | One secret, read-only browser-source URL with an anonymous sale alert and a counter. Never shows the price, country or earnings. Alerts fire only after fraud checks pass. | | Proposed, not yet objected to |
| T40 | Chat endpoints | Plain-text replies for `!game` and `!code` that the streamer's existing bot fetches. `!game` follows the game being streamed. `!earn` gives the referral invite. | | Proposed, not yet objected to |
| T41 | Personal page and kit | `/c/<handle>` plus a copy-paste kit: panel image, title template, YouTube description block, disclosure line. | | Proposed, not yet objected to |
| T42 | After-stream recap | Sales and money pending compared with the streamer's own average, plus a payout bar ("3 more horror sales to your payout"). At most one message a day. | `recap_max_per_day = 1` | Proposed, not yet objected to |
| T43 | Stream monitoring | Twitch EventSub `stream.online`, `stream.offline`, `channel.update`, and Get Streams for the category. YouTube WebSub upload notifications plus a daily poll of the uploads playlist. Keep only events about our games. The games need their final names on IGDB before streams start. | | Proposed, not yet objected to |
| T44 | Shorts | Shorts links are not clickable, so Shorts are credited through the code. | | Proposed, not yet objected to |
| T45 | Rewards v1 | Fast first payout, the launch boost, and free perks for proven sellers (early builds, a "Live now" slot on the game page). | | Proposed, not yet objected to |
| T46 | Later rewards | After about 60 days of data: higher rates for big sellers (e.g. 35%), with thresholds in dollars of sales, not copies. | | Proposed, not yet objected to |
| T47 | Not in v1 | Streaks, public leaderboards, giveaway keys, automatic clips, buyer names on stream, a platform-run Twitch bot, a launcher or library app. | | Proposed, not yet objected to |
| T48 | Referral lock | One referrer per streamer, locked at sign-up, never changed. An admin may correct it only within 30 days and before the first sale, with a log entry. | `referral_correction_days = 30` | Proposed, not yet objected to |
| T49 | Invite link | `/join?ref=CODE` unlocks once the streamer has gone live with their own link. Offered at good moments (first sale cleared, first payout). The dashboard has a permanent invite card. | | Proposed, not yet objected to |
| T50 | Referral earning | Nothing is paid for sign-ups. The referrer earns only on the referred streamer's cleared sales. The share is reversed with refunds and held until the payout-identity check (bank account, payout name, device, card) shows two different people. | | Proposed, not yet objected to |
| T51 | Referral privacy | Referrers see one combined referral total, not each recruit's sales. Recruits are told who referred them and that it doesn't reduce their earnings. | | Proposed, not yet objected to |
| T52 | Referral terms | No fee to join, no ranks or "downline" language, no income claims. A lawyer reviews the terms. | | Proposed, not yet objected to |
| T53 | Self-purchase | No commission, alert or count when the buyer matches the streamer (account, card fingerprint, device, IP). One copy per buyer account per game. | | Proposed, not yet objected to |
| T54 | Buy-then-refund | Goals, boosts and tiers count only cleared sales from distinct buyers. Alerts are switched off for codes with high refund rates. | | Proposed, not yet objected to |
| T55 | Stolen cards | Stripe Radar, the first-payout rule, and per-creator dispute-rate monitoring. | | Proposed, not yet objected to |
| T56 | Coupon sites | Banned in the terms. Codes used heavily with no stream or video around that time get flagged. | | Proposed, not yet objected to |
| T57 | Fake sign-ups | Notify-me lists count unique, non-disposable emails only, with rate limits. | | Proposed, not yet objected to |
| T58 | Game activation | The game shows a short code; the buyer approves it on the website (device-code flow). The game gets a licence token that works offline for a while. | | Owners, 8 Dec 2026 (game APIs for activation, versions, playtime); details: proposed |
| T59 | Update API | The game sends its version and platform and gets back the latest version, whether it is required, size, notes, a short-lived signed download URL and a checksum. Release manifests are signed with the company's own key. | | Owners, 8 Dec 2026 (version check, then prompt to download); details: proposed |
| T60 | Playtime | Session start, a heartbeat every minute, session end. Offline sessions upload later. Deduplicated server-side and totalled per licence. Feeds the refund rule. Chapter or checkpoint events track series progress. | `heartbeat_seconds = 60` | Owners, 8 Dec 2026 (playtime tracking); details: proposed |
| T61 | Other game data | Crash reports. Creator-licence badge configuration and sale events for the in-game badge. | | Proposed, not yet objected to |
| T62 | Client SDKs | Unity (C#), Unreal (C++), Godot (GDScript). | | Proposed, not yet objected to |
| T63 | Build storage | Game builds in private DigitalOcean Spaces with CDN, downloaded through short-lived URLs after an entitlement check. | | Proposed, not yet objected to |
| T64 | Hosting | DigitalOcean: App Platform for the web app, the API and background workers; Managed PostgreSQL; Spaces with CDN. | | Owners, 8 Dec 2026 |
| T65 | Integrations | Stripe and Stripe Tax, Resend, the Claude API, Twitch Helix and EventSub, the YouTube Data API plus WebSub, IGDB. | | Proposed, not yet objected to |
| T66 | Buyer support | Buyers request refunds themselves within the rules; an AI assistant answers first; founders see only the exceptions. | | Proposed, not yet objected to |
| T67 | Ops console | Lead CSV import, creator review and fraud flags, releases, refund exceptions, payout batches (export the bank file, mark paid with the bank reference), ledger reconciliation, message history, approval of message variants. | | Owners' concept doc v1.0 |

---

## 3. Architecture on DigitalOcean: three app components share one Postgres

### 3.1 Components

| Component | DigitalOcean product | What it does |
|---|---|---|
| `web` | App Platform service | Storefront, game pages, `/c` pages, checkout start, buyer library, refunds and support, device approval page `/activate`, creator dashboard, ops console. Serves people. |
| `api` | App Platform service | Game API (`/v1/game/*`), chat endpoints, overlay polling endpoint, inbound webhooks (Stripe, Twitch, YouTube hub, Resend). Serves machines. |
| `worker` | App Platform worker | Background jobs and schedules: ledger posting, clearing, refunds, payouts, reconciliation, email sending, AI classification, stream and link checks. |
| Database | Managed PostgreSQL, version 16 or 17 pinned, with the `btree_gist` extension | All state, the job queue and the ledger. Automated backups and point-in-time restore switched on. |
| `builds` bucket | Spaces (private) | Game builds, reached only through presigned URLs. The CDN question is P34 (3.6). |
| `crash-logs` bucket | Spaces (private) | Crash logs uploaded by games, deleted after 90 days by a lifecycle rule (P20). |
| `assets` bucket | Spaces (public) with CDN | Trailers, key art, kit images. |
| `backups` bucket | Spaces (private), separate credentials | Weekly logical database dumps (3.9). |

There are two copies of everything: staging (Stripe test mode) and production.

### 3.2 External services

| Service | Used for |
|---|---|
| Stripe Checkout, Stripe Tax, Radar | Payment page, tax calculation, fraud risk level, refunds, disputes |
| Resend | All outgoing email, bounce and complaint events, and inbound replies if Resend receiving fits (O10) |
| Claude API | Reply classification, message drafting and the buyer-support assistant (sections 11 and 14) |
| Twitch OAuth, Helix, EventSub | Sign-in, live status, category, title |
| Google OAuth, YouTube Data API, WebSub hub | Sign-in, channel lookup, uploads, live status, description checks |
| IGDB | Game IDs that map to Twitch categories. It uses the Twitch app's credentials. |
| Sentry | Error tracking for `web`, `api` and `worker` |
| Cloudflare Turnstile | Bot check on the notify-me and email-code forms |
| DigitalOcean Uptime | Uptime checks and alerts |
| Apple notarization | Mac build pipeline only (if O4 is decided yes), not at runtime |

### 3.3 How they connect

```
 people (buyers, viewers, streamers, founders)        games with SDK     OBS browser source
            | HTTPS                                         | HTTPS            | HTTPS polling
            v                                               v                  v
        [ web ]  --- shared packages (domain, ledger) --- [ api ] <-- webhooks: Stripe, Twitch,
            |                                               |          YouTube hub, Resend
            +-------------------+     +---------------------+
                                v     v
                        [ Managed PostgreSQL ]
                                ^
                                | jobs (pg-boss, direct connection)
                           [ worker ] --> Stripe, Resend, Claude, Twitch, YouTube, IGDB

        [ Spaces ]  <-- presigned URLs issued by web/api; downloads go direct to Spaces
```

Rules that keep this simple:
- A webhook handler verifies the signature on the raw request body (Fastify keeps it, for example with `fastify-raw-body`; parsed JSON fails verification), stores the raw event under its unique ID, queues a job and returns 200. The worker does the work. The only exceptions are the subscription checks of Twitch and the WebSub hub, which must echo a challenge (10.1, 10.2).
- Every business event that touches money runs in one database transaction in the worker.
- `web` and `api` do not call each other over HTTP; both use the shared `domain` and `ledger` packages.

### 3.4 Stack: a TypeScript monorepo (PROPOSED P1)

| Layer | Choice | Why |
|---|---|---|
| Language | TypeScript on Node.js LTS | One language for web, API, workers and the shared ledger code. |
| Monorepo | pnpm workspaces + Turborepo | Shared packages, cached builds, one CI pipeline. |
| Web | Next.js (App Router) | Server-rendered game and `/c` pages load fast and index well; the same framework serves the dashboard and console. |
| API | Fastify with TypeBox schemas | Fast, validates every request, and generates the OpenAPI file the SDKs are built against. |
| Database access | Drizzle ORM with plain SQL migrations (drizzle-kit) | Typed queries, while constraints, triggers and definer functions live in reviewed SQL files. |
| Job queue | pg-boss on the same Postgres | Retries, cron schedules and singleton jobs with no extra service to run. |
| Live updates | Short HTTPS polling (9.7) | Works in an OBS browser source. Users report that App Platform cuts long-lived requests off after about 100 seconds, so a streamed connection would drop. Polling also needs no extra database connections. |
| Auth | Arctic (OAuth clients) with our own session table; email one-time codes for buyers; passkeys for the ops console | Small and auditable; no identity vendor holding our users. |
| Email | Resend SDK + React Email templates | Templates live in code, with typed slots for ledger numbers. |
| AI | `@anthropic-ai/sdk` (official), `messages.parse()` with Zod schemas | Structured output validated against a schema (11.3). |
| Tests | Vitest, a real Postgres in CI, fast-check property tests | Ledger rules are tested against the real database constraints. |
| Logs and errors | pino structured logs; Sentry (required) | Find failures without reading raw logs (3.8). |
| Abuse protection | One rate-limit middleware; Cloudflare Turnstile | 3.10. |

### 3.5 Repository layout

```
streamerpay/
  apps/
    web/              Next.js: storefront, /c pages, dashboard, ops console, /activate, support
    api/              Fastify: game API, chat endpoints, overlay polling, webhooks
    worker/           pg-boss jobs and schedules
  packages/
    db/               Drizzle schema, SQL migrations, triggers, definer functions, seed data
    ledger/           pure allocation, boost and reversal functions (no I/O)
    domain/           business rules: attribution, refund eligibility, message gate
    integrations/     Stripe, Resend, Claude, Twitch, YouTube, IGDB clients
    emails/           React Email templates with typed ledger slots
    api-contract/     OpenAPI v1 for the game API (generated, versioned)
    config/           decided-term values (section 2), loaded and validated at start
  sdks/
    unity/            UPM package (C#) + sample project
    unreal/           Unreal plugin (C++) + sample project
    godot/            Godot addon (GDScript) + sample project
    conformance/      mock server and test script every SDK must pass
  tools/
    release-cli/      builds manifests, signs them offline, uploads builds to Spaces
  infra/
    app-spec.yaml     App Platform spec for staging and production
  docs/
    runbook.md        one-page incident runbook (3.8)
```

### 3.6 Database, storage and secrets
- **Connection budget.** Managed PostgreSQL allows few connections on small plans (about 22 usable on a 1 GB plan; verify). Budget = app instances x pool size + pg-boss. `web` and `api` use DigitalOcean's connection pool (PgBouncer in transaction mode) with prepared statements switched off (`prepare: false` in postgres.js), unless the pool supports protocol-level prepared statements (verify). pg-boss uses a direct connection.
- **Extensions.** Check in M0 that DigitalOcean's PostgreSQL offers `btree_gist`, which the nudge constraint needs (4.2).
- **Secrets.** App Platform's encrypted environment variables hold API keys, the licence-signing key (8.3), the key-encryption key for bank details (7.4) and the HMAC keys for IP and bank-account hashes (10.6, 7.4). None of these is stored in the database. The release key never reaches the servers (8.4).
- **Client IP.** Take it from App Platform's trusted proxy header (verify the exact header), with Fastify's `trustProxy` and the Next.js equivalent. Otherwise every IP hash is the proxy's address.
- **Spaces and the CDN.** The Spaces CDN does not cache presigned requests; each one goes to the origin. Presigned URLs do work on the CDN hostname if they are signed virtual-hosted style. **PROPOSED P34:** presign the origin endpoint for `builds` and use the CDN only for `assets`. This changes the CDN part of T63, so until the owners sign off, build URLs are signed for the CDN hostname.
- **Download cost (estimate).** About $0.01/GB beyond the 1 TB included. A 5 GB build installed 300,000 times is about 1.5 PB, roughly $15k in total, about 5 cents a sale. Keep builds compressed.
- **Verify in M0:** Spaces request-rate limits per bucket against peak launch downloads, and whether Spaces supports object versioning for `builds`.

### 3.7 Email setup and deliverability
- Two sending subdomains: one for transactional mail (sign-in codes, receipts, payout and service messages) and one for lead and launch mail. Complaints about one then don't hurt the other.
- SPF and DKIM on both. DMARC starts at `p=none` with reports and is tightened once the reports are clean.
- Resend's bounce and complaint webhooks write to `suppressions` at once.
- Every commercial email carries the company's postal address, a footer unsubscribe link and a one-click unsubscribe header.
- Inbound replies arrive through Resend receiving if it fits, otherwise through a dedicated reply mailbox read by the worker (O10). This is decided in M0, because it changes DNS.

### 3.8 Monitoring, alerts and incident controls
- Sentry on `web`, `api` and `worker`. DigitalOcean Uptime checks on `web`, `api` and a worker heartbeat. Logs forwarded with at least 30 days' retention. A request ID travels from each request into the jobs it queues.
- Alerts go to founder email and phone push when (thresholds are defaults):
  - a job fails, or the oldest queued job is older than 15 minutes
  - a Stripe or Twitch event stays unprocessed for more than 15 minutes
  - Stripe disables our webhook endpoint
  - Twitch revokes an EventSub subscription, or a WebSub lease renewal fails
  - a nightly ledger invariant fails (5.7)
  - bounces or complaints spike (11.2)
  - database connections near the limit
- **Kill switches**, toggled by an owner in the console and written to the audit log: pause lead waves, pause agent nudges, pause checkout per game, pause overlay alerts, pause payout drafting. They sit apart from the read-only decided-term settings (14.2).
- **Deploys.** Staging deploys from the main branch; production by manual promote. Migrations go in expand-then-contract steps, so rolling back a deploy never needs a schema rollback.
- **Runbook** (`docs/runbook.md`, one page): the kill switches, deploy and release rollback, secret rotation, vendor contacts, and how to show a status banner on the site.

### 3.9 Backups, keys and account security
- Database: the automated backups and point-in-time restore, plus a weekly logical dump to the `backups` bucket under separate credentials.
- Builds: object versioning if Spaces supports it, otherwise a nightly copy to a second region.
- Custody of the release and licence-signing keys: P12 (8.4).
- Each founder registers at least two passkeys for the console. One owner can restore another owner's access.
- Two-factor authentication on every vendor account: DigitalOcean, Stripe, GitHub, Resend, Google Cloud, the Twitch developer console, the Anthropic console, Sentry, and above all the domain registrar. A registrar takeover is an email takeover.

### 3.10 Rate limits and bot checks
- One shared middleware limits per IP and per account: email-code send and verify, notify-me, `/activate` user-code entry, device-code polling (answering `slow_down`), description-code checks, checkout creation, crash uploads and visit logging.
- Turnstile protects the notify-me and email-code forms.

---

## 4. Data model: the database itself enforces the money and referral rules

Conventions: money is `bigint` US cents; times are `timestamptz` in UTC; IDs are time-ordered UUIDs. Emails are stored lowercased plus a normalized form (plus-tags and Gmail dots removed) used for uniqueness. IP addresses and bank-account numbers are stored only as keyed hashes (HMAC) with a key version.

### 4.1 Core tables

| Area | Table | Key columns |
|---|---|---|
| People | `users` | id, email, email_normalized, created_at, deleted_at |
| | `oauth_identities` | user_id, provider (twitch, google), provider_subject, scopes granted. No OAuth tokens are stored (10.6). |
| | `terms_acceptances` | user_id, document (creator, buyer, privacy, eula), version, accepted_at |
| | `creators` | id, user_id, handle, tier (full, limited), status, invite_unlocked_at, activated_at, paused_until, first_payout_at |
| | `channels` | creator_id, platform (twitch, youtube), platform_channel_id, verified_via (oauth, description_code), verified_at, refreshed_at |
| | `creator_codes` | code, creator_id, is_primary, created_at |
| | `referrals` | referred_creator_id, referrer_creator_id, captured_via, locked_at, corrected_at, correction_reason |
| | `referral_voids` | referred_creator_id, reason, confirmed_by, at (PROPOSED P33) |
| Leads and messages | `leads` | id, email_normalized, name, form_date, import_batch_id, channel_url_hint, mx_ok, status, creator_id |
| | `suppressions` | email_normalized, reason (unsubscribe, bounce, complaint, manual), source |
| | `messages` | id, recipient, creator_id, lead_id, kind (sequence, nudge, service, recap, launch), sequence_step, template_id, variant_id, idempotency_key, sent_at, gate_until, provider_id |
| | `inbound_replies` | sender, lead_id or creator_id, body (encrypted), classification (JSON, including confidence), model, human_label |
| | `message_variants` | step, slot, body_template, status (draft, approved, retired), approved_by |
| | `funnel_events` | subject_id, event, occurred_at, source, variant_id |
| Commerce | `games` | slug (permanent), title, list_price_cents, refund_window_days, refund_max_play_minutes, publisher_id, igdb_id, twitch_category_id, status |
| | `publishers` | id, name, is_group |
| | `orders` | buyer_user_id, game_id, creator_code_id, code_source (link, typed, none), tracking_tag, status, checkout_attempt, list/discount/price/tax/total/fee/n cents, fee exchange rate, Stripe IDs, radar_risk_level, card_fingerprint, ip_hmac, device_id, withdrawal_consent_at, attribution, snapshot (JSON) |
| | `entitlements` | user_id, game_id, kind (purchase, creator, playtest, review), order_id, status |
| | `refunds` | order_id, stripe_refund_id, amount_cents, tax_cents, path (self_serve, review, auto_approved), status, reason |
| | `disputes` | order_id, stripe_dispute_id, status, amount_cents, fee_cents, evidence_submitted_at, outcome |
| | `stripe_events` | event_id, type, payload, processed_at |
| | `api_idempotency` | scope, key, request_hash, response |
| Ledger | `ledger_entries` | entry_group_id, order_id, kind, account_type (creator, publisher, platform, company_cost), account_id, line, amount_cents (signed), reverses_entry_id, source_entry_id, idempotency_key, available_at |
| | `creator_boosts` | creator_id, slot, order_id |
| | `hold_events` | ledger_entry_id, creator_id or order_id, action (place, release), reason, actor |
| Payouts | `payout_profiles` | creator_id, version, bank details (encrypted, key_version), account_hmac, payout_name, country, sanctions_checked_at, verified_at |
| | `payout_batches` | period, status (draft, approved, exported, closed), file_sha256 |
| | `payouts` | batch_id, creator_id, amount_cents, status (included, exported, paid, failed), bank_reference |
| | `payout_items` | payout_id, ledger_entry_id, released_at |
| Game | `device_codes` | user_code, device_code_hash, game_id, platform, device_name, status, expires_at, approved_by |
| | `devices` | install_id, user_id, game_id, platform, first_seen, last_seen |
| | `licence_tokens` | jti, kid, entitlement_id, install_id, issued_at, expires_at, revoked_at |
| | `releases` | game_id, platform, channel (stable, playtest, early), version, manifest_seq, required, min_supported, size_bytes, sha256, hash_verified_at, object_key, manifest, signature, key_id |
| | `play_sessions` | session_id (client UUID), entitlement_id, install_id, version, covered (multirange of minutes), last_seq |
| | `game_events` | event_id (client UUID), entitlement_id, type, chapter_id, occurred_at |
| | `crash_reports` | install_id, version, platform, signature_hash, log_object_key |
| Monitoring | `live_status` | creator_id, platform, is_live, since, maybe_live_until |
| | `streams`, `videos` | creator_id, platform ID, game_id, timing, evidence, link_status, refreshed_at |
| | `visits` | code_id, tracking_tag, game_id, occurred_at, ip_hmac, key_version, device_hash |
| | `command_hits` | code_id, command, minute, count, verified |
| | `notify_signups` | game_id, email_normalized, creator_code_id, confirmed_at, ip_hmac |
| | `overlay_tokens` | creator_id, token_hash, revoked_at |
| Support | `support_threads` | buyer_user_id, order_id, messages, answered_by (assistant, founder), status |
| Ops | `runtime_switches` | name, is_on, changed_by, changed_at |
| Audit | `audit_log` | actor, action, entity, before, after, reason, at |

### 4.2 Constraints that enforce the rules

| Rule | How the database enforces it |
|---|---|
| One referrer ever (T48) | `referrals.referred_creator_id` is the primary key. |
| A referrer is never their own recruit | `CHECK (referrer_creator_id <> referred_creator_id)`. A trigger also requires the referrer to have signed up earlier, which makes cycles impossible. |
| Referral is locked | The application's database role has no UPDATE or DELETE on `referrals`. A correction goes through a `SECURITY DEFINER` function owned by a separate role. It checks the 30-day and no-credited-sale conditions and writes `audit_log` in the same transaction. |
| Voids are permanent (P33) | `referral_voids` is insert-only and written only by a definer function that records the confirming founder. |
| Unique code, never expires (T8) | `creator_codes.code` is case-insensitive UNIQUE with a format CHECK. A trigger blocks DELETE. A partial unique index allows one primary code per creator. The application role cannot change `creator_id`; only a definer function that enforces the P13 reassignment conditions can. |
| One channel, one creator | UNIQUE (platform, platform_channel_id). |
| Append-only ledger | A trigger raises on UPDATE or DELETE of `ledger_entries`, `hold_events`, `funnel_events`, `referral_voids` and `audit_log`. The application role has only INSERT and SELECT on them. |
| Lines sum correctly | A deferred constraint trigger checks each entry group at commit: a sale group sums to the order's N, a boost or void group to 0, a reversal group to minus the reversed N. |
| No over-reversal | A trigger rejects a reversal that would take any original line past zero. |
| Idempotency | UNIQUE `ledger_entries.idempotency_key`; `stripe_events.event_id` primary key; `api_idempotency (scope, key)` primary key; `game_events.event_id` and `play_sessions.session_id` primary keys. |
| One copy per account per game (T53) | Partial UNIQUE (buyer_user_id, game_id) on `orders` where status is created, paid, partially refunded or disputed; the same on active purchase `entitlements`. Including `created` stops two parallel checkouts from both being paid. A `created` order expires with its Checkout Session. |
| At most 5 boosts (T18) | `creator_boosts` primary key (creator_id, slot) with `CHECK (slot BETWEEN 1 AND 5)` and UNIQUE (order_id). |
| At most 1 nudge per 14 days (T32) | `EXCLUDE USING gist (creator_id WITH =, tstzrange(sent_at, gate_until) WITH &&) WHERE (kind = 'nudge' AND sent_at IS NOT NULL)`. The application sets `gate_until` to `sent_at` plus `nudge_min_gap_days`, because adding an interval inside the constraint is rejected (it is not immutable). |
| At most 3 pre-engagement emails (T31) | UNIQUE (lead_id, sequence_step) with `CHECK (sequence_step BETWEEN 1 AND 3)`. |
| At most 3 approved variants (T34) | Partial UNIQUE (step, slot) where status = approved, with `CHECK (slot BETWEEN 1 AND 3)`. |
| One notify-me credit per email per game | Partial UNIQUE (game_id, email_normalized) where confirmed; the first confirmed sign-up keeps the credit. |
| A line is paid out once | Partial UNIQUE (ledger_entry_id) on `payout_items` where released_at is null. |
| Updates never go backwards | UNIQUE (game_id, platform, channel, manifest_seq), and a trigger requires each new manifest to have a higher sequence than the latest. |

Rules that the database cannot express (attribution, refund eligibility, the message gate) live in `packages/domain` and are covered by the acceptance tests in section 16.

---

## 5. Money and ledger: every sale splits N exactly, and nothing is ever edited

### 5.1 The ledger records allocations; cash is reconciled separately
- Each paid order gets one allocation group: lines for the streamer, the referrer, the platform and the publisher that sum to N.
- Cash amounts (total charged, tax, Stripe fee) live on the order and are matched to Stripe (5.7).
- Costs the company bears (unreturned fees, dispute fees, absorbed referrer reversals) are lines on a `company_cost` account. They sit outside N, so they never touch streamers.
- A change is always a new line that points to the line it changes.

### 5.2 Normal sale, step by step
`rhu(a, b)` means a divided by b, rounded half-up to a whole cent.

1. Take the list price L from the game.
2. If a valid code is applied: discount = rhu(L x `code_discount_bps`, 10,000); price P = L - discount. Otherwise P = L.
3. Stripe Tax returns the tax T; Stripe reports the total charged A. Both are in US dollars. Where tax is added at checkout, A = P + T. Where it is included in the price, A = P and T comes out of it.
4. Read the actual card-processing fee F from the charge's balance transaction: the `stripe_fee` part of its fee details, which includes any international-card surcharge. If the Stripe account settles in another currency, convert F to US cents at the balance transaction's exchange rate. **PROPOSED P2:** other Stripe charges (the Stripe Tax fee, optional Radar add-ons), VAT that Stripe charges on its own fees, and currency-conversion costs are company costs and do not reduce N. The accountant confirms the VAT and conversion treatment.
5. N = A - T - F. If N is zero or less, post nothing and flag the order.
6. Decide attribution (6.2). Possible results: credited, self_purchase, no_code, free_copy.
7. If credited: streamer line S = rhu(N x `creator_bps`, 10,000). Otherwise S = 0.
8. If credited and the streamer has a referrer whose referral is not voided (`referral_voids`, P33): referrer line R = rhu(N x `referral_bps`, 10,000) and the platform line is 0. Otherwise R = 0 and platform = rhu(N x `platform_bps`, 10,000).
9. Publisher = N - S - R - platform.
10. Post the group with idempotency key `alloc:<order_id>`. Every line gets `available_at` = paid time + the order's refund window.

One level is guaranteed by construction: R is computed only for the order's own streamer, carries `source_entry_id` pointing at S, and the code never looks up a referrer's referrer.

### 5.3 Launch boost: a top-up posted at clearing
A clearing job runs hourly. When a credited sale reaches `available_at`, it gets a boost if all of these hold: no refund or open dispute, no fraud hold, a buyer distinct from the buyers of the streamer's earlier boosted sales, and a free boost slot.

- Top-up = rhu(N x `boost_creator_bps`, 10,000) - S. Post +top-up to the streamer (line `boost`) and -top-up to the publisher. The group sums to 0. Claim the slot in `creator_boosts` in the same transaction (idempotency key `boost:<order_id>`).
- Why a top-up and not "add 20%": separately rounded 30% and 20% can miss the half-up 50% by a cent. At N = $8.01, 30% is $2.40 and 20% is $1.60, but 50% is $4.01. The formula always lands on the decided rounding.
- The boost line clears as soon as it is posted.
- **PROPOSED P3:** a boosted sale that is later reversed does not give its slot back, and a sale with a partial refund is not eligible.

### 5.4 Worked horror example
Assumptions: no sales tax; card fee estimated at 4.9% + $0.27 (an illustrative estimate only). The buyer pays $26.99, the estimated fee is $1.59, N = $25.40.

| Case | Streamer | Referrer | Platform | Publisher | Group keeps |
|---|---|---|---|---|---|
| Normal | $7.62 | none | $1.27 | $16.51 | $17.78 |
| Referred | $7.62 | $1.27 | $0 | $16.51 | $16.51 |
| Boosted | $12.70 | none | $1.27 | $11.43 | $12.70 |
| Boosted and referred | $12.70 | $1.27 | $0 | $11.43 | $11.43 |

The boost top-up here is $5.08. Other reference points with the same fee estimate:
- Cozy at the $9.99 placeholder: buyer pays $8.99, N $8.28, streamer $2.48, group $5.80.
- SZR at the $12.99 placeholder: buyer pays $11.69, N $10.85, streamer $3.26 (325.5 cents rounds up), group $7.59.
- Horror with no code: N $28.25, all kept by the group. For comparison, Steam at $29.99 leaves $20.99.

All of these are test fixtures (acceptance test 1).

### 5.5 Refunds and disputes

**PROPOSED P4, refund and dispute handling:**
- v1 issues full refunds only, from self-serve and from the console.
- A partial refund or partial dispute that still arrives (for example one issued in Stripe's dashboard) puts a hold on all of the order's lines and goes to the founder queue. Nothing is posted until partial reversals are built (below).
- A referrer line that sits in an exported payout batch is treated as paid, so its reversal is absorbed too.
- The licence is suspended while a dispute is open. The entitlement is revoked when a dispute is lost.
- Once partial refunds are built, a buyer keeps the game after a partial refund.

**Full refund** (key `refund:<stripe_refund_id>`, posted when the refund succeeds):
1. Post a reversal for every line of the sale group and of any boost group, each pointing at its original.
2. If the referrer line is already paid (T23) or sits in an exported payout batch (P4), its reversal goes to `company_cost` (line `referrer_absorbed`) instead of the referrer.
3. Record the unreturned fee F on `company_cost` (line `unreturned_fee`). It is outside N.
4. Revoke the entitlement and its licence tokens.
5. If Stripe later reports that the refund failed (`refund.failed`), post a group that negates the reversal line for line and restore the entitlement.

**Partial refunds, built when the first one is needed.** The design is fixed now so the numbers are settled:
- Stripe's Refund object has no tax field, so tax refunded is computed: cumulative tax refunded = rhu(total refunded so far x T, A). The pre-tax amount refunded r = refund - tax refunded.
- Work with cumulative amounts, so the last refund closes every line exactly. For each line: target reversal = rhu(line x total r so far, A - T), where A - T is the pre-tax amount charged; post the target minus what was already reversed. Do the same for N; the publisher line takes the remainder. Because the base is A - T, the lines net to zero whether prices include tax or not.
- The company absorbs r minus the reversed N, which is the fee's share.
- Example on a normal horror sale (A - T = $26.99): a $10.00 refund reverses N by $9.41 (streamer -$2.82, platform -$0.47, publisher -$6.12) and the company absorbs $0.59. Refunding the other $16.99 later reverses -$4.80, -$0.80 and -$10.39, and the company absorbs $1.00. In total the company absorbs $1.59, exactly the fee, and every line nets to zero.
- Reconcile the computed tax against Stripe Tax's reversal records where they exist, and add a test fixture with non-zero tax.

**Disputes:**
- Funds withdrawn: post the same reversal as a full refund (a partial dispute follows P4), key `dispute:<id>:withdrawn`. Post the dispute fee on `company_cost` from the dispute's balance transactions, which carry the actual fee, not from a constant. Suspend the licence (P4).
- Won (funds reinstated): post a group that negates the dispute reversal line for line, key `dispute:<id>:reinstated`. Each line returns to the account it left, so an absorbed referrer part goes back to `company_cost`. A returned fee is posted from its balance transaction. Restore the licence.
- Lost: nothing more to post. The entitlement is revoked (P4).

Reversal amounts are rounded half-up on their size, then made negative. A reversal line's `available_at` is the later of now and its original line's `available_at`. A refund inside the window therefore nets to zero while still pending, and a refund after clearing reduces the next payout at once.

### 5.6 Balance states shown to streamers

| State | Meaning | Moves to |
|---|---|---|
| Pending | A sale line inside its refund window | Cleared, Held or Reserved on its date; or Reversed |
| Cleared (available) | Past its window, not held, not reserved, not in a payout | In payout |
| Held | A line under an active hold: referral identity check, fraud review, elevated Radar risk (13), dispute-rate freeze, partial refund awaiting handling (P4) | Cleared when released |
| Reserved | Past its window but not yet usable for the first payout under T25 (7.1) | Cleared when the rule is met; the state disappears after the first payout |
| In payout | Included in an approved or exported batch | Paid, or back to Cleared if the transfer fails |
| Paid | The bank transfer is confirmed with a reference | (final) |
| Reversed | A line cancelled by a reversal; both lines stay visible with the reason | (final) |
| Negative balance | The streamer's cleared total is below zero after reversals of paid lines | Netted against later earnings automatically; never debited (T23) |

A referral line follows its source sale's Pending state, then stays Held until the identity check passes (12.3).

### 5.7 Reconciliation with Stripe and the bank
- **Daily Stripe sync.** The worker pages through Stripe balance transactions since its last cursor and stores them. Each is matched to an order, refund or dispute by Stripe ID. Unmatched items on either side go to the founder queue.
- **Per-order checks.** Total and tax match Stripe; the fee matches the balance transaction; N = A - T - F; the allocation group sums to N; reversals match their refunds and disputes.
- **Nightly ledger invariants.** Every paid order has exactly one allocation group. No streamer line exists on self-purchase, no-code or free orders. Referral lines exist only where a `referrals` row exists, no void exists, and the source line belongs to the recruit. No streamer has more than 5 boost lines.
- **Money in and out of the bank.** While volumes are small, a founder matches each Stripe payout to its bank credit and marks each creator payout paid with its bank reference (7.2). Exported payouts still unpaid after 7 days (default) are flagged. Automatic bank-statement matching is added only if this becomes a burden.
- **Ledger export for the accountant.** An on-demand CSV for any date range, per publisher and for the platform: gross, tax, fees, refunds, disputes, streamer commission, boosts, referral shares and company costs. Any filing period works, whether monthly, quarterly or yearly. A formatted report is built only if the accountant asks for one.

---

## 6. Commerce: Stripe Checkout with server-side codes and an order snapshot

### 6.1 Checkout flow
1. A viewer lands on `/games/<slug>?code=MAYA`. The code is kept in the session and shown as "Code MAYA applied" with the T9 discount and a "remove code" button. While a link-applied code is locked, there is no free-text code field, so coupon extensions have nothing to fill.
2. The buyer enters an email and a 6-digit code sent to it. This creates or signs in the buyer account (**PROPOSED P5**). The account is needed anyway for activation and refunds, and it lets us block a second copy before payment.
3. The server validates the code (6.2) and checks that this account doesn't already own the game. A buyer has at most one open order per game: the server reuses it (expiring its earlier Checkout Session) or creates one in status `created` with its snapshot (6.3).
4. Buyers in the EU and UK tick an express-consent box: they want the download now and accept that the 14-day withdrawal right ends once it starts. The consent is stored on the order and repeated in the receipt. The lawyer confirms the wording.
5. The server creates a Stripe Checkout Session:
   - one line item at the discounted price P, with `price_data.tax_behavior` set per O6 and the product tax code for downloadable video games; automatic tax on
   - `payment_method_types: ['card']`; Apple Pay and Google Pay work through cards
   - the buyer's email; `client_reference_id` and `payment_intent_data.metadata.order_id` set to the order ID, so charges, refunds and disputes map back to it
   - `expires_at` 30 minutes ahead (default) and idempotency key `checkout:<order_id>:<attempt>`
   - **PROPOSED P6:** US-dollar prices and cards only. The discount is computed by us; Stripe promotion codes are not used.
6. Stripe collects payment with Radar (13). The order counts as paid only when the session's `payment_status` is `paid`. Asynchronous payment events are still handled, in case a method other than cards is ever switched on.
7. The buyer returns to a "thank you" page that polls until the webhook has marked the order paid, then shows the download and activation steps.

### 6.2 Code validation and attribution, server-side only
- At checkout: the code exists (case-insensitive), its streamer is not suspended, and the signed-in buyer is not that streamer. A streamer using their own code sees "You can't use your own code" and pays full price.
- After payment, before posting the ledger, the self-purchase check runs (signals and windows in section 13). A match makes the order `self_purchase` under T53, with the reason stored.
- Free review copies are entitlements of kind `review` with no order. Orders discounted 100% never reach Stripe and post nothing.

### 6.3 Order snapshot
Stored at order creation and never changed: list price, discount rate, price, code and streamer, code source (link or typed), tracking tag, the referral in force (if any), the split and boost rates, the game's refund window and playtime limit, the buyer-terms version and any withdrawal consent. Stripe amounts (total, tax, fee) and N are added once, when the order is paid. Later changes to config never touch past orders.

### 6.4 Webhooks are idempotent by design
- Events handled: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `charge.refunded`, `refund.updated`, `refund.failed`, `charge.dispute.created`, `charge.dispute.funds_withdrawn`, `charge.dispute.funds_reinstated`, `charge.dispute.closed`, `radar.early_fraud_warning.created`.
- The handler follows 3.3: verify Stripe's signature on the raw body, insert into `stripe_events` (a repeat insert does nothing), queue a job, return 200.
- Jobs fetch the current object from Stripe rather than trusting event order. Ledger posts use deterministic idempotency keys, so a retry or a duplicate cannot post twice.
- If the fee is not yet on the balance transaction, the allocation job retries later. The buyer gets the game at once either way.
- Safety net: if two paid orders still exist for the same buyer and game, the later one is refunded automatically.

### 6.5 Entitlements and downloads
- A confirmed payment grants a `purchase` entitlement at once, without waiting for the allocation (6.4). The receipt email links to the buyer's library.
- Downloads from the website and from the SDK's update prompt go through one endpoint: check the entitlement, then issue a presigned URL valid for 15 minutes (**PROPOSED P7**), signed per P34. A download that started keeps going past the 15 minutes, but resuming it after that needs a fresh URL, which the library page issues. Downloads are rate-limited per entitlement, and each one is logged for cost tracking.

### 6.6 Refunds are self-serve within the rules
The buyer's library shows a "Request refund" button. The rules engine decides:

| Situation | Result |
|---|---|
| Inside the window, licence never activated | Refund at once |
| Inside the window, server playtime under the limit, all devices synced within the last 24 hours | Refund at once |
| Inside the window, licence activated but no playtime data, or a device holding an offline token has not synced | The buyer is asked to open the game online once, then try again. Review only if there is still no data after 48 hours. |
| Outside the window or over the limit | Declined, with the "game doesn't work" and "legal rights" paths offered |
| "The game doesn't work" or "legal rights" path | Review, with crash logs and system details attached |

**PROPOSED P29:** the 24-hour sync condition and the 48-hour retry. Limits come from the order snapshot, so they can be tightened per game without affecting past buyers. An approved refund calls Stripe, revokes the entitlement and tokens, and lets the webhook post the reversal (5.5).

**PROPOSED P36, founder-queue rules (part 1):** a review-path request that no founder decides within 3 days is approved automatically, unless the buyer already had a refund or the order carries a fraud flag. A refund costs less than a lost dispute, which costs the price plus the dispute fee.

### 6.7 Disputes
- A dispute posts the reversal and the fee (5.5) and suspends the licence.
- The worker gathers evidence automatically: receipt, download log, activation and playtime records, IP country.
- **P36 (part 2):** the worker submits the evidence through Stripe's API without a founder click when the order has activation or playtime records. Orders without such records are most likely stolen cards, and the dispute is accepted. Stripe may charge a separate fee for countering a dispute (verify for the account's country); the console shows it.
- Every dispute counts toward the streamer's dispute rate (section 13).

### 6.8 Tax and the Stripe account
- Stripe Tax collects only where the company is registered. The EU and UK generally have no threshold for non-resident sellers of digital goods, and at this volume some US state thresholds will be crossed during the year. Before the first sale the accountant confirms the registration list. Stripe Tax's threshold monitoring is switched on, with a monthly alert. Untaxed sales where tax was due would overstate N and leave the company owing the tax.
- Before M2, confirm the Stripe account's country and settlement currency (a US-dollar settlement account if available), and that Stripe Tax on this account can calculate the foreign registrations the accountant chooses.

---

## 7. Payouts: monthly bank-file batches today, a provider tomorrow

### 7.1 When money becomes payable
- A line clears at its `available_at` (T24), unless it is held.
- **First payout (T25):** the batch takes only cleared lines from sales at least `first_payout_min_age_days` old at the batch cutoff. The positive lines must come from at least `first_payout_min_buyers` distinct buyers, and the total must reach `first_payout_min_cents`. **PROPOSED P30:** a distinct buyer is a separate account whose card fingerprint, email and device ID also differ. A card match alone is a weak signal, because Apple Pay and Google Pay may show a different fingerprint than the physical card. Lines that fail the age or buyer rule show as Reserved.
- **Later payouts (T26):** all cleared lines, positive and negative, are netted. If the total reaches `payout_min_cents` it is paid; otherwise it rolls over.
- A negative line (a reversal after payment) clears immediately, so it is recovered from the next earnings. A payout is never negative, and no debit instruction ever exists.

### 7.2 Monthly batch, step by step
1. On the first working day of the month (**PROPOSED P8**) the worker drafts a batch from creators who have a verified payout profile and no payout hold.
2. A founder reviews the totals, new payees, flags and the largest amounts, then approves.
3. The worker builds the bank file in the bank's bulk-payment format (O8). It decrypts bank details only for this job, stores only the file's SHA-256, and writes an audit row. The lines are now "In payout".
4. The founder makes the transfers in the bank.
5. The founder marks each payout paid with its bank reference. The lines become Paid, and the streamer gets a "Paid $X" email.

The company pays outgoing transfer fees (T27); whether to move to a payout provider earlier is OPEN (O11).

### 7.3 Failed transfers
- Mark the payout failed with the bank's reason. Its items are released back to Cleared.
- The payout profile is flagged "needs update"; the dashboard asks the streamer to fix it.
- Bank return fees are company costs (**PROPOSED P9**).

### 7.4 Collecting bank details
- The dashboard asks for payout details once the streamer has a pending sale, never by email (T27).
- It collects legal name, country and bank details in the country's format.
- Bank details are encrypted with AES-256-GCM (libsodium) under a per-row key version. The key-encryption key lives outside the database (3.6). `account_hmac` is a keyed hash of the account number, used for duplicate and identity checks.
- Profiles from countries on the company's sanctions blocklist cannot be saved, and payee names are screened as the bank requires.
- A change of bank details needs a fresh OAuth sign-in and an email confirmation, and puts a 7-day hold on the next payout (**PROPOSED P10**).
- What tax information must be collected from streamers is OPEN (O7).

### 7.5 Provider interface
```
interface PayoutProvider {
  submitBatch(payouts: PayoutInstruction[]): Promise<ProviderBatchRef>
  getStatus(ref: ProviderBatchRef): Promise<PayoutStatus[]>   // paid, failed (+reason), pending
  cancel(ref: ProviderBatchRef): Promise<void>
}
```
v1 implements `ManualBankFile`: `submitBatch` writes the file, and status comes from the founder's mark-paid action. A batch payout provider is added behind the same interface before any batch would exceed about 50 payees, since manual transfers and mark-paid do not scale to hundreds of payees a month. The ledger never knows which provider paid.

---

## 8. Game-facing API and engine SDKs: never block play, verify everything

### 8.1 Principles
- Plain HTTPS and JSON, versioned under `/v1`, described by the OpenAPI file in `packages/api-contract`. The contract is drafted in the first week of M3a, or earlier if a second developer starts SDK work sooner.
- The API is built and tested against the `sdks/*` sample projects, so it never waits for a finished game. Each game team integrates the SDK into its game through a per-game checklist, as soon as O5 says which engine it uses.
- Every POST accepts an `Idempotency-Key` header. Public endpoints are rate-limited (3.10).
- The game never stops a player because a server is down. Network failures queue data and retry with backoff.
- Each install has a random install ID. No hardware serials are collected.
- The game shows its EULA at first launch and records acceptance with the licence. The lawyer supplies the text.

### 8.2 Endpoints

| Method and path | Purpose | Auth |
|---|---|---|
| `POST /v1/game/device-codes` | Start activation. Returns device code, 8-character user code (default), verification URL, poll interval, expiry. | Game ID + install ID |
| `POST /v1/game/token` | Poll with the device code. Answers follow RFC 8628 (`authorization_pending`, `slow_down`, `expired_token`). After the buyer approves on `/activate`, returns a licence token and a refresh token. | Device code |
| `POST /v1/game/token/refresh` | New licence token if the entitlement is still active. | Refresh token |
| `GET /v1/game/{game}/manifest?platform=&channel=&version=` | Signed release manifest (8.4). | Licence token |
| `POST /v1/game/{game}/downloads` | Entitlement check, then a short-lived presigned URL for the requested file (6.5). | Licence token (web session on the website) |
| `POST /v1/game/sessions` | Start a play session (client session UUID, version, platform, start time). | Licence token |
| `POST /v1/game/sessions/{id}/heartbeat` | Every minute: sequence number and client time. | Licence token |
| `POST /v1/game/sessions/{id}/end` | End a session. | Licence token |
| `POST /v1/game/sessions/batch` | Upload sessions recorded offline. | Licence token |
| `POST /v1/game/events` | Chapter and checkpoint events, batched, idempotent by event UUID. | Licence token |
| `POST /v1/game/crashes` | Crash metadata; returns a presigned upload URL for the log in `crash-logs`. The URL signs the declared `Content-Length`, and the server caps the declared size. | Licence token, or install ID before activation (rate-limited) |
| `GET /v1/game/creator-badge` | Badge settings for a creator licence: text, code, site, position, size, opacity, on/off, sale flash on/off. | Creator licence token |
| `GET /v1/game/creator-badge/events?since=` | Anonymous sale events for the badge, polled every 30 seconds (default). | Creator licence token |

The website side of activation is `/activate`. The signed-in buyer types the user code and sees the game, platform and device name before approving, which makes device-code phishing harder. User-code guesses are rate-limited.

### 8.3 Licence tokens and offline play
- The licence token is a signed JWT holding the entitlement, game, kind (purchase, creator, playtest, review), install ID and expiry. The algorithm is pinned to RS256; anything else is rejected.
- It is signed with a licence key that is separate from the release key and carries a key ID (`kid`). The SDK ships with the current and the next licence public keys, so the key can rotate. The SDK checks the signature offline.
- **PROPOSED P11:** tokens are valid offline for 30 days and refresh silently whenever the game is online and the token is over a day old; at most 3 active devices per entitlement.
- When the token is near expiry and the game is offline, the SDK asks the player to go online once. A revoked entitlement (refund, lost dispute) gets no new token.
- Offline sessions, events and crash logs are queued locally (bounded to 30 days) and uploaded on reconnect.

### 8.4 Release signing and update integrity
- `tools/release-cli` runs on a founder's or build machine. It computes the SHA-256 of the build, uploads it (multipart, because a single upload is capped at 5 GB), writes the manifest, signs it with the company's release key, and uploads the signed manifest.
- A worker job reads the stored object once and checks its SHA-256 against the manifest. A release cannot be published until this passes.
- The signature covers the exact manifest bytes, sent as `{payload_b64, sig_b64, key_id}`, so no engine has to re-serialize JSON before checking it.
- The manifest holds: version, required flag, minimum supported version, size, notes, SHA-256, `issued_at`, `expires_at` and a `manifest_seq` that only goes up. The SDK rejects a manifest with a lower sequence than the last one it accepted, so an old signed manifest cannot be replayed. A rollback by the company is a new manifest, with a higher sequence, that points at the older build.
- **PROPOSED P12:** the release key is RSA-3072, signing with RSASSA-PKCS1-v1_5 and SHA-256. It stays offline (hardware token or encrypted file on the release machine) and never reaches the servers. Every manifest carries a key ID, and the SDK ships with the current key and a next key, so the key can rotate. Both the release key and the licence key are created in a key ceremony at the start of M3a, with two offline copies held by two founders (3.9).
- RSA with PKCS#1 v1.5 is chosen because all three engines can verify it without extra native code: .NET's RSA class, the OpenSSL that Unreal bundles, and Godot's `Crypto.verify`. In Unity, load the key with `RSA.ImportParameters` and keep the crypto code from being stripped (`link.xml`). Confirm Godot and Unity in the M3a spike.
- **The v1 update flow:** the SDK verifies the manifest, tells the player a new version exists (and whether it is required), and opens the signed download URL (T59) in the browser, or the library page if that URL has expired. The browser download is what macOS and Windows check, so code signing works as intended (8.7). Any failure leaves the current version running. An in-game downloader and installer is later work (M5).
- On Windows, the installer installs per user under `%LOCALAPPDATA%`, so updates need no administrator prompt.

### 8.5 Playtime is counted once per licence
- Each live heartbeat marks one minute, stamped with the server's receive time, in the session's `covered` multirange. Offline batches carry client times and are checked as below.
- The licence total is the length of the union of all its sessions' minutes. Overlapping sessions on two devices, replayed heartbeats and re-sent offline batches therefore add nothing.
- Offline batches are accepted only for periods inside the token's validity and are capped at real elapsed time.
- A heartbeat updates one session row, so storage grows with sessions, not minutes. At scale `play_sessions` is partitioned by month (M5).

### 8.6 What each SDK contains
All three implement the same modules and pass the same conformance suite in `sdks/conformance`. M3a builds the SDK for the engine of the first game to ship; M3b adds the others.

| Module | Unity (C#) | Unreal (C++) | Godot (GDScript) |
|---|---|---|---|
| Packaging | UPM package + sample scene | Engine plugin + sample map | Addon in `addons/` + sample scene |
| HTTP | UnityWebRequest | FHttpModule | HTTPRequest node |
| Signature check | .NET RSA (`ImportParameters`) | Bundled OpenSSL | `Crypto.verify` |
| Token storage | OS-protected storage where available; otherwise an encrypted file tied to the install ID | Same | Encrypted file tied to the install ID |
| Activation UI | Prefab showing the user code, URL and EULA | UMG widget | Scene |
| Updates | Manifest check, prompt, open the download in the browser | Same | Same |
| Telemetry | Sessions, heartbeats, offline queue | Same | Same |
| Chapters | `StreamerPay.Chapter("ch3")` | `UStreamerPay::Chapter` | `StreamerPay.chapter("ch3")` |
| Crashes | Detect an unclean shutdown (a session with no end); upload the previous `Player.log` on next launch | Same, with the previous game log | Same, with `user://logs/godot.log`; Godot 4.5's logger hook also captures script errors |
| Badge | Overlay widget, hotkey toggle, `SetBadgeVisible(false)` for cutscenes | Same | Same |

Native crash dumps are not collected in v1. Logs answer the refund question ("does the game crash for this buyer?"), which is what the founders need.

### 8.7 Signing the builds themselves (PROPOSED, owner question open: O4)
- **Mac** (Unity and Godot games only, T6): every Mac build should be signed with the company's Developer ID certificate, built with the hardened runtime, notarized by Apple and stapled. Otherwise macOS blocks the game when a player opens it after a browser download.
  - Godot's macOS export has signing and notarization settings and can use `rcodesign`, which also runs on Linux CI.
  - Unity builds are signed with Apple's tools after the build (`codesign`, then `notarytool` and `stapler`; the older `altool` is retired). Unity's Mono builds need hardened-runtime entitlements that allow JIT or unsigned executable memory and disable library validation.
  - None of the engines supplies the certificate; that needs the company's Apple Developer account.
- **Windows:** unsigned installers trigger a SmartScreen warning on the first browser download. An OV code-signing certificate before the public launch reduces this as the certificate builds reputation. OV keys must now live on a hardware token or HSM, so CI signs through a cloud HSM signing service. An EV certificate no longer gets instant reputation. Microsoft's cloud signing service does not accept UAE companies. The private pilot may ship unsigned.

---

## 9. Creator product: a working code in one session, then tools that sell without effort

### 9.1 Sign-up
1. The streamer clicks "Sign in with Twitch" or "Sign in with Google (YouTube)".
   - Twitch asks only for `user:read:email`.
   - Google asks only for `openid email profile`. These scopes need brand verification only, with no user cap and no "unverified app" warning. The YouTube channel is verified with the description code (T35): the streamer pastes their channel URL, we show a code such as `SP-7K2Q`, they add it to the channel description, the public API confirms it, and they can remove it.
   - Google's verification for `youtube.readonly` is submitted in M1b. Once granted, that scope is requested later through incremental authorization, to find the channel without the description code. The Google app is published, not left in "Testing" status.
2. One screen shows the code, a five-line summary of the terms and an "I agree" button. The summary uses the pitch wording (T20) and says it is free to join. The accepted terms version is recorded; a new version asks for acceptance again at the next sign-in.
3. The dashboard opens with the code, the game links and the tagged-link maker (9.4).

Behind the scenes: a lead with the same email moves to "signed up"; a referral code carried through sign-in triggers the confirm-and-lock step (12.1); monitoring subscriptions are created (10.1, 10.2).

**PROPOSED P13, code and link rules:**
- The code is the channel name in capitals, letters, digits and underscore, 3-20 characters. If another platform's channel already holds it, a platform letter or digit is added. No word list applies: a name the platform accepted is used as written (owners' decision, 2026-12-09, replacing "a profanity and reserved-name list applies").
- If a well-known channel's name was taken by someone else, an admin may reassign the code only before it has any credited sale, through the database function in 4.2.
- Game slugs are neutral and permanent (`/games/horror`, `/games/cozy`, `/games/szr`). Display names can change with O1 without breaking any link in an old video.

**Optional call (T35).** The dashboard shows a "Book a 15-20 minute call" card only to top-fit creators. It links to a founder's booking page; there is no calendar integration. **PROPOSED P35:** top-fit means full tier and either at least 1,000 followers or subscribers, or at least 50 average viewers over their tracked streams.

### 9.2 Automatic approval and the limited tier (PROPOSED P14, all of this subsection)
- A channel is "full" if it is at least 30 days old and has at least one stream or video in the last 60 days. Anything else, or any fraud signal, is "limited".
- Limited-tier streamers have working codes and links and earn commission normally. They get no playtest builds and no "Live now" slot. Their first payout gets a founder review only if a fraud flag exists, as for everyone else.
- A limited streamer moves to full automatically after activation plus one cleared sale from a distinct buyer.
- Playtest builds (T36) go only to streamers with a verified channel who are full tier.

### 9.3 Codes, links and tagged links
- Game links and the `/c` page apply the code.
- The tagged-link maker adds `&s=<tag>` per placement. Once a video is detected, the dashboard offers "copy link for this video", tagged with its video ID.
- Visits are logged per code and tag. Tags feed per-content statistics only.

### 9.4 Dashboard contents
- Code, links, tagged-link maker, kit (9.9)
- Before launch: notify-me counter per game
- Money: balances by state (5.6), a sale list (game, date, state, reversal reason; no buyer data), and the payout bar (9.10)
- Content: detected streams and videos with link health and credited sales per content item
- Tools: chat-bot lines (from M1b), overlay URL with "regenerate" and in-game badge settings (from M4)
- Invite card: locked or unlocked, invite link, combined referral total
- Optional-call card for top-fit creators (9.1)
- Settings: email preferences, one-click pause, payout details (shown once money is pending), terms, data export, account deletion

### 9.5 Notify-me lists
- Each game page shows "Notify me at launch". The viewer's email gets a confirmation link (double opt-in). The form is protected by Turnstile and rate limits (3.10).
- The credit goes to the code in the viewer's session. The first confirmed sign-up for an email and game keeps it.
- Counting rules: normalized emails and a disposable-domain blocklist.
- The dashboard counter shows confirmed, unique sign-ups. Streamers never see the emails.
- At launch each confirmed sign-up gets one email with the crediting streamer's code link, sent in throttled batches (Launch gate, 15). The code on the order still decides commission. The consent covers that launch email; every email has an unsubscribe link.

### 9.6 In-game badge
- Shown only under a creator licence. Text comes from the API (for example "Code MAYA - streamerpay.example"), so no discount figure is baked into old videos.
- Settings: position, size, opacity, on/off from the dashboard, and a hotkey in game. Games hide it during cutscenes with one SDK call.
- **PROPOSED P15:** a small "affiliate" tag is part of the badge as disclosure. An optional sale flash, driven by badge sale events, is off by default.

### 9.7 OBS overlay
- The URL is `/o#<token>` with a 128-bit random token, stored hashed. The token sits after `#`, so it never reaches a server or its access logs. The page posts the token once and gets a short-lived ticket.
- The page then polls `GET /o/events?since=<cursor>` with the ticket every 5-10 seconds (default), with an ETag and `Cache-Control: no-store`. The server caches each creator's answer for 1 second. This meets the 60-second target in M4.
- The page sends `Referrer-Policy: no-referrer` and `noindex`, loads no third-party scripts, and the logs redact `/o` and `/join` tokens.
- Events: an anonymous alert ("Someone just got <Game> with code MAYA") and a counter (this stream, today, all time; the streamer chooses which). "This stream" follows the live status (10.1, 10.2); streamers can also press reset.
- Rules: fire only after the attribution check and the Radar check (13) pass; several sales close together become one alert (default); test alerts are labelled TEST; regenerate the URL in one click. The payload schema has no price, country or earnings fields at all.
- Before launch the overlay can show confirmed notify-me sign-ups instead (PROPOSED, part of P15).

### 9.8 Chat endpoints
- `GET /chat/<code>/game`, `/chat/<code>/code`, `/chat/<code>/earn` return plain text under 200 characters. Nightbot uses `$(urlfetch URL)`; StreamElements uses `${customapi.URL}`.
- `!game` follows the live Twitch category; otherwise it uses the game of the latest detected content; otherwise it returns the `/c` page.
- `!earn` returns the invite link once unlocked; before that, the plain sign-up page with no referral credit.
- Every reply says "<streamer> earns a commission". Replies are cached for 30 seconds (default).
- Anyone can call these URLs, so a hit counts as evidence (activation, invite unlock) only when Nightbot's channel header matches the streamer's channel. Hits without a verifiable header count in statistics only.

### 9.9 Personal page and kit
- `/c/<handle>`: avatar, channel link, the three games with the code applied (or notify-me before launch), latest detected videos, and a Twitch live embed when live (the embed needs our domain as its `parent` parameter). Checkout shows "Supporting: MAYA". The footer carries the referral link once unlocked.
- Kit, per streamer and game: static Twitch panel art per game with the code as text beside it, a title template (for example "<Game> ep. 3 | !game"), a YouTube description block with the tagged link and the disclosure line, pinned-comment text, and an on-screen code card for Shorts. The disclosure covers both commission and free copies.
- A disclosure guidelines page explains how to disclose commission and referral earnings. The kit and the terms link to it.

### 9.10 After-stream recap and payout bar
- Triggered 60 minutes after a Twitch stream ends, or when a YouTube video is detected (**PROPOSED P31:** the 60-minute delay and the 5-stream average below).
- Content: credited sales and money pending from the stream window, compared with the streamer's average over their last 5 tracked streams; the payout bar line; any link fix text.
- Always in the dashboard; by email unless switched off. Several recaps on one day merge into one message.
- **Payout bar before the first payout:** it shows the larger of two numbers, the sales still needed to reach $25 and the distinct buyers still needed to reach 3, plus the date the oldest sale turns 30 days old. "N more <game> sales" uses the streamer's own average credited amount per sale for that game, from the ledger.
- **After the first payout:** cleared plus pending against the $50 minimum, and the next batch date.

### 9.11 Perks
- **PROPOSED P16:** a "proven seller" has at least $100 of cleared commission from distinct buyers.
- Proven sellers can opt in to early builds, published on a separate `early` release channel, and to the "Live now" slot on game pages. The slot links to the channel and never applies the code. The `playtest` channel stays for the pre-launch playtests (T36, P14).

### 9.12 Not in v1
T47 applies. **PROPOSED P17**, also not in v1: a YouTube live embed on `/c` pages, a shared community goal bar, raid prompts, automated Discord, an in-game sale pop-up beyond the badge flash, and buyer messages on stream.

---

## 10. Stream monitoring and activation: detect our games only, and fix missing links within the hour

Monitoring and detection ship in M1b, before the games exist (T4), so they are proven by the time playtest streams start.

### 10.1 Twitch
- **Subscriptions.** At sign-up, create EventSub webhook subscriptions for `stream.online`, `stream.offline` and `channel.update` on the streamer's channel, using an app access token and a callback on HTTPS port 443. For users who authorized our app these cost nothing against EventSub's limit (default 10,000). If that limit is ever reached, even free subscriptions fail.
- **Messages.** Verify each message's HMAC signature and reject replays (a message ID already seen, or a timestamp over 10 minutes old). Answer `webhook_callback_verification` by returning the raw `challenge` as plain text. Handle `revocation` messages.
- **Leaving users.** Subscribe to `user.authorization.revoke` for our client ID. When a user revokes access, delete their subscriptions and monitoring data.
- **Daily reconcile.** Compare our list with Get EventSub Subscriptions and recreate anything missing.
- **On `stream.online`:** set `live_status`, then call Get Streams for the category and title. If they are still empty, retry after 30-60 seconds (default). Open a `streams` record only if the category is one of our games, or the title contains the code or a game name. Otherwise store nothing beyond `live_status`.
- On `channel.update`: catch category switches mid-stream. On `stream.offline`: close the record and schedule the recap and the activation check.
- Every 10 minutes (default), Get Streams filtered by our category IDs catches missed webhooks for our streamers. Data about other channels is used only as a count and not stored.
- **IGDB:** each game's IGDB ID and Twitch category ID are stored in `games`. Submit the IGDB entries the day the final names are known, because a Twitch category can take time to appear. Until a category exists, detection relies on the title, the code and session overlap.

### 10.2 YouTube
- **Subscriptions.** Subscribe each verified channel's upload feed at the WebSub hub with a secret. Verify each notification's signature (the `X-Hub-Signature` header, HMAC-SHA1). Leases last about 10 days; renew each at half its life.
- **On a notification** (new upload or edit): one `videos.list` call (1 quota unit) with snippet, content details and live-streaming details. Never use `search.list`, which costs 100 units.
- **Is it ours?** The video counts as ours if the title, description or tags name a game, or the streamer registered it, or a creator-licence play session ran in the prior 14 days (default). Otherwise discard it.
- **Live detection.** If the video has started but not ended, or YouTube marks it live or upcoming, set `live_status` and re-check that one video every 5 minutes (default) until it ends. It is not confirmed that WebSub fires when a live stream starts. Until it is, the message gate treats a YouTube streamer as maybe live for 3 hours (default) after any notification.
- **Link check.** For our videos, extract the description links and confirm one lands on our domain with the streamer's code. Shorts get a code-text check instead (10.5). Link checks follow untrusted URLs, so the worker: allows only http and https; resolves DNS and blocks private, loopback, link-local and cloud-metadata addresses at every hop; follows at most 5 redirects; stops after 5 seconds or 64 KB; and stops at the first URL on our domain.
- **Daily poll.** One `playlistItems.list` call per channel on the uploads playlist catches missed notifications.
- **Quota.** The default 10,000 units a day covers a few thousand channels at this rate. More needs Google's quota audit; apply during M4.
- **Stored data.** YouTube's developer policies require stored API data to be refreshed or deleted after a set period (about 30 days; check the current wording). `videos` and `channels` rows carry `refreshed_at`, and a job refreshes or deletes them.

### 10.3 What counts as activation (applies T37)

| Platform | Our game is being played (any one) | The link works (any one) |
|---|---|---|
| Twitch | Category is one of our games; a creator-licence session overlaps the stream by at least 10 minutes; the code is in the stream title | At least one visit with the code, from a device not seen on the streamer's account, during the stream or up to 2 hours after; at least one verified `!game` or `!code` hit during the stream (9.8) |
| YouTube | The video is ours (10.2) | A description link resolves to our site with the streamer's code |

**PROPOSED P18:** the 10-minute overlap, the 2-hour window and the device exclusion. Demo and playtest content counts. The first activation records `creator.activated`. Session-overlap evidence needs creator licences, so it is added in M4; the other signals work from M1b.

### 10.4 Missing-link fix flow
1. Gameplay evidence without link evidence: a Twitch stream that ended with no link evidence, or a YouTube video of ours with no working link.
2. Within one hour, the dashboard shows a card with the exact text to paste: the tagged link for that video or stream, the code, the disclosure line, and a copy button.
3. If the message gate allows (11.4), an email carries the same text. That email is the nudge for the next 14 days.
4. If the gate blocks it, the text waits in the next recap, which is the streamer's own feed.
5. A YouTube edit notification, or the next daily poll, re-checks the video. A fixed link marks the card done and cancels queued nudges.
6. Nothing is sent when the match is ambiguous, for example when the title does not name the game.

### 10.5 Shorts
- **PROPOSED P19:** treat a video as a Short when it is 3 minutes or shorter and its `/shorts/<id>` URL opens without a redirect.
- Shorts never trigger missing-link messages. Their credit comes from the code (T44), so the kit's on-screen code card matters most here.

### 10.6 Data minimisation
- Only our games' streams and videos are stored. For everything else only `live_status` (live or not, since when) is kept, which the "not while live" rule needs.
- OAuth tokens are used during sign-in and then discarded. EventSub runs on the app token and YouTube monitoring on public data, so no Twitch or Google token is stored.
- IP addresses are stored only as HMAC hashes under secret keys rotated monthly (default). The current and previous keys are both kept, so the 30-day comparisons in section 13 still match across a rotation.
- Visits also keep a first-party device ID and a browser family. **PROPOSED P20:** raw visit rows and crash logs are deleted after 90 days; aggregates stay.
- On account closure, monitoring data is deleted; ledger records stay for as long as the accountant requires.
- Streamers see counts and amounts, never buyer identities.

---

## 11. Lead conversion and AI agents: code decides, the model only sorts and drafts

### 11.1 CSV import
1. Upload in the console. Map columns: email (required), name, form date, channel URL, notes. For the first wave a developer may run the import as a script.
2. Validate syntax, check that the domain accepts mail (MX lookup), and normalize. Drop duplicates within the file and against leads, creators and suppressions.
3. Show a preview with counts per outcome; the founder commits. Each new row records `lead.imported`.
4. If replies to the old automatic reply exist, import them (export from the mailbox). Channel URLs are pulled out with a pattern match first and the model second. They pre-fill the lead, but the channel is still verified at sign-up.

### 11.2 Pre-engagement sequence (T31)
**PROPOSED P21** sets the E1-E3 timing, the waves and the pause thresholds below.
- **E1** on day 0: quotes the form's promise and the date they signed up, gives the horror per-sale example from ledger templates in the T20 wording ("about $7.62 a copy"), says it is free to join, and has one button.
- **E2** on day 4: one new angle (build your launch list now, credited to you).
- **E3:** held for a real new-value moment, the first playtest or the launch, instead of a fixed day.
- The button goes to `/join` with a signed lead token. The page needs a click to start sign-in, so link-scanning bots never count as engagement.
- Send in weekly waves of 100-300 from the lead-mail subdomain (3.7), to protect the new domain's reputation and let each wave's results inform the next.
- A wave pauses itself when bounces exceed 3% or complaints exceed 0.1%. A founder can also pause waves with the kill switch (3.8).
- The sequence stops at engagement, sign-up, unsubscribe, bounce, complaint, or "not a streamer".

### 11.3 Reply classification with the Claude API
1. An inbound reply is stored, then a job runs.
2. A keyword pre-filter (unsubscribe, stop, remove me) suppresses the sender at once, before and independent of any model call.
3. The model receives the reply text with quoted history stripped, the lead's stage and the subject line. Nothing else about the person.
4. It must answer in a fixed JSON schema: category (interested, question, sent_channel_link, not_a_streamer, unsubscribe, hostile, auto_reply, other), channel URLs, question topics, needs_human, confidence (high, medium, low), and a one-line summary.
5. Code acts on the category:

| Category | Action |
|---|---|
| unsubscribe | Suppress (if the pre-filter missed it) |
| auto_reply | Ignore; not engagement |
| interested, sent_channel_link | Store any URLs; reply with the sign-in button |
| question | The model drafts an answer from the founder-approved answer bank; it goes to the founder queue |
| not_a_streamer | Close the lead |
| hostile, money dispute, legal, press | Founder queue |

Any human reply records `lead.engaged`.

**PROPOSED P22:** v1 sends no automatic answers to questions. Auto-sending approved answers from the bank comes after launch, once the founders have seen enough drafts to trust it.

**PROPOSED P23, model settings:**
- The T30 model through the official SDK, as single calls inside code-controlled jobs. No autonomous agent.
- Effort is set explicitly: `low` for classification, `medium` for drafting, then measured. This model cannot switch thinking off and defaults to `medium` effort, so effort is the only control.
- Structured output through `output_config.format` (the SDK's `messages.parse()` with a Zod schema). No assistant prefill and no forced tool choice; the API rejects both on this model.
- Check `stop_reason` for `refusal` and `max_tokens` before parsing. Server-side fallbacks (`fallbacks: "default"` with the `server-side-fallback-2026-07-01` beta) retry refusals on another model.
- Prompt caching on the fixed instructions and answer bank. The fixed part must reach the model's minimum cacheable length, and `usage.cache_read_input_tokens` shows whether caching works.
- Message Batches (half price) for non-urgent work such as re-labelling.
- A refusal, a schema failure, `needs_human` or low confidence sends the item to the founder queue.
- Estimated cost: about 1-3 cents per reply (about 2,000 input tokens and 500-1,000 output tokens, thinking included, at $4 and $20 per million).
- The privacy policy names Anthropic as a processor of reply text.

Founders correct labels in the weekly founder-queue review (14.2); corrected replies become the test set for prompt changes.

### 11.4 After activation: three triggers and one gate
Triggers (T33):
- **Missing link:** section 10.4.
- **Stall after a series (PROPOSED P24):** at least 2 tracked streams or videos of a game, or the final chapter event reached on stream, then nothing tracked for 14 days or twice the streamer's usual gap, whichever is longer. The message gives their earnings from that series and suggests the next game.
- **No sale after 3 streams:** 3 tracked streams or videos with gameplay and no credited sale. The message is a link-health check plus one tip from the approved bank.

Every agent-initiated message passes the gate in `packages/domain`. All checks must pass:

| Check | Source |
|---|---|
| No agent-initiated message in the last 14 days | `messages` (also the exclusion constraint) |
| The streamer is not live, and not "maybe live" on YouTube | `live_status` (10.1, 10.2) |
| Not paused, not suppressed | `creators.paused_until`, `suppressions` |
| No streamer action since the trigger was queued | `funnel_events`, sign-ins, content, link fixes |
| The message leads with their money, a specific fix, or a new opportunity | Template type, with its lead slot filled |
| Every number is a slot, every link is ours | Draft validator (11.5) |

Service messages are not nudges: receipts, "bank details needed" once money is pending, the first-sale-cleared notice, "payout sent", security notices and the recap feed. They follow the streamer's email preferences. Everything else, including announcements, is a nudge.

### 11.5 Numbers come only from the ledger
- Templates contain slots such as `{{pending_total}}`, `{{sales_count}}`, `{{per_sale.horror}}`. A function fills them from the ledger and config.
- When the model drafts or rewords a message, it may write slot names only. A validator rejects any digit, currency sign or percent sign outside a slot, and any link not on our domains. Rejected drafts go to the founder.

### 11.6 Variants, approval and learning (T34)
**PROPOSED P25, variant rollout:**
- M1a sends one founder-written, approved variant per step. Fast signals (T34) are recorded from the first send.
- A founder may add a second and third approved variant per step once weekly sends allow. Approved variants rotate equally.
- Harm retires a variant: an unsubscribe-plus-complaint rate, or a pause rate, above twice the step's average after at least 30 sends. The founder reviews results monthly.
- Model-drafted variants and adaptive allocation (Thompson sampling on the fast-signal rate) come after launch, when volume makes them meaningful.

### 11.7 Funnel stages and their automatic events
**PROPOSED P32** covers the stage definitions marked below and the metric windows in 11.8.

| Stage | Entry event | Recorded by |
|---|---|---|
| S0 Lead imported | `lead.imported` | CSV import |
| S1 Engaged | `lead.engaged`: human reply or completed sign-in | Reply classifier, OAuth callback |
| S2 Signed up | `creator.code_issued` | Sign-up flow |
| S3 Link live (P32) | `creator.link_live`: first visit from a non-creator device, or first confirmed notify-me sign-up | Visit logger, notify-me confirm |
| S4 Activated | `creator.activated` | Activation detector |
| S5 First sale | `creator.first_sale`, then `creator.first_sale_cleared` | Ledger posting, clearing job |
| S6 First payout | `creator.first_payout_paid` | Mark-paid action |
| S7 Repeat seller (P32) | `creator.repeat_seller`: a new content item at least 7 days after the first selling one, followed within 7 days by a credited sale | Content detector + ledger |
| S8 Referrer | `referral.first_recruit_activated` | Activation detector |

### 11.8 The five dashboard metrics (windows are P32)
1. **Lead engagement rate:** leads engaged within 14 days of E1, over leads whose E1 was delivered, by weekly cohort. The 72-hour rate is shown next to it, since learning uses it.
2. **Activation rate:** streamers activated within 30 days of the later of code issue and build availability, over streamers whose 30-day window has closed.
3. **First-conversion rate:** activated streamers with a conversion within 14 days, over activated streamers. Before launch a conversion is a confirmed notify-me sign-up; after launch, a credited paid order net of refunds. Shown separately.
4. **Repeat-seller rate:** streamers reaching S7 within 60 days of their first sale, over streamers whose first sale is at least 60 days old.
5. **Posting streamers per month, with credited sales per posting streamer.** This is the scale check against T2. The illustrative ramp in the requirements (not a forecast) needs roughly 330 to 1,700 posting streamers a month by Q4.

Median days to activation and referral figures sit on drill-down views.

---

## 12. Referral: one level, paid from sales only, with the recruit's earnings untouched

### 12.1 Capture and lock
- **PROPOSED P26:** the referral code travels in the `/join?ref=CODE` URL and then in the signed OAuth state, with no cookie. Nothing needs cookie consent, and a visitor who leaves can come back through the same link.
- At sign-up the recruit sees "Referred by <channel>. Their share is paid by StreamerPay and doesn't reduce your earnings" and confirms. The `referrals` row is written when the account is created and is then locked (4.2).
- Already-registered streamers cannot be referred. Leads can (T17).
- An admin correction (T48) goes through a console form that requires a reason and calls the correction function (4.2).

### 12.2 Unlock condition
- The invite link unlocks when the streamer "has gone live with their own link" (T49).
- **PROPOSED P27:** the check runs when the event happens, and only the unlock time is stored. It unlocks on a visit through their link from a non-creator device, or a verified chat-command hit (9.8), while they are live (10.1, 10.2). For YouTube creators it also unlocks on the first non-creator visit through their link, or their first confirmed notify-me sign-up. The game being streamed does not matter.
- This reading lets referrals start before the games exist, without storing streams of other games. The stricter reading (activation with our gameplay) would lock everyone out of referrals until playtest builds ship.

### 12.3 Earning, holds and the identity check
- R lines are posted with each credited sale (5.2) and follow the sale's pending period. After clearing they stay Held until the identity check passes.
- **PROPOSED P33, identity-check rules:**
  - The check compares referrer and recruit. A bank-account hash or card-fingerprint match is a hard match: the lines stay held and both accounts are flagged.
  - A payout-name, device or IP match (IP within 30 days) is a soft match, because households and streaming partners share these. The lines stay held and the case appears in the weekly founder digest (14.2). There is no automatic release on a soft match.
  - A founder who confirms a self-referral records it in `referral_voids`. From then on each sale's 5% goes to the platform line as on an unreferred sale (5.2), and each held R line moves to the platform line in a new group that sums to zero. The `referrals` row itself never changes (T48).
- The check runs when either side adds or changes payout details, and again before each batch that would include the referrer's lines.
- **OPEN O9:** what happens when the recruit never adds bank details. The check then never sees both bank accounts and the referrer's money waits indefinitely. Suggested fix: release after the recruit has 3 cleared sales from distinct buyers with no device, card or IP match, and re-check when bank details arrive.

### 12.4 Reversals
Section 5.5 covers this. A reversal comes off the referrer's R line, unless that line is already paid (T23) or sits in an exported payout batch (P4); then the company absorbs it.

### 12.5 Ledger lines
- `referral` (+R) on the referrer's creator account, with `source_entry_id` set to the recruit's commission line.
- `referral_reversal` (-R) on the referrer, or `referrer_absorbed` on `company_cost`.
- No other line types. There is no sign-up bonus line, so paying for recruitment is impossible.

### 12.6 Privacy
- The referrer sees one combined referral total by state, and the number of recruits who signed up and activated. They never see a recruit's sales, games, dates or earnings.
- The recruit sees who referred them.
- The API has no endpoint that returns referral amounts per recruit; acceptance test 23 checks this.

### 12.7 Asking moments
- The ask rides inside the service messages at the T49 moments, plus the permanent dashboard card and the `!earn` command.
- The ask contains the invite link, a ready-to-send direct message, the exact terms and "paid by us, they lose nothing". There are no earnings promises.
- The streamer shares the link personally. The platform never emails anyone a streamer names.

### 12.8 Terms that keep it a sales referral
General guidance, not legal advice; the lawyer's review decides (T52).
- Every payment comes from a real buyer buying a game.
- Nothing is paid for signing up, being approved or activating.
- One level, enforced in code and data.
- No joining fee, no purchase requirement, no ranks, no "team" or "downline" wording, no recruit leaderboards.
- The streamer's own commission never depends on recruiting.
- A streamer posting the invite link publicly discloses that they earn a referral share (9.9). This is spot-checked, not automated.

---

## 13. Fraud controls: every risk has a signal and a fixed response

**PROPOSED P28:** every threshold and window marked P28 in this table, and the handling of Radar's elevated risk.

| Risk | Detection | Response |
|---|---|---|
| Streamer buys with their own code | Same account; card fingerprint seen on the streamer's own orders; device ID seen on their dashboard; IP hash seen on their dashboard in the last 30 days (window P28); payout-name match found later. A card match is one signal among these, not proof on its own (7.1). | No commission, alert or count (T53); a later match reverses the line with reason "self_purchase"; repeats appear in the weekly founder digest |
| Friends or alt cards buying to trigger alerts or the boost | Distinct-buyer rule; refund rate per code | Boost and goals count only cleared sales from distinct buyers (T54); alerts off for a code with more than 15% refunds over its last 20 or more orders (P28) |
| Stolen cards | Radar risk level; early fraud warnings; dispute rate per streamer | Standard Radar blocks the highest risk. For `elevated` risk (P28) the buyer gets the game at once, but commission, the alert and boost eligibility are held until clearing, then released automatically if no dispute or early fraud warning arrived. Refund at once on an early fraud warning to avoid the dispute fee (P28). First-payout rule. Payout hold if a streamer's 90-day dispute rate is over 1% (P28). Radar's paid review queue is not needed. |
| Card testing | Many checkout attempts per IP or account | Rate limits on checkout creation (3.10); Radar |
| Coupon sites and extensions | Typed-code orders far from the streamer's live and upload windows, compared with their own usual pattern | Link-applied codes stay locked; investigate; act under the terms. Codes are never switched off (T8) |
| Fake notify-me sign-ups | Disposable domains, normalized duplicates, IP bursts | Not counted (T57); rate limits and Turnstile |
| Self-referral through a second channel | Identity check (12.3) | Referral lines stay held; a confirmed case is recorded as a void (P33) |
| Referral poaching of existing leads | Share of sign-ups arriving through referral links | Accepted by decision (T17); monitored only |
| Play offline, then refund | Activated licence without synced playtime | Ask the buyer to sync first, then review (6.6); refund revokes the licence; the offline token expires |
| Licence sharing | Devices per entitlement | Device limit (P11); token bound to the install ID; revoke on abuse |
| Payout account takeover | Bank-detail change | Re-authentication, email confirmation and a 7-day hold (P10); notice to the old email |
| Leaked overlay URL | Streamer report | Read-only by design; one-click regenerate |
| Impersonating a known channel's code | Verified channel ownership | Admin reassignment before the code has any credited sale (P13) |
| Fake channels farming playtest builds | Channel age and activity | Limited-tier rules (P14); one payout identity across accounts |
| Spoofed chat hits | Request headers | Only verified hits count as evidence (9.8) |
| Insider error or misuse | Audit log; batch approval | Passkeys, append-only ledger, definer functions for referral and code changes, every console action logged |

---

## 14. Support and ops console: buyers serve themselves, founders handle exceptions

### 14.1 Buyer support
- Help pages cover download, activation, device limits, refunds and system requirements.
- Self-serve flows: library, re-download, manage devices, request a refund (6.6), "the game doesn't work" with crash logs attached, export my data, delete my account.
- **The AI assistant answers first from the first sale (T66).** It uses the Messages API with read-only tools (order status, entitlements, refund eligibility) and lets the model choose when to call them. It is grounded in the help pages. It can link to the self-serve flows but cannot grant refunds or change anything. Model settings follow P23.
- Anything the assistant cannot resolve goes to the support inbox, which feeds the founder queue.
- The horror game's page carries a content notice.

### 14.2 Ops console and the founder queue
**The founder queue.** One queue holds everything that needs a person: fraud flags, review-path refunds, reply-queue items, unmatched reconciliation items, partial refunds (P4) and support exceptions. **PROPOSED P36 (part 3):** founders review it once a week as a digest. Time-critical items are decided by a rule with a safe default instead of waiting: auto-approved refunds (6.6), auto-submitted dispute evidence (6.7), held money (12.3, 13). Legal and press replies also send an immediate notification.

| Section | What founders do there |
|---|---|
| Leads | CSV import with preview, auto-reply import, lead status, wave scheduling |
| Creators | Profile, tier, codes, channels, referral (with the correction form), notes, pause, suspend |
| Founder queue | The weekly digest above, with the evidence; release, confirm, approve or reply |
| Releases | Releases uploaded by `release-cli`; publish to stable, playtest or early; mark required; roll back |
| Disputes | Dispute status and the evidence that was submitted |
| Payout batches | Draft, approve, export the bank file, mark paid with reference, failures |
| Reconciliation | Unmatched Stripe and bank items, invariant failures, ledger export |
| Messages | History per person, reply drafts, variant approval queue |
| Kill switches | The switches in 3.8 |
| Settings | Read-only view of the agreed terms; values change only through a reviewed code change |
| Audit log | Every console action with actor, before and after |

Every founder is an owner with full access. Narrower roles are added when the first person who is not a founder joins.

---

## 15. Milestones: each one ends with tests anyone can run

Effort and order are in section 1. Each milestone lists its scope, what it waits for, and the tests that close it.

### M0 Foundations and operations (M, 3-4 weeks)
- **Scope:** private repository and CI; monorepo scaffold (3.5); staging and production apps; Managed PostgreSQL with backups, the weekly dump and `btree_gist`; Spaces buckets; secrets and hash keys; base schema with the constraints and definer functions in 4.2; the allocation function in `packages/ledger` (5.2-5.4) with property tests; decided-term config; email setup (3.7), including the inbound-reply decision (O10); ops-console shell with passkeys, audit log and kill switches; monitoring and alerts (3.8); rate limits and Turnstile (3.10); runbook; account security (3.9); the M0 checks in 3.6.
- **Depends on:** GitHub write access; DigitalOcean account; the final domain (O12) and DNS access; Resend, Sentry and Cloudflare accounts.
- **Exit criteria:**
  - CI runs on every push and blocks merging on failure. Staging deploys from the main branch, production by manual promote, and rolling back the last production deploy takes one step.
  - Acceptance tests 1-3 pass.
  - An UPDATE or DELETE on `ledger_entries` fails in the real database, and the constraint rejects a second nudge within 14 days.
  - A backup is restored into a scratch database successfully.
  - A forced error in staging alerts a founder within 5 minutes.
  - A public POST over its limit returns 429.

### M1a First contact (M, 3-4 weeks)
- **Scope:** lead import with the MX check (a script for wave 1, the console import by the end); suppressions and unsubscribe; E1 and E2 with one approved variant per step (P25); `/join`; Twitch and Google sign-in with the description code (9.1); versioned terms acceptance; codes, links, tagged links, visit logging; game pages with permanent slugs, notify-me and credit; `/c` page v0; dashboard v0 (code, links, tags, notify-me counters, text kit, preferences, pause, locked invite card); company identity and contact page; terms and privacy pages.
- **Depends on:** M0; the lawyer's items due before sign-ups (17.2); Twitch developer app; Google OAuth app with brand verification; the lead CSV; working game names and key art.
- **Exit criteria:**
  - Importing the real CSV gives a report in which every rejected row has a reason.
  - A test lead receives at most 3 pre-engagement emails. A lead who signs up or unsubscribes gets no further sequence email, checked within 1 minute.
  - A Twitch sign-up and a YouTube (description-code) sign-up each end with a working code and links in one session.
  - Notify-me sign-ups credit the right streamer; duplicates and disposable emails don't count.
  - Changing a game's display name keeps every old link working.
  - The first real wave of at least 100 leads has gone out, with bounces under 3% and complaints under 0.1%. SPF, DKIM and DMARC pass on seed inboxes at Gmail and Outlook.

### M1b Creator loop (L, 5-7 weeks)
- **Scope:** inbound replies, the pre-filter, classification and reply drafts for the founder queue (11.3); referral capture, lock, correction function, unlock (P27) and voids (P33); chat endpoints with verified hits (9.8); monitoring (10.1, 10.2): subscriptions, daily reconcile, `live_status` including YouTube live detection, detection of our games' streams and videos, link checks; the missing-link flow (10.4); the message gate (11.4); funnel events and metrics 1 and 5; console sections for leads, creators, the founder queue and messages; the disclosure guidelines page; creator data export and account deletion; Google verification for `youtube.readonly` submitted.
- **Depends on:** M1a; Claude API key. IGDB entries are submitted as soon as names are final, but the exit criteria do not need a live Twitch category.
- **Exit criteria:**
  - On a founder-labelled set of at least 50 replies (real replies to the automatic reply where they exist, plus synthetic ones), category agreement is at least 90%. With the model switched off, the pre-filter suppresses 100% of the unsubscribe set.
  - A referral locks at sign-up, and acceptance tests 21 and 22 pass.
  - Replayed EventSub and WebSub fixture payloads are detected correctly. One live smoke test on a company test channel, with the code in the title, is detected.
  - Missing-link text appears within one hour.
  - A streamer marked live or maybe live gets no agent message.
  - No record is stored for a stream of another game.

### M3a Game API and first SDK (L, 5-8 weeks)
- **Scope:** the API contract (first week); key ceremony for the release and licence keys (8.4); device-code activation and `/activate`; licence tokens and refresh; manifests, `release-cli` and the hash check; downloads; sessions, heartbeats and offline upload; chapter events; crash-log upload; badge settings and sale events (API side); EULA at first launch; creator, playtest and early licences; the conformance suite; the SDK for the first game's engine with its sample project; the per-game integration checklist; playtime in the refund rule; the Mac signing pipeline (if O4 is decided yes).
- **Depends on:** M0; O5 for the first game; the EULA text; an Apple Developer account (if O4 is decided yes).
- **Exit criteria:**
  - The SDK passes the conformance suite: activation, offline token, tampered manifest rejected, older manifest rejected, replayed heartbeats deduplicated, offline batch uploaded once.
  - If O4 is decided yes: a signed, notarized Mac build downloaded through a browser opens without a Gatekeeper block. Otherwise the decision is recorded and this check is skipped.
  - Refund eligibility uses server playtime, and missing telemetry follows 6.6.
  - Playtest builds reach only verified-channel, full-tier streamers (P14).

### M2 Commerce and buyer support (L, 9-12 weeks)
- **Scope:** buyer accounts; Stripe Checkout, Tax and Radar (6.1, 6.8, 13); withdrawal consent; code validation and lock; order snapshot; webhook intake; allocation posting; full-refund, failed-refund and dispute reversals, and partial-refund holds (5.5); purchase entitlements; library and downloads; self-serve refunds and the review path (6.6); dispute evidence (6.7); clearing job and boost; money states and payout bar in the dashboard; help pages, support inbox and the AI assistant (14.1); buyer data export and deletion; the horror content notice; sale events for the overlay and badge; reconciliation and the ledger export (5.7).
- **Depends on:** M0, M3a; a live Stripe account (country and settlement currency confirmed) with Stripe Tax and the accountant's registrations; the buyer terms, refund policy and contact page published before Stripe goes live, because Stripe's account review expects them.
- **Exit criteria:**
  - With an injected balance-transaction fee set to the estimate, a coded purchase produces the 5.4 amounts. In Stripe test mode, N = A - T - F holds with whatever fee Stripe reports.
  - Replaying every webhook three times, in any order, changes nothing.
  - Two parallel checkouts for one buyer and game end with one paid order.
  - Reconciliation of a script-generated test-mode month (orders, refunds and disputes made with test cards) reports zero unmatched items.
  - The assistant answers a test set of buyer questions from the help pages and never promises a refund outside the rules.

### Launch gate, per game (S)
Before the first sale of each game:
- The lawyer has signed off the buyer terms, refund policy, withdrawal consent and EULA.
- The accountant's registrations are in Stripe Tax, with threshold monitoring on.
- Stripe live mode: one real-card purchase and its refund reconcile.
- Signing follows O4.
- The game's IGDB entry is submitted.
- The help pages and the runbook are current.
- Load test: about 700 checkouts in one hour (10 times Q4's average hourly rate), and 2,000 overlays polling at once.
- All acceptance tests in section 16 pass, except the payout tests that M2b covers.
- A simulated month at Q2 volume (about 15,000 sales) creates no more than about 40 founder-queue items a week, roughly 2 founder-hours.
- The notify-me launch emails and E3 are scheduled in throttled batches spread over hours or days.

### M2b Payouts (M, 2-3 weeks)
- **Scope:** payout details with encryption and sanctions checks (7.4); batches with the first-payout rule; bank-file export; mark paid; failures; payout emails.
- **Depends on:** M2; the bank's bulk-payment format (O8).
- **Timing:** it may ship after the first sale, but its tests must pass before launch + 30 days, the earliest possible first payout.
- **Exit criteria:**
  - Acceptance tests 13, 14 and 16-19 pass; no bank-file row is ever negative.
  - The exported bank file is accepted by the bank's import tool or matches its published specification.

### M4 Live-stream tools (M-L, 4-6 weeks)
- **Scope:** OBS overlay (9.7); after-stream recap (9.10); stall and no-sale triggers through the gate (11.4); session-overlap evidence for activation; badge settings in the dashboard; static panel art; "Live now" slot and perks (9.11); metrics 2-4; YouTube quota audit application.
- **Depends on:** M1b, M2, M3a.
- **Exit criteria:**
  - A test sale reaches the overlay within 60 seconds; the overlay payload never has price, country or earnings.
  - A self-purchase produces no alert.
  - In a simulated month, a streamer gets at most one agent-initiated message per 14 days and none while live.
  - Session-overlap activation is detected from replayed fixtures, without a live Twitch category.

### M3b Other engine SDKs (M-L per engine, 4-7 weeks each)
- **Scope:** one SDK per remaining engine, started when that game nears playtest. Unreal's C++ plugin is the largest.
- **Depends on:** M3a; O5; that game's build for integration.
- **Exit criteria:** the SDK passes the same conformance suite, and the game passes its integration checklist.

### M5 Scale (M per item, each started by its trigger)

| Item | Trigger |
|---|---|
| Batch payout provider behind the interface (7.5) | Before any batch would exceed about 50 payees |
| Higher rates for big sellers (T46) | About 60 days of sales data and an owner decision on the rates |
| Partial-refund reversals (5.5) | The first partial refund or partial dispute |
| Auto-sent answers (P22), model-drafted variants and adaptive learning (P25) | After launch, once volume allows |
| In-game downloader and installer (8.4) | When browser updates prove a burden for players |
| Partitioning of `play_sessions` and `visits`; a read replica | Database load |

- **Exit criteria:**
  - A batch paid through the provider's sandbox gives the same ledger result as the bank-file path.
  - A new rate applies only to sales after its threshold date, and tests cover the boundary.
  - Partial refunds pass the cumulative-rounding tests, including a fixture with non-zero tax.

---

## 16. Acceptance tests: the checklist for the first real sale

Tests 13, 14 and 16-19 involve payouts and must pass by the end of M2b. All others must pass before the first sale.

**Ledger correctness**
1. The 5.4 table and the cozy, SZR and no-code examples reproduce to the cent.
2. Property test over random N from 1 cent to $100,000 and every case: lines sum to N, no account's net allocation for an order is negative, and the boosted streamer total equals rhu(N x 5000, 10000).
3. At N = $8.01 the boosted streamer total is $4.01.
4. Only the first 5 cleared sales from distinct buyers get a boost. A second sale from the same buyer gets none.
5. Two clearing workers racing cannot create a sixth boost.
6. A full refund nets every line of the order to zero, and the company's absorbed total equals F. A partial refund posts nothing, holds the order's lines and opens a founder-queue item.
7. A won dispute reinstates every line exactly; an absorbed referrer part returns to `company_cost`. Dispute fees come from Stripe's balance transactions.
8. A failed refund is reinstated line for line, and the entitlement is restored.

**Idempotency and races**

9. Each Stripe event delivered three times, out of order, gives one allocation and one reversal.
10. A game API POST repeated with the same `Idempotency-Key` returns the same response and creates nothing new.
11. A ledger post repeated with the same idempotency key fails harmlessly.
12. Two checkouts started in parallel for the same buyer and game end with one paid order; a duplicate paid order is refunded automatically.

**Refunds after payout**

13. A refund after the streamer was paid creates a negative balance, recovered from the next payout. No debit instruction is ever produced.
14. A refund after the referrer was paid, or while the referrer's line sits in an exported batch, leaves the referrer's balance unchanged and posts `referrer_absorbed`.
15. Unreturned fees and dispute fees never appear on a streamer account.

**First-payout rule**

16. $24.99 available gives no payout; it rolls over.
17. A sale 29 days old at cutoff is Reserved and paid in a later batch.
18. Two distinct buyers give no first payout, even above $25.
19. After the first payout, $49.99 gives no payout and $50.00 does.

**Referral, one level**

20. A refers B, B refers C. C's sale posts B's referral line and nothing for A.
21. The application's database role cannot update or delete a referral. The correction function rejects a change after 30 days, or after the recruit's first sale.
22. A referral is rejected when the referrer is the recruit, or when the referrer signed up after the recruit.
23. No API response gives a referrer any per-recruit amount or sale.
24. A shared bank account keeps referral lines held and raises a flag. After a void, new sales post no referral line, and the held lines move to the platform line.

**Self-purchase blocks**

25. A signed-in streamer cannot apply their own code.
26. A card fingerprint, device or IP match posts no streamer line, fires no alert, adds no count, and stores the reason. An IP hashed under last month's key still matches.
27. The same account cannot buy the same game twice.

**Playtime deduplication**

28. Two devices overlapping for 30 minutes count those 30 minutes once.
29. Replayed heartbeats and a re-sent offline batch add no minutes.
30. Offline minutes outside the token's validity, or beyond elapsed time, are not counted.
31. A refund request at 119 minutes is eligible; at 120 it is not. An activated licence with no data asks the buyer to sync and goes to review after 48 hours.

**Update integrity**

32. A manifest with any changed byte fails verification, and the SDK keeps the current version.
33. A manifest with a lower sequence than the last accepted one is rejected.
34. A release whose stored file's SHA-256 differs from the manifest cannot be published.
35. A download URL stops working after its lifetime; a request without an entitlement gets 403.

**Privacy and security boundaries**

36. Streamer-facing responses contain no buyer email, name, country or per-sale price.
37. The overlay and badge payload schemas have no price, country or earnings fields, and no overlay token appears in server logs.
38. Events for streams of other games are not stored.
39. Notify-me emails are never visible to streamers.
40. A chat hit without a matching channel header does not count as evidence.
41. A link check never fetches a private, loopback or cloud-metadata address.

**Opt-out handling**

42. One-click unsubscribe suppresses within a minute; afterwards only receipts and payout notices are sent.
43. An "unsubscribe" reply is suppressed even when the Claude API is unavailable.
44. A paused streamer gets no agent-initiated message until the pause ends.
45. Any streamer action cancels queued nudges.
46. No agent-initiated message is sent while the streamer is live or maybe live, and never two within 14 days.
47. A lead never receives more than 3 pre-engagement emails.
48. A model draft containing a digit, currency sign or percent sign outside a slot, or a foreign link, is rejected.

---

## 17. What the owners must provide, and what is still open

### 17.1 Access and accounts

| Item | Needed for |
|---|---|
| Repository write access and a private repository (blocker 1 in section 1) | Any code (M0) |
| DigitalOcean account with billing; the final domain (O12) and DNS access | M0 |
| Resend, Sentry and Cloudflare (Turnstile) accounts | M0 |
| Twitch developer application (IGDB uses the same credentials) | M1a |
| Google Cloud OAuth app: brand verification first; `youtube.readonly` verification submitted in M1b | M1a, M1b |
| Claude API key | M1b |
| Stripe company account with Stripe Tax, with its country and settlement currency confirmed (6.8) | M2 |
| IGDB listings under the final game names | Submitted as soon as names are final; needed before streams of that game |
| Apple Developer account (if O4 is decided yes) | M3a (Mac builds) |
| Windows code-signing certificate with a cloud signing service (if O4 is decided yes) | Before public launch |

### 17.2 Data, content and people

| Item | Needed for |
|---|---|
| The lead CSV, and an export of replies to the automatic reply if any exist | M1a |
| Working game names, key art, trailers and store text; final names (O1) | M1a; final names before IGDB and launch |
| Which engine each game uses (O5), then each game's build | M3a for the first game, M3b for the others |
| Lawyer, before sign-ups open: creator terms with the referral program (T52), privacy policy naming the processors (including Stripe, Resend and Anthropic), and the cookie and device-ID decision | M1a |
| Lawyer: the game EULA | M3a |
| Lawyer, before the first sale: buyer terms, refund policy, EU and UK withdrawal-consent wording | M2 |
| Accountant, before the first sale: tax registrations, tax display (O6), VAT on Stripe fees and currency conversion (P2), creator tax information (O7) | M2 |
| Bank: bulk-payment file format and import process (O8), outgoing transfer fees, sanctions-screening requirements | M2b |

### 17.3 Proposals that need owner sign-off
P1 stack; P2 which Stripe charges reduce N; P3 boost slot rules; P4 refund and dispute handling; P5 buyer sign-in before checkout; P6 US-dollar prices, cards only; P7 download URL lifetime; P8 batch day; P9 bank return fees; P10 bank-change hold; P11 offline validity and device limit; P12 signing algorithm, key custody and rotation; P13 code and link rules; P14 tier rules and the playtest gate; P15 badge disclosure tag, sale flash and pre-launch overlay; P16 proven-seller threshold and the early channel; P17 extra not-in-v1 items; P18 activation thresholds; P19 Shorts heuristic; P20 retention periods; P21 E1-E3 timing, send waves and pause thresholds; P22 no automatic answers in v1; P23 model settings; P24 stall definition; P25 variant rollout and learning method; P26 referral capture without a cookie; P27 invite unlock reading; P28 fraud thresholds and elevated-risk handling; P29 refund sync condition and 48-hour retry; P30 distinct-buyer definition; P31 recap timing; P32 funnel stage definitions and metric windows; P33 identity-check rules and referral voids; P34 builds served from the Spaces origin instead of the CDN (changes part of T63); P35 top-fit definition for the optional call; P36 founder-queue rules (auto-approved refunds, auto-submitted dispute evidence, weekly digest).

Values marked (default) are implementation defaults, not proposals. Developers may tune them without owner sign-off.

### 17.4 Open items
- **O1** Final game names, and the cozy and SZR prices.
- **O2** Launch dates.
- **O3** How streamers are credited if the games go on Steam.
- **O4** Whether to sign builds at all (the owner questioned it), and Windows signing for the pilot.
- **O5** Which engine each game uses.
- **O6** Tax-inclusive or tax-exclusive prices by region. N is correct either way (5.2, 5.5), but price display and some consumer rules depend on it. Accountant.
- **O7** What tax information must be collected from streamers before paying them. Accountant.
- **O8** Which bank, and which bulk-payment format.
- **O9** Releasing referral holds when the recruit never adds bank details (12.3).
- **O10** How inbound replies arrive: Resend receiving or a dedicated mailbox. Decided in M0, because it changes DNS.
- **O11** Whether to bring in a payout provider earlier than T27's "once volume needs it". The company bears transfer costs (concept doc), and international fees on $25-50 payouts can be large.
- **O12** The final domain (blocker 3 in section 1).
