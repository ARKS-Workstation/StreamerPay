# Database

PostgreSQL 16, managed by plain SQL migrations in `packages/db/migrations`. The database itself enforces the money and referral rules (plan 4.2). Application code is never the only guard.

## Roles

| Role          | Can log in | Purpose                                                                                                                                                                                                              |
| ------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sp_migrator` | No         | Owns every table, view, sequence and trigger. Every migration except the six role migrations (below) runs as this role. It is a member of `sp_definer`, so migrations can create the definer functions as that role. |
| `sp_app`      | No         | What the web, api and worker services act as. It reads and writes data only where a migration grants it, and it cannot create or change objects. Append-only tables give it only INSERT and SELECT.                  |
| `sp_definer`  | No         | Owns the `SECURITY DEFINER` functions. These are the only path for changes `sp_app` may not make directly, such as referral corrections and code reassignment.                                                       |

The roles are created by `0000_roles.sql`, which is idempotent. Roles are cluster-wide, so every database in a cluster shares them. `0006_definer_roles.sql` makes `sp_migrator` a member of `sp_definer`, and `0008_definer_lockdown.sql` takes back `sp_definer`'s CREATE on the schema once its functions exist.

Six migrations change roles, memberships, schema or database privileges, or extensions, so the runner starts them as the connecting user: `0000_roles`, `0006_definer_roles`, `0008_definer_lockdown`, `0009_extensions`, `0013_pgboss` and `0022_no_temp_tables` (`ROLE_MIGRATIONS` in `migrate.ts`). Every other migration starts as `sp_migrator`. That only picks the starting role (a file could `RESET ROLE`), so every migration is reviewed. These six need the admin login, one that may create roles (DigitalOcean's `doadmin`); the routine migrate login is a member of `sp_migrator`, not an admin, and the runner refuses a pending role migration under it with a message naming the migration, before changing anything.

No function in the `public` schema is callable by PUBLIC: every role that needs one has its own `GRANT EXECUTE`, and a test checks this. (`0000_roles` tried to set this with `ALTER DEFAULT PRIVILEGES ... IN SCHEMA public`, which cannot revoke the global default; `0006` and `0007` fixed it.)

The `SECURITY DEFINER` functions (`0007_definer_functions`), each owned by `sp_definer` with `search_path` pinned to `public, pg_temp`, callable by `sp_app` and writing `audit_log` in the same transaction:

- `correct_referral(recruit, new_referrer, reason, founder)`: changes a referral's referrer, or adds a missing referral, only within `referral_correction_days` of the recruit's sign-up and before their first credited sale; a voided referral is final (T48, AT-21).
- `record_referral_void(recruit, reason, founder)`: records a confirmed self-referral with the confirming founder (P33). Moving the referral lines still held is the identity-check job's posting.
- `reassign_code(code, new_creator, reason, founder)`: hands a code to another creator only before the code has any credited sale (P13).

Each runs under READ COMMITTED, needs a reason and a founder on the `founders` list (which only the owners fill; the application can only read it), and takes the same advisory lock as the ledger check or order update it must not race. A paid order still awaiting attribution counts as a sale, and marking an order paid through a code takes the code's lock and its owner's referral lock. Only these functions may write `referral.correct`, `referral.void` and `code.reassign` audit entries. `sp_definer` holds only the privileges these functions need and cannot create objects.

In deployment, the database administrator creates one login user per purpose and makes it a member of the role it needs:

- `streamerpay_migrate` IN ROLE `sp_migrator`, used only by the release job that runs `pnpm db:migrate`;
- `streamerpay_app` IN ROLE `sp_app`, used by the services.

Both login users run with `SET ROLE` defaults (`ALTER ROLE ... SET role = ...`), so objects are always owned by `sp_migrator` and the services always act as `sp_app`. Passwords live in App Platform's encrypted environment variables, never in the repository.

## Applying migrations

```
DATABASE_URL=postgres://... pnpm db:migrate
```

`packages/db/src/migrate.ts` reads the drizzle-kit journal (`migrations/meta/_journal.json`) and applies each pending migration in order:

- Each migration runs in its own savepoint inside one transaction, behind an advisory lock.
- Each is recorded in `schema_migrations` with a SHA-256 checksum.
- A migration whose file changed after it was applied stops the run. Once a migration has been applied to a shared database (from the first staging deploy, M0.33), fix it with a new migration, never by editing it. Before then, only test databases have applied them, and review fixes were made in place.

### A new database, and later role migrations

A new database is migrated the first time with the admin login, because its first migration creates the roles and the role migrations run through to `0022`. Once, before the first deploy of each environment (M0.33, M0.34):

1. Create the cluster and the `streamerpay` database (docs/infra.md), and download the cluster's CA certificate.
2. From a trusted machine, run every migration as the admin:
   `DATABASE_URL=<doadmin URL to streamerpay> DATABASE_CA_CERT="$(cat ca.crt)" pnpm db:migrate`.
3. As the admin, create the two logins: `CREATE ROLE streamerpay_migrate LOGIN PASSWORD '...' IN ROLE sp_migrator;` and `ALTER ROLE streamerpay_migrate SET role = sp_migrator;`; then `GRANT sp_app TO streamerpay_app;` and `ALTER ROLE streamerpay_app SET role = sp_app;` (App Platform creates `streamerpay_app`).
4. Set `streamerpay_migrate`'s URL as the `migrate` job's `DATABASE_URL` secret. From then on each deploy's `PRE_DEPLOY` job applies new migrations as that login.

A later migration in `ROLE_MIGRATIONS` is applied the same way as step 2, before the deploy that brings it; the deploy's own job then finds it applied. `packages/db/src/bootstrap.test.ts` checks this on its own cluster: an admin that is not a superuser but may create roles and databases migrates a new database; a login in `sp_migrator` then finds nothing to do, and refuses a pending role migration until the admin applies it.

Tests run every migration against a fresh database for each test file (`@sp/testing`).

## Adding a migration

1. Run `pnpm --filter @sp/db migration:new <short_name>`. drizzle-kit creates `migrations/NNNN_<short_name>.sql` and its journal entry.
2. Write the SQL by hand. Put each statement on its own, separated by `--> statement-breakpoint` lines. Include its constraints, triggers and grants. Tables are owned by `sp_migrator` automatically. Give every function `SET search_path = public, pg_temp`: PostgreSQL searches `pg_temp` first for unqualified tables, so an unpinned trigger could be shown a temporary table of the same name (0021 pinned the existing ones, `search-path.test.ts` fails on any that is not, and 0022 takes temporary tables from every role but the owner).
3. Grant `sp_app` exactly what it needs. New tables get SELECT, INSERT, UPDATE and DELETE by default; revoke UPDATE and DELETE on tables that must be append-only or locked.
4. Add the Drizzle table definition in `src/schema` for typed queries.
5. Write tests against the real database, including tests that prove what `sp_app` may not do.
6. Run `pnpm --filter @sp/db schema:snapshot` and review the diff of `packages/db/schema-snapshot.json`. A test runs `pnpm db:migrate` against an empty database and fails if the result differs from the committed snapshot (tables, columns, constraints, indexes, triggers, our functions with their owners, settings, grants and a hash of each body, and table grants).

## The ledger

- **Groups.** A posting is one row in `ledger_entry_groups` plus its lines in `ledger_entries`. The group carries the idempotency key (`alloc:<order_id>`, `boost:<order_id>`, `refund:<stripe_refund_id>` and so on). Plan 4.2 puts the unique key on the entries; here it sits on the group, so one key covers every line of a posting.
- **Repeated posts.** `insertEntryGroup()` in `@sp/db` writes nothing when a key is posted again and returns the existing group (AT-11). If the earlier post had different lines it throws, because that is a bug, not a retry.
- **Append-only.** `ledger_entry_groups`, `ledger_entries`, `hold_events` and `creator_boosts` are append-only. The shared trigger `forbid_update_delete()` stops UPDATE, DELETE and TRUNCATE for every role, the owner and superusers included, and `sp_app` has only INSERT and SELECT on them. A correction is a reversal line that points at the line it reverses.
- **Post under READ COMMITTED.** Every check below refuses REPEATABLE READ and SERIALIZABLE, and so does a change to an order's attribution. Postings for one order, and reversals of one line, are serialized with transaction-level advisory locks, and each check reads what other transactions committed after it takes the lock. A fixed snapshot would hide a posting that committed while the transaction waited, and SSI does not see a READ COMMITTED writer.
- **One posting, one transaction.** A group's lines are inserted in the transaction that creates the group (`created_xact`, the top-level transaction ID, set by a trigger); nothing is added to it later. Every line carries its group's order, and only `cost` groups may have none. `platform_share` lines sit on the platform account and `publisher_share` lines on a publisher's.
- **Balanced at COMMIT** (migration `0004_ledger_checks`). Deferred constraint triggers run `ledger_check_group()` on every new group and every new line when the transaction commits. `SET CONSTRAINTS ALL IMMEDIATE` runs the checks early; do it only after the transaction's last posting. Company fee lines (`unreturned_fee`, `dispute_fee`, `dispute_fee_returned`) sit outside N: they are not counted, and they never reverse or get reversed by an N line.

  | Group kind                            | Must sum to                | Rules                                                                                                                                                                                                                                                                                                                            |
  | ------------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `sale`                                | the order's N              | Only when N is above zero (plan 5.2 step 5) and the order is attributed. One `commission` on a credited order only, to the creator whose code it carries; one `platform_share`; one `publisher_share` for the game's publisher; at most one `referral`, and then `platform_share` is 0. None negative.                           |
  | `boost`                               | 0                          | One `boost` line to the creator credited on the order's standing sale and one `publisher_share` from its publisher, no larger than that publisher's share, on a credited order. The streamer's slot is claimed in `creator_boosts` in the same transaction (T18).                                                                |
  | `void`                                | 0                          | `void_transfer` lines: 0 or less reversing a `referral`, 0 or more to the platform. A void is never undone.                                                                                                                                                                                                                      |
  | `reattribution`                       | 0                          | A self-purchase found after the sale (plan 13), posted in the transaction that changes the order's attribution from `credited` to `self_purchase`: the commission moves to the game's publisher, the referral share to the platform, and the boost is reversed. Afterwards the commission, referral and boost lines are at zero. |
  | `refund`, `dispute_withdrawn`         | minus N                    | Comes after the sale. Reversals of the order's sale, boost, void and reattribution lines, plus company fees; afterwards every one of those lines is at zero (full refunds only, P4). When nothing is left to reverse (a dispute on a refunded charge), only fee lines, summing to 0.                                             |
  | `refund_failed`, `dispute_reinstated` | minus the group it answers | Negates every non-fee line of one earlier `refund` or `dispute_withdrawn` group respectively, plus company fees. With only fee lines, it answers a group that took only fees.                                                                                                                                                    |
  | `cost`                                | no rule                    | Company fee lines only.                                                                                                                                                                                                                                                                                                          |

  An order with N of 0 or less gets no `sale` group; its refunds and disputes carry only company fee lines and sum to 0. An order has at most one `sale`, one `boost` and one `reattribution` group. Partial refunds change the refund rules when they are built.

- **Attribution is fixed once the sale is posted** by an earlier transaction. The one change allowed afterwards is `credited` to `self_purchase`, and the same transaction posts the `reattribution`. After any posting, an order that is not credited has no commission, referral or boost left standing: a failed refund or a won dispute on a reattributed order posts its reattribution in the same transaction. A `void` and a `reattribution` each move a non-zero amount, so an empty one cannot use up the order's single reattribution.
- **No over-reversal.** A BEFORE INSERT trigger checks every line with `reverses_entry_id`:
  - it has the opposite sign to what is left of the original line and does not take it past zero (`ledger_line_remaining()`);
  - each kind of line is reversed only by its own kind: `commission`, `platform_share`, `publisher_share`, `boost` and the platform's `void_transfer` by `reversal`; `referral` by `referral_reversal`, `referrer_absorbed` or `void_transfer`; a reversal or a fee line by a line of the same kind, which puts the money back (failed refund, won dispute) and allows a later reversal of the original;
  - it stays on the original line's account and order, except `referrer_absorbed`, which moves a paid referral's reversal to `company_cost` (T23);
  - a line that puts back a reversal cannot itself be reversed: reverse the original line instead.
- **One level.** A `referral` line's `source_entry_id` must point at a `commission` line of the same order, posted before it (an earlier line of the group), on another creator's account.

## Referrals and the audit log

Migration `0005_referrals_audit` (plan 4.1, 4.2, 12, T48, P33).

- **`referrals`.** One row per referred streamer: `referred_creator_id` is the primary key, so a streamer has one referrer, ever. A streamer cannot refer themself, and the referrer must have signed up before the recruit, which also rules out cycles (AT-22). An `invite_link` referral is written in the transaction that creates the recruit's account, so an already-registered streamer cannot be referred (12.1). The database sets `locked_at`, and a creator's `created_at` is set on insert and left out of `sp_app`'s UPDATE grant, since sign-up order decides who may refer whom.
- **Locked.** `sp_app` may insert and read referrals but has no UPDATE or DELETE (AT-21), and a trigger stops DELETE and TRUNCATE for every role. The only change is a correction of the referrer, recorded with `corrected_at` and `correction_reason`; the recruit, the capture and `locked_at` never change. Corrections, including a referral added after sign-up (`captured_via = 'correction'`), go only through the `SECURITY DEFINER` function `correct_referral()` (M0.14); the application cannot insert one itself.
- **`referral_voids`.** One permanent row per voided referral, with the founder who confirmed it. `sp_app` may only read it; it is written by `record_referral_void()` (M0.14). Append-only.
- **`audit_log`.** Who (`system:<job>` or `founder:<user id>`), what action, on which entity (`<kind>:<id>`), the before and after values and the reason. `sp_app` may insert and read; append-only.
- **Referral lines follow the referrals table.** At COMMIT, a credited sale pays the referral share to the streamer's referrer and only while the referral is not voided; an unreferred or voided streamer's sale pays the platform's 5% instead. A failed refund or won dispute that hands a voided referral's reversed share back to the referrer moves it to the platform with a `void` group in the same transaction; a share the company absorbed because it was already paid stays paid (T23). These checks run for every sale and negation group and again for each commission, referral and referral-reversal line, so running the checks early cannot skip them. They share an advisory lock per recruit with every write to `referrals` and with the M0.14 void and correction functions.

## Leads and messages

Migrations `0009_extensions` (`btree_gist`, run as the connecting user) and `0010_leads_messages` (plan 4.1, 4.2, 11, T31, T32, T34).

- **`leads`.** One row per address (both the address and its normalized form are unique, and neither changes once imported), with the address to send to, the form date E1 quotes, the import batch, an unverified channel-URL hint and the MX result. A lead becomes `signed_up` exactly when it is linked to its creator.
- **Old replies** to the form's automatic email (plan 11.1 step 4): `pnpm leads:import-replies <mbox or csv> --dry-run | --commit`, and the upload at `/console/leads`. A mailbox export is read message by message and nothing that anyone wrote is stored: `importReplies` fills `channel_url_hint` where a lead has none, stops our mail to a lead who asked for that (source `reply_import`), and writes one audit row (`lead.import_replies`). It never makes a lead, and records no engagement, which would end a sequence before E1. A search finds the links. Claude reads only the leads' replies in which it finds none, and code makes a link only of a name that stands in the reply (`namedChannelUrl`).
- **`suppressions`.** Addresses never emailed again (unsubscribe, bounce, complaint, manual), with their source. The application can add one but never lift one; from `0019` it may only turn an unsubscribe into a bounce, complaint or manual suppression (with its new source), never the reverse.
- **`email_preferences`** (`0024`). The three switches on the preferences page (lead and launch mail, nudges, recaps) per normalized address, for leads and accounts alike: null is the default (on), false is off, true is an explicit yes. Because a suppression is never lifted, a true switch is what lets one kind back in after an unsubscribe; a bounce, complaint or manual suppression stops everything whatever the switches say (`sendPolicy` in `@sp/domain`). The launch email alone goes by the notify-me lists, not by its switch (The notify-me lists, below). A save changes only the switches it names (`saveEmailPreferences`, which the dashboard's Settings use too); the preferences page sends which were on when it was opened, so one left open undoes nothing chosen since. Rows are kept, never deleted. An unsubscribe (`unsubscribeAddress`) writes the suppression, turns every switch off and stops the lead's sequence in one transaction.
- **`message_variants`.** At most 3 approved variants per step: slots 1 to 3, one approved variant per slot (T34). A variant goes draft, approved, retired and never back; an approved variant's wording and approval are fixed (a new wording is a new draft).
- **`messages`.** Every email and message, with an idempotency key. A sequence email belongs to a lead, goes to the lead's own address and is step 1, 2 or 3, once each (T31, the database half of AT-47). `creator_id` is always the recipient creator: service, recap and nudge messages have one; a launch email goes to a viewer and never has one. A `reply` (`0062`) answers one lead or one creator who wrote to us and is no step of the sequence. Any other agent-initiated message to a creator is a nudge (11.4). Mail about a notify-me sign-up names the sign-up (`notify_signup_id`, `0037`), goes to its address only, never carries a `creator_id`, and is deleted with it. A queued nudge cancelled by the streamer's action records `cancelled_at`. A sent or cancelled message is a record: only a missing provider ID may still be filled in, and a provider ID means it was sent.
- **`email_harm`** (`0081`). What one of our emails led to, a permanent bounce or a complaint, by Resend's ID for the email (`messages.provider_id`); it names nobody. A suppression is about an address, and a lead's status moves on when they join, so neither says which email it was. A wave's bounces and complaints (P21, `packages/db/src/waves.ts`) are its leads with such a row about the E1 or E2 it sent them: a later email of ours never counts, and a count never goes down, so what a founder acknowledged by resuming a wave stays the same people. There is no foreign key, because the event can come before the send has recorded the ID. An email recorded as sent without an ID (see "At most once" below) cannot be matched and does not count.
- **At most one nudge per creator per `nudge_min_gap_days`** (T32): an EXCLUDE constraint over `tstzrange(sent_at, gate_until)` for sent nudges. A trigger sets `gate_until` to `sent_at` plus `24 × nudge_min_gap_days()` hours (kept equal to `@sp/config` by a test), so neither the application nor the session time zone and its daylight-saving changes can shorten the gap, and refuses a nudge send time in the past; a nudge at exactly day 14 is allowed.
- **`inbound_replies`.** Reply bodies are stored only encrypted by the application (at least an AES-GCM nonce, tag and one byte), with their key version, plus the classifier's fixed answer (category, channel URLs, question topics, needs-human, confidence and a summary of at most 200 characters, never the reply text) and model, a founder's correction, and when nothing more was due on it (`settled_at`, `0062`). How they are filled is under "Replies" below.
- **`funnel_events`.** Append-only stage events (`lead.imported`, `lead.engaged`, ...) per lead or creator (P32).

## Payouts and game data

Migration `0011_payouts_game` (plan 4.1 Payouts and Game, 4.2, 7, 8).

- **`payout_profiles`.** Bank details per creator, one row per version: a change is a new version, never an edit. The details are stored only encrypted by the application (AES-256-GCM, key outside the database) with their key version, and the account number only as a keyed hash (`account_hmac`) with its key version. The application can record only the sanctions check, verification and a "needs update" flag on a version.
- **`payout_batches`.** One per month (`period` is the month's first day), starting as a draft and moving only forward: approved (only by a user on the `founders` list, with the time), exported (once every payout in it is exported; with only the bank file's SHA-256), closed (once every payout is paid or failed).
- **`payouts`.** One per creator per batch, for a positive amount; never negative, never a debit (7.1). It is added only to a draft batch, as `included`, and pays the payee's own current profile version, verified, screened and not flagged for update. It moves to exported only from an approved batch, then to paid (with its bank reference and time) or failed (with the bank's reason) only in an exported batch. Batch, payee, profile and amount never change.
- **`payout_items`.** The ledger lines a payout pays, only lines on the payee's own creator account, added unreleased to an included payout in a draft batch. A line sits in at most one unreleased item (partial unique index). Only a failed payout releases its items, all of them, once; the lines can then be paid in a later batch. At COMMIT a payout that did not fail has no released items and its amount equals the net of its lines.
- **Paid referral shares (T23, P4).** A reversal of a referral line that sits in an exported or paid payout must be `referrer_absorbed` on `company_cost`; a reversal of one that does not must be on the referrer's own account. The payout row is locked, so a concurrent export or mark-paid is seen.
- **Game.** `device_codes` (RFC 8628 activation: the device code only as a SHA-256, an 8-letter user code from `BCDFGHJKLMNPQRSTVWXZ`, one pending activation per user code; states only move forward, approval only before expiry, and what a code was issued for never changes), `devices` (one per install and game; a random install ID, no hardware serials), `licence_tokens` (what revocation needs, not the token; issued only for an active entitlement; revocation is final), `releases`, `play_sessions` (`covered` is an `int4multirange` of finite minutes since the Unix epoch, from 2025 on, so a licence's playtime is the length of the union of its sessions' minutes; a session only gains minutes and ends once, since playtime is refund and dispute evidence), `game_events` (idempotent by the client's event UUID, never changed) and `crash_reports`.
- **Releases never go backwards.** `UNIQUE (game_id, platform, channel, manifest_seq)`, and a trigger, serialized per game, platform and channel, requires each new manifest's sequence to be above the latest. A release is added unverified and unpublished; it never changes except recording its hash check and then its publishing, which needs the hash check. A rollback is a new manifest with a higher sequence pointing at the older build.

## Monitoring, support and ops

Migration `0012_monitoring_ops` (plan 4.1 Monitoring, Support, Ops; 3.8; 9.5; 9.7; 10; 13; 14). Only our games' streams and videos are stored; for every other stream only `live_status` (10.6). IP addresses only as keyed hashes with their key version.

- **`live_status`** per creator and platform, with YouTube's "maybe live until" (10.2); **`streams`** (Twitch) and **`videos`** (YouTube, with the Short flag), each with the evidence that it is ours, its link status and `refreshed_at`.
- **Streamer-safe mode follows `live_status`** (design 8.1, migrations `0044` and `0080`). A trigger turns `dashboard_settings.streamer_safe` on when a streamer starts to be seen live or maybe live, in the transaction that says so, whoever writes it and whether or not the dashboard is open. Only the start counts, on whichever platform comes first: what is heard later about a stream we know of does not overrule a streamer who turned the mode off during it. A guess ("maybe live", from any YouTube notice) counts for less than a stream: turning the mode off after a guess does not keep it off when they do go live. It never turns the mode off, and does nothing for a streamer who switched that off (`streamer_safe_auto`).
- **`visits`** through a streamer's link, per code, tag, game and whole minute (an IP hash with its key version, a browser family, and a hashed device ID while `DEVICE_ID_ON_VISITS` is on; it is off until the cookie decision, M1a.44; and whether a viewer made it, `from_viewer`, see When a streamer is active), written once, never changed and deleted after 90 days (How long things are kept, below), and **`command_hits`** per code, command and whole minute.
- **`notify_signups`** (9.5): double opt-in with a hashed confirmation token; one confirmed sign-up per game and normalized email (partial unique index), and a confirmed sign-up keeps its game, address, credit, consent and confirmation time. See "The notify-me lists".
- **`overlay_tokens`** (9.7): the overlay URL's token only as a SHA-256, one live token per creator.
- **`support_threads`** (14.1) and **`founder_queue_items`** (14.2, P36): the queue holds the evidence and, for time-critical items, the rule's default and when it applies; an item is resolved by a person or by its default (The founder queue, below).
- **`runtime_switches`** (3.8): the kill switches, seeded by the migration (`lead_waves`, `agent_nudges`, `overlay_alerts`, `payout_drafting` and `checkout:<game>` per game). The application can only flip one and record who and when (and, for the status banner from `0018`, set its message, level and link); the console writes the audit log (M0.25).
- **`account_sightings`** (13): device and IP hashes seen on a user's own dashboard, for the 30-day self-purchase and referral checks under either IP key version. The web app's proxy writes them (`noteSighting`, `recordSighting`), only for a signed-in creator who has a dashboard: each browser and network once a day (UTC, `0043`), at most 50 new ones a day per person. `seen_at` is the first visit of that day, so a check counts whole days. The application cannot change or delete a row.

### Twitch subscriptions

Migration `0050_eventsub_subscriptions` (plan 10.1). `eventsub_subscriptions` is our list of what we ask Twitch's EventSub to tell us: `stream.online`, `stream.offline` and `channel.update` for each streamer's channel, and one `user.authorization.revoke` for our application, which belongs to no creator. The list is always changed first, and the worker then makes it so at Twitch.

- **A row** says whether we want the subscription, Twitch's ID for it, when Twitch checked our callback (`confirmed_at`: it delivers from then on), a fingerprint of the version, callback and secret it was made with, and, while it does not deliver, since when, how many tries, when the next is due and what went wrong. Which channel a row is for never changes: `sp_app` has no UPDATE on those columns.
- **`eventsub-sync`** (worker, every minute, up to 40 seconds) makes what is missing, makes again what Twitch has not confirmed within 10 minutes or what was made with other settings (so a new secret or address repairs itself), and deletes what nobody wants, at Twitch first and then here. A failed try waits one minute, doubling to an hour; three failures in a row end the run. No transaction is open while Twitch is asked, so a run may stop anywhere: a subscription that was made and never recorded comes back as "exists", and is replaced.
- **Who is on it.** A Twitch sign-in puts its channel on the list in the transaction that proves the channel (`watchTwitchChannel`), so nothing is lost if the web app stops there, and a sign-in never waits for Twitch. Migration `0051_twitch_channels_watched` added the application's own row and the channels proved before.
- **Leaving.** On `user.authorization.revoke`, or when Twitch ends a subscription because the account or its permission is gone, `forgetTwitchChannel` marks the channel's rows unwanted and deletes the creator's Twitch `live_status` and that channel's `streams` in one transaction. The account, the proved channel and the code stay, and a later sign-in starts the watching again. An event sent within ten minutes of a sign-in may be about the token we revoke ourselves, so it waits until then and asks Twitch what the subscriptions cost: nothing, for as long as their owner authorizes us.
- **`eventsub-reconcile`** (worker, daily at 04:13 UTC) compares the list with Get EventSub Subscriptions. What Twitch lost, does not deliver or has with other settings is made again by the next `eventsub-sync`; what Twitch has for our callback and the list does not know is deleted. Anything younger than ten minutes is left alone.
- **One Twitch application per deployment.** Twitch keeps one subscription per type and channel for an application, whatever its callback. When staging and production share an application, each finds the other's in the way, and the row says so in `last_error`.

### Live status and streams on Twitch

Migration `0052_stream_detection` (plan 10.1, 10.6, T43). `packages/db/src/streams.ts` is the only code that writes `live_status` and `streams` for Twitch; `apps/worker/src/streams.ts` decides what to write.

- **What makes a stream ours** (`matchStream` in `@sp/domain`): its category is one of `games.twitch_category_id`, or its title gives the streamer's code as a code ("code MAYA", "código: MAYA", `code=MAYA`) or holds one of `games.stream_names`. A code alone does not count, since it is the streamer's own channel name, and neither does a game's display title, which may be a working one. `stream_names` (up to ten a game) is empty until the founders fill it in on `/console/games`. `streams.evidence` keeps each reason once, with the first time it held.
- **What is stored of any other stream:** that its streamer is live, and since when. Nothing says what they stream.
- **Whose time counts.** `live_status.updated_at` is when the status was true by Twitch's clock, and nothing older changes it, so messages may be handled late, twice and in any order. Every write first locks the streamer, as a sign-in does, and then their `stream.online` rows in `eventsub_subscriptions`, which also keeps it from writing after `forgetTwitchChannel`.
- **`stream.online`** makes the streamer live at once. Get Streams then says what the stream is about; while it does not list the stream, the job looks again every 45 seconds for five minutes.
- **`channel.update`** is looked at a minute after it was sent, so that a title set for the next stream is not taken for the last one's. Get Streams only says which stream is on: its title and category may still be the old ones.
- **`stream.offline`** ends the stream. When it was sent within ten minutes of a start it may be about the stream before a restart, and a streamer with two channels may be live on the other: then the streamer counts as live for five more minutes, until Twitch's list has caught up, and the list decides. It also decides when such an end was handled before the start; until then they count as not live.
- **A stream we recorded** ends on `stream.offline`, or when a newer stream is on its channel. Once none of the streamer's channels is on any more, every stream of theirs still open ends with it, so an end nobody told us of never leaves one running. If it only became ours by a title set after its end, it is deleted.
- **`twitch-category-poll`** (worker, every ten minutes, at minutes 5, 15 and so on) looks for what no message told us. It reads the streams in our games' categories, handles those on channels we watch as if their message had come, and only counts the others: the log has the number, and nothing of them is written anywhere. Then it looks up, by channel, everyone who counts as live and has not been heard from for ten minutes, for a stream that is ours by its title or has moved to our category. A streamer whom Twitch does not list in two looks in a row stops being live, as of the first of the two; a look that Twitch did not answer is none.
- **`games.igdb_id` and `twitch_category_id`** (unique, migration `0053_game_detection_ids`) and `stream_names` are set together by `setGameDetection` (audit action `game.set_detection`), for the streams from then on. While a game has no category, its streams are found by title and code. Streams recorded under a wrong category are not taken back, so the page shows what an ID stands for before it is saved.
- **`stream_followups`** is the hand-off to what comes after a stream of ours: an `activation_check` due at its end (10.3) and a `recap` due 60 minutes later (9.10, P31), written in the transaction that ends the stream. The job that does one asks `dueFollowups` which streams are due, and calls `takeFollowup` for each in a transaction of its own: it is taken once, still due if that fails, and never given for a stream that is live after all. `putOffFollowup` makes it due again later. `sp_app` cannot delete one.

### YouTube subscriptions

Migration `0054_websub_subscriptions` (plan 10.2). `websub_subscriptions` is our list of what we ask Google's WebSub hub to tell us: one subscription for each streamer's channel, to the feed of its uploads. As with Twitch, the list is changed first, and the worker then asks the hub. The hub lists its subscriptions to nobody, so its calls to our callback are all we know of them.

- **A row** has the channel, a random `callback_id` (the end of the address the hub calls, `/webhooks/youtube/<callback_id>`), whether we want the subscription, when the hub last confirmed it and until when it then delivers (`lease_until`), a fingerprint of the address and secret it was last asked with, and since when it has been due, how many tries there were, when the next is due and what went wrong. `sp_app` cannot change which channel a row is for, nor its address.
- **The address is a secret.** Whoever knew it could ask the hub to end the subscription, or to sign with another secret. It is never logged (`redactTokenUrl`) or put in an alert.
- **`websub-sync`** (worker, every minute, up to 40 seconds) asks for what is due: new channels, leases that are half over, those the hub has not confirmed within 10 minutes, and those asked for with other settings (so a new secret or address repairs itself). A failed try waits one minute, doubling to an hour; three failures in a row end the run. The try is written down before the hub is asked, because the hub may call back before its answer has arrived.
- **The hub calls back** (`GET`, api) to ask whether we want a subscription, or its end. A yes is its challenge as plain text, and the lease is counted from then. What is not on the list, or no longer wanted, gets 404, and so does the end of one we still want.
- **Who is on it.** Proving a YouTube channel puts it on the list in the same transaction (`proveChannel`), so a sign-up never waits for YouTube. The migration added the channels proved before.
- **Leaving.** `forgetYouTubeChannel` marks the row unwanted and deletes the channel's `videos` and `youtube_broadcasts`, and the creator's YouTube `live_status` unless another channel of theirs stays. The hub is asked to end the subscription until it has, or until its lease is over, and the row goes with it.

### Videos on YouTube

Migration `0055_youtube_videos` (plan 10.2, 10.6, T43) gives `videos` the channel each is on. `packages/db/src/videos.ts` is the only code that writes them; `apps/worker/src/youtube-notices.ts` decides when.

- **A notice is a hint.** It names a video that was published or changed (not which), or one that was deleted or made private. The `youtube-notice` job looks the video up, in one `videos.list` call of one quota unit, and puts down what YouTube says of it then. So notices may come late, twice or in any order.
- **What makes a video ours** (`matchVideo` in `@sp/domain`): its title, a line of its description or one of its tags names a game by its `stream_names`; or its streamer registered it (`registerVideo`). The code alone does not count, since it may stand under every video they make. `evidence.seen` has each reason (`title`, `description`, `tags`, `registered`), the game it names and since when; what the video's words no longer say goes, and a registration stays. The game is the first the title names, else the description, else the tags, else what the streamer registered it for.
- **A video that is not ours leaves nothing**, and one that stops being ours, is no longer public or is gone loses its row. An unlisted video counts as not public. One that YouTube does not show is looked up a second time after three minutes before it counts as gone, since a new one may take its API a moment.
- **An earlier look-up never overwrites a later one**: `refreshed_at` is when YouTube was asked.
- **When the day's quota is used up**, a notice is tried again every hour until the next day has begun. Any other failure is tried again for two hours.
- **Once a day, a look at the uploads** (`youtube-upload-poll`, worker, every ten minutes for the channels that are due) finds what no notice told us of: one `playlistItems.list` call per channel, and one `channels.list` call per fifty for where their uploads are listed. Of the latest fifty, it looks up those published since the last time, and those that name a game and are not on record: their notice was lost, or the founders have named the game since. `websub_subscriptions.polled_at` and `next_poll_at` say when. A channel is due again a day later only once what was found is on record, and in an hour when YouTube did not answer.

### Links under our videos

Migration `0058_link_checks` (plan 10.2, 10.4, 10.5, P19). The **`youtube-link-check`** job (worker, every two minutes, `apps/worker/src/youtube-links.ts`) fetches the descriptions that are due, fifty for one unit of the quota, and looks in each for a link that sells for its streamer: to a game's page with one of their codes, or to their own `/c/<handle>`. `readStreamerLink` in `@sp/domain` says what such a link is, for the store too. Links to other sites are followed by the safe link checker. Only the answer is stored, never a link or a word of the description.

- **`link_status`** is `ok` (one works), `missing` (none does), `fixed` (one works after none did) or `unknown` (nobody can say yet, and always for a Short). While `links_due_at` is in the past, a look is on its way.
- **Shorts** (`is_short`) are three minutes long at most, and `youtube.com/shorts/<id>` opens without a redirect. When that page does not say, as for visitors from Europe who are led to a page about cookies first, YouTube's own rule does: every upright or square video of that length is one. Their links cannot be pressed. `code_in_text` says whether their title or description gives the code instead, and a check constraint keeps them from ever being `missing`.
- **When it looks.** At once under a new video, after a notice, and when YouTube gives the video another length. After a look that found no working link: 5, 10 and 20 minutes later, then once a day for two weeks. Otherwise every twenty days.
- **A link that gives no answer** counts as missing at the fourth look, 35 minutes after the first. One that had worked before gets two days more, so that no outage makes it look forgotten.
- **An edit wins.** When a notice came in while a description was looked at, `recordLinkLook` writes nothing, and the next run looks at it as it is now.

### When a streamer is active

Migration `0090_link_evidence` (plan 10.3, T37, P18). `creators.activated_at` says since when one of our games was played on their channel and their link worked, both of which have to be so. `recordActivation` in `packages/db/src/creator-activation.ts` writes it once, with the event `creator.activated`, and `referral.first_recruit_activated` for whoever invited them when it is the first of their recruits and the referral is not void. The index `funnel_events_once` keeps each of these to one row a person.

- **On Twitch**, `activation-check` (worker, every minute, `checkStreamLink`) looks at each stream of ours that has ended: at once, and every half hour until two hours after, while something is not proved. Our game was played when the stream had its category or the streamer's code in its title; the name of a game in the title proves nothing. The link worked when a viewer came through it during the stream or in the two hours after, with whichever of the streamer's codes, or when a verified `!game` or `!code` was asked during it (`command_hits`). Then `streams.link_status` is `ok`.
- **On YouTube**, a video of ours is enough, once a link under it sells for the streamer (`recordLinkLook`, above).
- **Who a viewer is** is told when the visit is logged, and stored as `visits.from_viewer`, because the address is gone a moment later and its hash is made with another key next month. A visit is not a viewer's when the streamer is signed in on that browser, or when their dashboard was opened from its device, or from its address in the last 30 days (`account_sightings`, under every IP key there is), and when neither address nor device is known. It counts in the statistics all the same. While visits keep no device ID, the streamer's second device on another network, signed out, looks like somebody else.
- **Suspended and closed accounts** do not become active. A suspended streamer does by the first stream, or look at a video, after they are reinstated.

### Live on YouTube

Migration `0056_youtube_live` (plan 10.2, 10.6). YouTube tells nobody when a stream begins or ends, so `live_status` has two answers for its streamers, and `packages/db/src/youtube-live.ts` is the only code that writes them:

- **Maybe**, for three hours after any notice about their channel (`maybe_live_until`), in the transaction that stores the notice; and from an hour before the time a stream is announced for until three hours after it. The later time counts, and a notice sent twice counts once.
- **Yes**, while a video of theirs is live, whatever it is about. `youtube_broadcasts` has the videos that are live or announced: ID, channel and times, and never a title. That is all that is kept of a stream that is not about our games, and its row goes when it is over.
- **`youtube-live-check`** (worker, every minute) looks again at each video on that list: every five minutes while it is live or within three hours of its announced time, every hour while that time is further off (waiting rooms stand open for months, and some streams never begin). Fifty cost one unit. A video YouTube does not show is looked for once more, five minutes later, before it counts as over. While YouTube does not answer, everyone stays as they were, and once a look is 15 minutes late the run fails.
- **A start without an end** counts as live for twelve hours when YouTube no longer marks the video as live, since YouTube does not always put down an end.
- **Whose word counts.** What is written about a streamer is written with their channels held (`holdingYouTube`), and while a video is followed, an earlier look never replaces a later one.

### The tier of new streamers

Migration `0059_channel_tiers` (plan 9.2, P14). Everyone signs up as `limited`, with a code and links that work, and nothing on their screen says so. `channels.tier_due_at`, which a new channel has by its default, says when its platform is next asked whether it makes its streamer `full`; it is null once that is known. So a sign-up neither waits for Twitch or YouTube nor can forget to have them asked.

- **`twitch-tier` and `youtube-tier`** (worker, every minute, `apps/worker/src/tiers.ts`) ask how old the channel is and when its last video was published: one call for fifty channels and one for each. `tierVerdict` in `@sp/domain` has the rule: at least 30 days old when it signed up, a stream or a video in the last 60 days, and no sign of fraud. The streams we have seen ourselves count too. What the platform says is used and not stored.
- **While it cannot be told**, the streamer stays `limited` and the channel is asked about daily, for 60 days after it signed up. Twitch keeps past broadcasts only for those who switch that on, so an old channel without videos may be live every night: the first stream we see makes it `full`. The same goes for a channel its platform does not show, and for one with a fraud flag about its streamer or their code, which counts until a founder releases it.
- **While the platform does not answer**, it is asked again after a minute, then ever later, and hourly in the end (`tier_waiting_since` says since when).
- **Nothing here lowers a tier.** Whoever finds a sign of fraud does that (M2.24), and setting `tier_due_at` once it turned out to be none has the channel asked about again. A limited streamer also moves up after activation and one cleared sale, without any of this (M2.19).

### YouTube's quota

`youtube_quota` (0056) has the units we have used on each of YouTube's days, which begin at midnight in California. `youTubeMeter` counts and logs every call before it is made, the worker's and the site's. `@sp/config` has the numbers: what a day has (`YOUTUBE_DAILY_UNITS`, Google's default until the quota audit), when the founders are told (80%), and where monitoring stops (90%), which leaves the rest to the channel checks of those who are signing up. When YouTube itself says that nothing is left, monitoring asks again an hour later. A channel check is never held back, and never fails because it could not be counted.

### How long things are kept

`RETENTION_DAYS` in `@sp/config` has the periods, and a test compares them with the Privacy Policy. The worker's **`retention`** job (daily at 04:53 UTC) goes through its list, `PERIODS` in `apps/worker/src/retention.ts`: a thousand of each at a time, in turns, and one that fails stops none of the others. To give something else a period, add it to both, and to the test.

- **Visits** are deleted 90 days after they were made (P20). `foldVisits` adds them to `visit_totals` (migration `0057_retention`: how many for each code, tag, game and UTC day) in the statement that deletes them, so a visit is always in one of the two. Whatever shows a number of visits reads the view `visit_counts`, which has both. `sp_app` cannot delete a total.
- **Crash reports** are deleted 90 days after they came (`dropCrashReports`). Their logs go as fast by the rule of their bucket (docs/infra.md).
- **What YouTube told us** is refreshed or deleted within 30 days (10.2; policy 15.6). `channels.refreshed_at` (`verified_at` until the first refresh) and `videos.refreshed_at` say when it last told us.
  - **`youtube-refresh`** (worker, hourly) asks again about what is 20 days old: fifty channels or videos cost one unit. A video it does not show loses its row. A channel it does not show stays until its time is over, since one that was taken down by mistake is often back within days.
  - **At 28 days** the `retention` job deletes what is left, two days early because a run may fail: a channel with its videos, streams and live status, and the hub is asked to stop (`forgetYouTubeChannel`). The account, its code and its money stay, and the streamer can prove a channel again.
  - When YouTube does not answer, nothing fails: each hour is another try. Once something it did not answer about is 25 days old, the founders get the alert `youtube_refresh`, which is over when nothing is.

## The store

Migration `0035_game_pages` (plan 9.1 P13, 14.1; design 7.3). `games` holds what each game's page says beside its name and price: `pitch`, `genres`, `features`, `content_descriptors` (a game with the genre "Horror" cannot be without them) and `credit`. `game_requirements` has a row per platform and level, null where the game's team has not said yet, and `game_media` the files in the public `assets` bucket by their key (one key art, capsule and trailer per game, up to ten screenshots; a trailer always with its still and captions). The application only reads these: an admin's script changes them (M1a.40). The words seeded are the owners' own facts (plan 2) until the real store text arrives. `getStoreGame(sql, slug)` in `@sp/db` reads a page; the slug never changes, the title may.

Migration `0038_channel_login` (plan 9.9). `channels.login` is a Twitch channel's name as its address writes it, refreshed with the channel's name and picture at each sign-in, and once an hour by `twitch-channel-refresh` in the worker, which asks Twitch about every channel we watch, so a renamed channel keeps its link; null for YouTube, whose addresses take the ID we have. `creatorPage(sql, handle)` in `@sp/db` reads what `/c/<handle>` shows of a streamer and nothing else: name, picture, channels and primary code.

**Whose code works** (6.2, T8, T11; Creator Terms 1.7) is asked in one place, `packages/db/src/codes.ts`: `usableCodes` for a code someone brings, however it is written, and `creatorPageCode` for the page at `/c/<handle>`, which has none while the page is taken down. Every code a streamer was ever given works, once they have agreed to the creator terms, any version of them (`creatorHasAgreed`), and while they are not suspended. Prices, visits, notify-me sign-ups and creator pages all ask it.

**Take-downs.** Migration `0084_page_takedowns` (Creator Terms 24.5). `page_takedowns` holds what a founder has taken off a streamer's page after a report: the whole page, its picture or one video, with the reason, which the streamer reads on their dashboard. A row counts until somebody puts it back, and only one can count for the same thing at a time. The application may add a row and say who put it back and when, and nothing else. Only `takeDownPagePart` and `putBackPagePart` write it, each with its line in the audit log (`creator_page.take_down`, `creator_page.put_back`); a founder does it on `/console/creators/pages`. A page that is down is not found, nor are its pictures, and it applies no code. The streamer's code goes on working in every other link, because only a suspension stops a code (plan 6.2).

## The notify-me lists

Migration `0037_notify_lists` (plan 9.5, 13; T36, T57; `packages/db/src/notify.ts`). A viewer asks to hear once when a game launches, and confirms by email.

- **Every sign-up is a row of its own until one is confirmed**, so the first confirmed one keeps the credit and the form can say the same to every address. `addNotifySignup` writes the row, always unconfirmed, and queues its email in one transaction; `confirmNotifySignup` takes the rows of one person for one game together, so two links pressed at once give one confirmed sign-up. A link works for `CONFIRM_LINK_SECONDS` from when its email went, and only while the game has not launched.
- **Two addresses.** `email` is where mail goes; `email_normalized` says who is one person, and may be somebody else's mailbox (outside Gmail, `maya+launch@` and `maya@` need not reach the same one).
- **Credit** is the streamer's code the browser carried (`creator_code_id`). `uncounted` says why a sign-up does not count for that streamer: `disposable` (the address is on the blocklist in `@sp/domain/disposable`) or `ip_burst` (more than `notify_me.counted` in an hour from one IP address). It is still on the list and still gets its email. `notifyCounts` is the streamer's counter: confirmed, counted sign-ups per game, numbers only (AT-39). Somebody who unsubscribes later still counts.
- **Consent.** `consent_version` is the wording of the sentence the person saw (`NOTIFY_CONSENTS` in `apps/web/storefront/notify-me.ts`). A new wording is a new version; an old one is never edited.
- **On the list or off it: what somebody last chose.** Confirming a sign-up puts them on that game's list, also after an earlier unsubscribe. An unsubscribe, or "News and invitations" turned off, takes the address off every list (`unsubscribed_at`); turning that switch on puts it back. Every way there is goes through `unsubscribeWithin` (the link in an email, one click in the mail app, a reply that says "stop", a founder's stop) or `saveEmailPreferences` (the preferences page, the dashboard's Settings), and so must a new one. The other switches never touch a list.
- **The launch email (LG.4)** goes to `confirmed_at IS NOT NULL AND unsubscribed_at IS NULL`, and asks nothing else of the address: neither its `lead_mail` switch nor an `unsubscribe` suppression, which may be older than the sign-up. Queue one message of kind `launch` for each sign-up, with its `notify_signup_id`. When its turn comes, hours or days later, the send job asks again about that very sign-up (`recipientState` with its ID, then `sendPolicy`), so nobody who has left since gets it. A bounce, a complaint or a `manual` block always wins, and the email keeps its unsubscribe link and headers.
- `sp_app` may insert a sign-up without a confirmation and update only `confirmed_at` and `unsubscribed_at`; it deletes none.
- **The blocklist** is a public list (CC0) copied in at one commit, which its header names. `pnpm --filter @sp/domain disposable:update <commit>` takes a newer one that somebody has looked at.

## The chat commands

`GET /chat/<code>/game`, `/chat/<code>/code` and `/chat/<code>/earn` (api; plan 9.8, T40) answer with the line that a streamer's own chat bot writes for `!game`, `!code` and `!earn`, as plain text. The words are in `@sp/domain` (`chatReplies`), which keeps every line under 200 characters; `chatReply` in `@sp/db` finds what they are about.

- **Whose code it is.** Any code of theirs, however it is written; the reply has the one they have now. The commands stop when the streamer has not agreed to the terms, is suspended or has closed their account. A code that nobody can use gets one sentence, the same whatever the reason, and status 200: of any other status the bots write only the number.
- **`!game`** says which of our games they play now: on Twitch for as long as its list has their stream under that game (`showsItsGame`), on YouTube while the video is live. Else it names the game of the latest stream or video that we found, and without one it leads to their page.
- **`!earn`** has the invite link of a streamer whose invites are unlocked. `canInvite` (`packages/db/src/invites.ts`) is the one place that says whose invite link works.
- **Kept for 30 seconds** in the api's memory and nowhere else (`Cache-Control: no-store`), so that every use of a command reaches us.
- **The limit** (`chat.reply`) is per address alone: with one per code, anybody could silence a streamer's commands.
- **Every use is counted** in `command_hits`, per code, command and minute, once its reply has gone (`countCommand`); a use of a code that nobody can use is none. The row is `verified` once a bot asked from a channel of the streamer's, which only Nightbot tells us (`Nightbot-Channel`, read by `readNightbotChannel`): that alone is evidence, for the activation and for unlocking invites (AT-40). Nightbot does not sign the header, so somebody who knows a streamer's channel ID could forge it. Who typed a command is neither read nor kept. The application can count up and mark a row verified; it can't delete one, or move it to another minute (migration 0085).

## The job queue

The worker's queue is pg-boss in its own `pgboss` schema (migration `0013_pgboss`). The schema is created by a privileged migration, owned by `sp_migrator`, from pg-boss's own construction plan with its BEGIN and COMMIT removed; `sp_app` can read and write it and create nothing, and the worker starts pg-boss with `migrate: false`. To upgrade pg-boss, add a migration from `getMigrationPlans('pgboss', <installed version>)` the same way; never let the worker migrate its own schema.

- The worker uses a direct connection (`DATABASE_URL` without the pool), because pg-boss relies on LISTEN/NOTIFY and session state that a transaction-mode pool breaks (plan 3.6).
- The web app queues too (`webMessageQueue` in `apps/web/lib/message-queue.ts`): pg-boss on the web app's own connections, sending only, with no worker, no schedule and no maintenance, inside the transaction that writes the message.
- Every job is defined once with `defineJob` (retry limit, first retry delay, backoff on, maximum delay, timeout, optional cron) and queued with `enqueue(boss, job, payload, requestId)`. The payload travels with the request ID of whatever queued it, and every log line of the run carries it.
- `worker_heartbeats` (migration `0014_worker_heartbeats`): the `heartbeat` job writes the time every minute.
- On SIGTERM the worker stops taking jobs and lets running ones finish, up to 30 seconds.

## The message send pipeline

Every email to a lead or creator is a `messages` row first (plan 4.1, 3.7; migration `0025_message_outcomes` adds `cancel_reason`).

- **Queue.** `queueMessage(tx, queue, input)` (`@sp/db`) writes the row (its stored kind from the mail's kind through `STORED_MESSAGE_KIND`, the step, template, variant and idempotency key) and queues the `message-send` job in the caller's transaction, so both are written or neither. The same key again changes nothing and queues nothing; the same key for a different message is refused (`MessageKeyConflictError`). The worker queues with `transactionalQueue(boss, jobs)`, the web app and the api with their own queues, all carrying the job's retry policy and its priority. The job takes one message every two seconds or so, so mail somebody waits for (`isAwaited` in `@sp/domain`: a confirmation, a sign-in code, a receipt, an answer, a security notice) has priority 1 and goes before everything else that is queued, such as a wave of invitations (0).
- **Send.** The job (`messageSendJob`, worker) locks the row for the whole send, so two jobs never send it together (the second finds it locked and retries), and leaves a row already sent or cancelled alone. It asks the send policy first, renders with the template the row names (`MESSAGE_TEMPLATES`), marks the row sent before the email goes (a nudge thereby takes its place in the gap, T32), sends through the mailer with the row's idempotency key, and records the provider's ID. The mailer picks the sending stream from the kind and adds the unsubscribe headers to commercial mail.
- **At most once.** Retries back off from 30 seconds to an hour, about two hours in all, well inside the 24 hours Resend keeps a key: a retry after a lost answer gets Resend's first answer, not a second email. A key Resend says was used for other content means an earlier attempt was accepted, and it is recorded as sent without a provider ID. Templates must render the same message every time for the same row.
- **Outcomes.** A row ends sent, or cancelled with a reason: `unsubscribed`, `opted_out`, `bounce`, `complaint`, `manual` (the send policy), `nudge_gap` (another nudge holds the gap), `refused` (an unknown template, a template of another kind, or a message the mailer or Resend refuses; this alerts the founders once per template), or `streamer_action` (T32). A transient failure (Resend unreachable, rate limited or failing; the database) leaves the row as it was and the job is retried; once its retries run out the job fails and the watchdog alerts. Logs name the message, never the address.

## Rate limits

Migration `0015_rate_limits` (plan 3.10). One limiter, `createRateLimiter` in `@sp/db`, serves both services: the api through the `rateLimited(route)` preHandler and the web app through `withRateLimit(route, handler)`. The limits live in one table, `ROUTE_LIMITS` in `@sp/config`, per route and per IP and/or account (or email address, or device code, before there is an account).

- Each limit is a fixed window counted in `rate_limit_hits` with one atomic upsert, so every instance shares one count. Over a limit, the answer is 429 with `Retry-After` and the shared error body (`rate_limited`).
- A bucket stores only a keyed hash of its subject (`rateLimitHash` under the current IP-hash key). A request without a client IP counts in one shared bucket, so a missing proxy header fails safe.
- A per-IP limit counts an IPv4 address on its own and an IPv6 address by its /64 (`rateLimitIpBucket`), because any ordinary IPv6 host can use every address in its /64. Stored IP hashes (`hashIp`) keep the whole address.
- The notify-me form has four (`notify_me*`): tries per IP address in a minute and in a day, emails per address in a day (over it the form answers as always and sends nothing), and sign-ups per IP address in an hour that count for a streamer.
- The worker's `rate-limit-prune` job deletes windows older than a day, hourly.

## Sessions and CSRF

Migration `0016_sessions` (plan 3.4 Auth). Both services sign people in through one store, `createSessionStore` in `@sp/db`: the api with `startSession`, `endSession` and the `requireSession(methods?)` preHandler (`apps/api/src/sessions.ts`), the web app with `startSession`, `endSession`, `currentSession` and `withSession(handler, { methods })` (`apps/web/lib/session.ts`).

- A session token is 32 random bytes; `sessions.token_hash` holds only its SHA-256. The cookie is `__Host-sp_session`: HttpOnly, Secure, SameSite=Lax, Path=/, no Domain, and Max-Age set to the session's absolute limit. A `__Host-` cookie is host-only, so the api reads the web app's session only when people reach both on one origin (App Platform path routing); webhooks and the game API never need it.
- Every session ends at its idle or absolute limit, whichever comes first (`SESSION_POLICIES` in `@sp/config`, by `method`: buyers' email codes and creators' Twitch or Google sign-ins 7 days idle and 30 days absolute; founders' passkeys 30 minutes and 12 hours). A request moves the idle limit on, at most once a minute (`SESSION_TOUCH_SECONDS`), never past the absolute one.
- Sign-in revokes whatever session the browser presented in the same transaction (rotation, against session fixation); `rotated_from` links one person's sessions only. Sign-out revokes and deletes the cookie; `revokeAllForUser` signs an account out everywhere. On the web both are `POST /sign-out` (`apps/web/lib/sign-out.ts`), for creators and founders alike: the form's `returnTo` is where to go next, and `everywhere` ends the person's other sessions too. A deleted account's sessions stop working at once. A 401 never deletes the cookie: a request still in flight with the old cookie when the person signed in again would otherwise delete the new one.
- The cookie parser compares names exactly as browsers do (trimming only spaces and tabs), so a look-alike cookie set by a sibling subdomain, such as one whose name starts with a no-break space, is ignored rather than read as the session or as a duplicate of it. One gap no server parser can close: a browser without RFC 6265bis's rule against nameless cookies whose value starts with `__Host-` sends such a cookie, set by a sibling subdomain, exactly like ours. So no subdomain of the site may serve content anyone else controls.
- `sp_app` may update only `last_seen_at`, `idle_expires_at` and `revoked_at`; a CHECK keeps the idle limit within the absolute one, and a trigger keeps a revoked session revoked. These guard against application bugs: `sp_app` still inserts sessions at sign-in and deletes ended ones. The worker's `session-prune` job deletes sessions 30 days after they ended, daily.
- **CSRF.** Every request that is not GET, HEAD or OPTIONS passes `checkCsrf` in `@sp/domain`: `Sec-Fetch-Site` must be `same-origin` (or `none`, a request the person started), and without it `Origin` must equal `PUBLIC_ORIGIN`; a request with neither header is refused. The web app checks in `proxy.ts`, before any route handler or Server Action; the api checks in an `onRequest` hook. Machine routes opt out with route config `csrf: false` (the `/webhooks` scope does this for all its routes), and such a route cannot read the session cookie. A refusal is 403 `csrf_refused`. The OAuth callback is a GET and is protected by its signed `state` instead (M1a). The one web path exempt is `POST /unsubscribe/one-click` (RFC 8058): mail providers post it from their servers with no origin, its sealed token is the permission, and all it can do is unsubscribe the address the token names.

## Console passkeys

Migration `0017_console_passkeys` (plan 3.4 Auth, 3.9). Founders sign in to the ops console with passkeys only; the server side is `apps/web/lib/console.ts` (WebAuthn through `@simplewebauthn/server`) and `packages/db/src/console.ts`, under `/console/api`:

| Route                                                            | What it does                                                                                |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `POST /console/api/passkeys/options`                             | Registration options, through a link (`{ link }`) or, signed in, for another passkey        |
| `POST /console/api/passkeys`                                     | Registers the passkey; through a link this uses the link up and signs the founder in        |
| `POST /console/api/sign-in/options`, `POST /console/api/sign-in` | Sign-in with any registered passkey (a discoverable credential); starts a `passkey` session |
| `GET /console/api/session`                                       | The signed-in founder and whether they still need a second passkey                          |
| `POST /console/api/founders/{userId}/recovery-link`              | A recovery link for another owner, with a reason (3.9)                                      |
| `GET /console/api/founders/{userId}/passkeys`                    | A founder's passkeys by name and date (never the keys)                                      |
| `POST /console/api/founders/{userId}/passkeys/{id}/revoke`       | Revokes the passkey and ends every session of its founder, with a reason                    |
| `POST /console/api/founders/{userId}/sign-out-everywhere`        | Ends every session of a founder, another owner or yourself, with a reason                   |

- **Founders only.** `passkey_credentials`, `console_registration_links` and `webauthn_challenges` all reference `founders`, which only the owners fill, so no one else can hold a passkey or a link. Console routes take a `passkey` session of a live founder: 401 without one, 403 if the account is no longer a founder.
- **Invites.** `pnpm console:invite <email>` runs with the privileged connection the migrations use (`DATABASE_URL`) and `PUBLIC_ORIGIN`: it creates the account if needed (an existing account matches by its normalized address, and the script names that account's own address), adds it to `founders`, writes `console.invite` to the audit log and prints a link, `<PUBLIC_ORIGIN>/console/register#<token>`. The token sits in the fragment, so it never reaches a server log or a Referer.
- **Links.** An invite or recovery link works once, within a day (`CONSOLE_LINK_SECONDS`); only its hash is stored. A recovery link is for another owner only, its issuer must be a live founder (the database checks both) and stay one (deleting the issuer's account cancels their links), and it is audited (`console.recovery_link.issue`) with the reason.
- **Revoking.** Any owner may revoke any owner's passkey, the last one included (a recovery link replaces it), but not their own last one (409 `last_passkey`). Revoking a passkey ends every session of its founder in the same transaction, and a revoked passkey stays revoked (a trigger). Registering a passkey through a recovery link ends every session the founder had before the new one starts, since whoever holds a lost passkey may hold a session too. Each is audited with its reason (`console.passkey.revoke`, `console.sessions.revoke_all`).
- **Challenges.** Each ceremony gets 32 random bytes, stored with its purpose (and for a registration, the founder and the link), used once within five minutes. The challenge is used up before the response is checked, so a failed attempt cannot be retried with it. The worker deletes challenges a day after they expire.
- **Checks.** The response must come from `PUBLIC_ORIGIN` with its host as the relying-party ID, with user verification (a PIN or biometric), and a sign-in's user handle must match the passkey's founder. Names and reasons may not hold control characters, and a credential must fit the table's limits, or the request is refused with 400. A passkey's signature counter (unsigned 32-bit, stored as bigint) only moves forward (`recordPasskeyUse`, and a trigger), so a replayed or cloned authenticator is refused; a counter of 0 means the authenticator keeps none. Registrations and sign-ins are audited (`console.passkey.register`, `console.sign_in`). The passkey routes share one rate limit (`console.passkey`, 30 per IP per 15 minutes).
- **Tests** verify a registration and three sign-ins recorded from Chromium's virtual authenticator (`apps/web/test-fixtures/passkey.json`, re-recorded with `record-passkeys.ts` there).

## Kill switches, the status banner and the audit log

Migration `0018_switch_changes` (plan 3.8, 14.2). `withAudit(sql, { actor, action, entity, reason }, change)` in `@sp/db` runs a change and writes its `audit_log` row (with the values before and after) in one transaction: a change that throws leaves no row, and a row the log refuses undoes the change. Console actions and owner scripts write their audit rows this way or with `writeAudit` in the same transaction.

- **Switches.** `runtime_switches` holds `lead_waves`, `agent_nudges`, `overlay_alerts`, `payout_drafting` and `checkout:<game>` (on: the feature runs; off: paused), and the `status_banner` row (on: shown, with one sentence of at most 200 characters, a level of info, warning or danger, and an optional link to a path on the site or an https URL).
- **Changes.** Only through the console, `POST /console/api/switches/{name}` (`{ on, reason }`) and `POST /console/api/status-banner` (`{ banner: { message, level, link? } | null, reason }`), for a founder signed in with a passkey; `GET /console/api/switches` lists them. The database enforces it: an update must name a live founder and a new `changed_at`, and by COMMIT a `runtime_switch.change` audit row from that founder at that time, with a reason, must exist.
- **Races.** A change is decided under the row's lock: of two founders making the same change at once, one makes it and the other changes nothing (and writes no audit row); its time is the request's, or just after the last change if that is not earlier, so a server whose clock is behind still records it.
- **Reading.** Services read through `createSwitchReader(sql)`: `isPaused(name)` and `statusBanner()`, from one query cached for 5 seconds (`SWITCH_CACHE_MS`) on a monotonic clock, so every service sees a change within 10 seconds even if the wall clock is stepped. The web app has `webSwitches()`; the api has `app.switches`. A game with no `checkout:` switch counts as paused (a migration that adds a game adds its switch); any other unknown name throws.

## Webhook events and suppressions

Migration `0019_provider_events` (plan 3.3, 3.7). `provider_events` stores each inbound event once, by provider and the provider's message ID, before any work; a worker job applies it and sets `processed_at`, which then stays set. Processed events are deleted after 90 days (`provider-event-prune`), because they hold email addresses.

- **Resend.** `POST /webhooks/resend` (api) checks the Svix signature on the exact bytes received (HMAC-SHA256 over `<svix-id>.<svix-timestamp>.<body>`, a timestamp within five minutes), then stores a bounce or complaint under its `svix-id` and queues the `resend-event` job in the same transaction (pg-boss `send` with the transaction as its `db`), and answers 200. A replay stores and queues nothing; a bad signature gets 400; other event types are acknowledged and not stored.
- **The job** (`resendEventJob`, worker) writes `suppressions` for every recipient of a complaint or a permanent bounce, with source `resend:<svix-id>`, records it against the email it is about (`email_harm`), and marks the event processed, in one transaction. A transient or undetermined bounce is kept and suppresses nobody.
- **Twitch.** `POST /webhooks/twitch` (api) checks EventSub's signature on the exact bytes received (HMAC-SHA256 over message ID, timestamp and body), then the time (within ten minutes). What a message is, only its signed body says, since Twitch does not sign the header that names its type. A check of our callback is answered at once with the bare challenge, and recorded once the answer has gone. An event of a channel on our list, or the end of one of our subscriptions, is stored under its message ID (hashed when it holds characters the column does not take) and queues `twitch-event` in the same transaction; everything else Twitch signed is acknowledged and dropped.
- **YouTube.** `POST /webhooks/youtube/<callback_id>` (api) checks the hub's signature (`X-Hub-Signature`, an HMAC-SHA1 over the exact bytes received; the SHA-2 hashes WebSub allows are taken too). What fails gets 400, and the hub sends it again. Of a notice about a channel we watch, only the IDs of its videos are stored, under a keyed hash of its bytes (the hub gives a notice no ID), its streamer is maybe live from then on (Live on YouTube, above), and `youtube-notice` is queued, all in one transaction. Nothing it says of a video is stored or logged. Everything else that was really signed is acknowledged and dropped. The worker empties the payload once the videos have been looked up, so of a video about something else not even its ID stays, and `youtube-notice-prune` deletes every notice after three days, handled or not.
- **What is kept of a Twitch event** (10.6): the few fields we act on (`storedTwitchEvent`). A `channel.update` that is not about one of our games is dropped on arrival, with no row, no job and nothing of it in the log; of one that is ours by its title alone, the category is not kept. The worker empties the payload as it marks the event processed; the database lets a payload become `{}` only then, and nothing else ever (0050). `twitch-event-prune` deletes every Twitch event after a day, handled or not.
- **Suppressions** are never lifted; an unsubscribe can only become a bounce, complaint or manual block (a trigger refuses any other change), because those stop receipts too.
- **A founder's stop.** Somebody may ask one of us to stop, in a reply or any other way, instead of pressing Unsubscribe. `stopEmails` (on `/console/leads`, logged as `email.stop`) does what Unsubscribe does for them, at every address we have for them, as a stored reply that says "stop" does (`stopWriting`). It is an `unsubscribe` with source `founder:<user id>`, so they can turn mail back on themselves. An address we do not know is stopped too, ahead of any import. The log names the creator, lead, account or sign-up, never the address, and a reason with an address in it is refused. Nothing writes `manual`, the block that stops receipts as well.
- The api queues jobs through a send-only pg-boss instance (`startJobQueue`), creates the queues it sends to if the worker has not yet, and gives each job the queue's retry policy (`RESEND_EVENT_POLICY`, shared with the worker, which applies it to the queue at every start). Connection errors pg-boss reports are logged and reported, never fatal.
- A payload is stored as jsonb with any NUL or unpaired surrogate replaced (`jsonbSafe`), so a signed event is never refused on every retry.

## Founder alerts

Migration `0020_alert_incidents` (plan 3.8). Every alert goes through one notifier: `createAlerter(sql, notify)` in `@sp/db`, whose `raise({ key, title, detail })` opens an incident (one open per key, its detail kept as it opened) or notes that the open one is still happening, and notifies the founders once per incident; a failed notification is retried at the next raise, and `clear(key)` closes the incident, after notifying the founders if that never happened, so its next occurrence alerts again. The worker's notifier (`alertEmailNotifier` in `@sp/integrations`) emails every live founder on the transactional stream (the incident ID and a hash of the address in the idempotency key, the same body on every try, so a retry reaches only the founders who still lack it; one founder's bad address never stops the others) and, where Sentry started, reports the incident to Sentry, grouped by key, for the phone push its alert rules send (M0.36).

The `watchdog` job runs every minute (`apps/worker/src/watchdog.ts`) and owns these incidents, raising each while it holds and clearing it once it is gone:

| Key                           | Condition (defaults)                                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `job_failed:<queue>`          | A job of that queue failed in the last 15 minutes                                                                    |
| `queue_stalled:<queue>`       | A job due over 15 minutes ago has not started                                                                        |
| `events_unprocessed:<source>` | A Stripe event, or a Resend, Twitch or YouTube event, unprocessed for over 15 minutes                                |
| `db_connections`              | Connections in use (`pg_stat_database`) above 80% of what ordinary roles may open                                    |
| `release_mismatch:<id>`       | The newest release of a channel, and the stored file is missing or is another one than its manifest names (plan 8.4) |
| `release_unchecked:<id>`      | The newest release of a channel, registered over 30 minutes ago, and nobody has read its file yet                    |
| `youtube_quota`               | 80% of the day's YouTube quota is used, or YouTube says that nothing is left                                         |

`youtube_quota` means that YouTube monitoring stops for the day, or is about to: new videos and streams come to light only once the next day begins, at midnight in California. Sign-ups go on, and the notices that wait with it are not an incident of their own. If it comes back day after day, ask Google for more (the quota audit, M4.18), then set `YOUTUBE_DAILY_UNITS` in `packages/config/src/youtube.ts` to what was granted.

Twitch monitoring has its own (`apps/worker/src/eventsub.ts`), cleared by `eventsub-sync` unless noted:

| Key                         | Condition                                                                                                                                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eventsub_revoked:<reason>` | Twitch ended one of our subscriptions. It is made again, except after `user_removed` or `authorization_revoked`. Over once every subscription delivers again and an hour has passed without another. |
| `eventsub_missing`          | A subscription we want has not delivered for over an hour                                                                                                                                            |
| `eventsub_limit`            | Twitch refuses more subscriptions: the application is at its limit                                                                                                                                   |
| `eventsub_cost`             | Our subscriptions cost 80% of what Twitch allows the application (raised and cleared by `eventsub-reconcile`)                                                                                        |

YouTube monitoring raises `websub_renewal` (`apps/worker/src/websub.ts`) while a subscription has been due for over an hour without the hub confirming it: a renewal, which leaves about five days before that channel goes quiet, or a new channel's first. `websub-sync` clears it.

It raises `youtube_refresh` (`apps/worker/src/youtube-refresh.ts`) when YouTube has not answered for days about channels and videos that must be refreshed or deleted within 30 days: three are left. `lastError` in the alert, and the `youtube-refresh` lines in the worker's log, say why: usually the API key or the day's quota. If nothing is done, those streamers have to prove their channel again; their accounts, codes and money are not touched.

`tier_unanswered:twitch` and `tier_unanswered:youtube` (`apps/worker/src/tiers.ts`) mean that the platform has not answered for a day about someone who signed up; `error` in the alert is what it said last. They have their code and earn as everyone does, but stay on the limited tier: no playtest builds, and no place in "Live now". Each is over once everyone has an answer.

`queue_urgent:<item>` belongs to the founder queue: a legal or press reply waits for a decision (below). `claude_unavailable` and `reply_waiting:reply_sign_in` belong to replies (below): Claude refuses our requests or a reply was given up on, and leads who want in wait for an approved sign-in reply.

Later tasks raise their own keys through the same alerter: bounce or complaint spikes (M1a.19), Stripe disabling the webhook (M2.6) and nightly ledger invariants (M2.34).

## The game API

Migration `0040_idempotency_sealed` (plan 4.2, 8.1, AT-10). `api_idempotency` keeps the answer to each game request that carries an `Idempotency-Key`, by scope (the operation and the caller) and key, with a SHA-256 of the request:

- **One transaction.** `answerOnce` (`@sp/db`) inserts the key first, then runs the work, then stores the answer, all in one transaction. A repeat at the same time waits on the primary key for the first to commit (at most 2 seconds, then the api answers `idempotency_in_progress`), and reads its answer. A crash halfway leaves neither the key nor the work.
- **Sealed.** An answer can hold a licence token or a refresh token, which the database keeps only as an ID or a hash. So the exact bytes of the answer are kept under `SEALING_KEYS` (AES-256-GCM, bound to the row's scope, key and request), and nothing in the row can be read without them.
- **Successes only.** A CHECK refuses any other status, and a trigger lets the answer be recorded once. Work that throws leaves nothing. Work that is refused keeps what it wrote but not its key, so one key can serve a whole round of polling.
- **A day.** The worker's `idempotency-prune` job deletes answers after 24 hours, hourly.

Migration `0041_device_activation` (plan 8.2, 8.3, P11). A player activates a game on a device with two codes: the game polls with the device code, and the player types the user code on `/activate`.

- **Secrets.** A device code is its row's ID and 32 random bytes. The row keeps only a SHA-256, and the comparison takes the same time wherever two hashes differ.
- **Pace.** `device_codes.last_polled_at` says when a code was last polled, and every poll locks the row. So `slow_down` counts the same on every api process.
- **Approval.** `approveActivation` (`@sp/db`) picks the licence, writes it on the code, and gives the install one of the licence's places in `devices`, all in one transaction. The code's licence and approver never change after that.
- **At most 3 devices.** The `devices_limit` trigger locks the licence, then counts, so two approvals at once cannot both take the last place. The number is `MAX_ACTIVE_DEVICES` in `@sp/config`; changing it takes a migration too, and a test compares the two.
- **One row per install and game.** A removed device keeps its row (`removed_at`). An install that is activated again, by anyone, gets the same row back, under the new licence.
- **Lock order.** The code, then the licence, then the device, then its tokens. Keep to it in new code, and requests wait for each other instead of deadlocking.
- The worker's `device-code-prune` job deletes codes a day after they expired, hourly.

Migration `0042_refresh_tokens` (plan 8.3, P11). An approved device gets a licence token (a signed JWT, good for 30 days without a connection) and a refresh token, which it exchanges for the next pair. `giveFirstLicence`, `refreshLicence` and `readTokenLicence` are in `packages/db/src/licences.ts`; the api signs and checks (`apps/api/src/game/licences.ts`).

- **What is stored.** `licence_tokens` has the ID, key ID and dates of each licence token, never the token. `refresh_tokens` has a SHA-256 of each refresh token, and when it was first used, superseded or revoked. A trigger lets each of those be set once.
- **Rotation.** Each refresh gives a new refresh token. The one before goes on working until another token of the device is used for the first time, which then supersedes the rest. So a game that never got its answer asks again, and two refreshes at once both succeed.
- **Theft.** A superseded token that is used means that two copies are about, and nobody can tell whose is whose. Every refresh and licence token of the device ends, the api logs a warning with the device's ID, and the player activates the game again. The device keeps its place.
- **A device that is removed**, or that someone else activates, loses its tokens in the same statement: the `devices_end_tokens` trigger does it, whichever code changed the row.
- **A licence that ends or is on hold** has its tokens refused, not revoked. `entitlements.status` is read at every request, so a failed refund or a won dispute (plan 5.5, 6.7) that makes it `active` again gives the player everything back.
- **Races.** Whoever gives a token holds the licence `FOR SHARE`, and so does the trigger on `licence_tokens`. A refund at the same moment comes either before, and there is no token, or after, and the token is refused.
- **Last seen.** Every request with a good licence token moves `devices.last_seen` on, at most once a minute.
- The worker's `refresh-token-prune` job deletes refresh tokens once they have expired, a year after they were given, daily. Rows of `licence_tokens` stay: offline play and refunds are checked against them.

Migration `0070_release_tokens` (plan 8.4, 14.2). `release-cli` runs on a founder's computer, uploads a build and registers it. It has no passkey, so a founder makes it a token in the console.

- **Little power.** A release token lists and registers releases (`packages/db/src/release-tokens.ts`, `releases.ts`). It publishes nothing, and what it registers must carry the signature of the offline release key. The console answers those two requests to a token only, never to a session cookie.
- **Short life.** 8 hours, checked at every request, and one live token for each founder: a new one ends the one before it. Whatever ends all sessions of a founder ends it too (`revokeUserSessions`).
- **What is stored.** The row's ID and a SHA-256, as for device codes. `sp_app` can add a row, and later only say when it was last used and that it ended, which is final.
- **Always audited.** A deferred trigger refuses a token without its `release_token.make` entry, by the same founder and with a reason, in the same transaction. Registering a release writes `release.register`, which names the token.
- **Registering.** `registerRelease` takes the lock of the `releases_forward` trigger first, so two at once get an answer each: `registered` and `sequence_taken`. The same manifest again is the same release. A version that players have already belongs to one build for good.

Migration `0071_release_checks` (plan 8.4, AT-34). The worker's `release-check` job reads each build that a new release names, once and as a stream, and compares its SHA-256 with the manifest (`apps/worker/src/release-check.ts`, `packages/db/src/release-checks.ts`). `hash_verified_at` is set only on a match, and a CHECK refuses to publish without it.

- **One reader.** `claimBuildCheck` gives a build to one worker, which says every 30 seconds that it is still reading (`hash_checking_at`). After 5 silent minutes another worker may take the build, and then only its word counts.
- **One file, many releases.** A build is stored under its own hash, so releases that name the same file are settled together. That is how uploading a wrong file again repairs the release that failed.
- **What was wrong.** `hash_failure` is `missing` or `different`. A missing file is looked for again every 10 minutes while its release is the newest of its channel. A different one waits for a new upload, and `release-cli publish` sends that by itself. A connection that breaks is neither: the next run reads the file again.
- **Publishing.** `publishRelease` lets one of two builds have a version, and never puts out a release behind one that players have. It writes `release.publish` in the audit log.
- **What players get.** `currentRelease`: the last release that was published for a game, platform and channel. After a rollback that is the one with the older version, since its manifest is the newer one. `mayFollow` says which licences get a channel (plan 8.2): every one gets `stable`, a playtest licence `playtest` too, and nobody `early` until proven sellers can ask for it (M4.14).

### Free copies

Migration `0072_free_copies` (plan 4.1, 9.2, T36, P14). A licence without an order is a free copy: `creator`, `playtest` or `review`. A person has one of each kind for a game at a time, which a partial unique index keeps true. Only `packages/db/src/free-copies.ts` gives and ends them.

- **Creator copies.** Every creator has one of each game from the moment their account works: a channel is proved and the Creator Terms are agreed to. It stays through a suspension and ends when the account closes. One that a founder ended does not come back by itself.
- **Playtest copies.** While a game's `status` is `playtest`, until `playtest_ends_at`, every full-tier creator with a verified channel has one. The `entitlements_playtest_gate` trigger refuses one to anybody else, whatever asks for it. It ends with the playtest, with the tier, or with a suspension.
- **Nobody hands those two out.** `syncFreeCopies`, the worker's `free-copies` job, brings them all in line every five minutes; with 20,000 creators that takes under a second. "I agree" gives new creators theirs at once, and a failure there is only logged, so that it never stops a sign-up.
- **A playtest** is opened, moved and ended on the console's Free copies page, 90 days ahead at most (audit actions `game.open_playtest` and `game.end_playtest`). Its copies are given or ended in the same transaction. When its time comes, the job ends it.
- **Review copies** are given on that page by email address (`review_copy.give`; the log names the account, not the address). One that no device has used can be taken back (`review_copy.take_back`). One in use ends only as section 14 of the Game Licence says.
- **Which copy a device plays under.** The playtest copy first, then the creator's, a bought one, and a review copy (`LICENCE_ORDER` in `activation.ts`). A playtester has a creator copy too, and only a playtest copy gets playtest builds.

### The licence agreement, accepted in the game

Migration `0073_game_licence_accepted` (plan 8.1). A game shows the licence agreement (EULA, `content/legal/eula.md`) at its first launch, and sends the version the player accepted with every request for its first licence.

- **The version in force** is the one at the head of the text, which the api reads once when it starts. The answer to a new activation names it, so that a game installed long ago can show the current text. Without that version nothing is given, and the game hears so on its first poll, before anybody approves the device.
- **What is stored.** A row in `terms_acceptances` with the document `eula`, in the name of the licence's holder, with the licence and the install: once for each version, and never changed. What a person agrees to on the website is about the account alone, and has neither.
- **A newer version.** A game that shows it after an update sends it with the next refresh, and it is stored too. A refresh never fails over it: a player who says no plays on under the version they accepted (Game Licence, clause 17.3).

### Downloads

Migration `0074_downloads` (plan 6.5, P7). The update prompt in a game asks `POST /v1/game/{game}/downloads`, and the library on the website asks `POST /library/downloads`. Both go through `giveDownload` (`packages/db/src/downloads.ts`), so a licence is held to the same rules in both places.

- **Who gets what.** A live licence gets the build that is current on a channel it may follow, and no other: a build that players had to leave is given to nobody. The website also checks that the licence belongs to the person who is signed in.
- **The link** is a presigned GET that works for 15 minutes (`DOWNLOAD_URL_MINUTES`). Whoever has it can download the build, so no log line holds it. The answer to it says `private, no-store`, so that no cache gives the file out afterwards.
- **The log** has one row for each link that was given: the licence, the release and the time. The app adds rows and can neither change nor delete them. A row does not say that the file was fetched, since Spaces does not tell us.
- **The limit** counts those rows: 10 in 6 hours for each licence (`DOWNLOADS_PER_LICENCE`). A refused request uses nothing up, and neither does a repeat with the same `Idempotency-Key`.
- **Races.** The licence stays locked from the check to the log. A refund at the same moment comes either before, and there is no link, or after, and finds the row. Two requests at once cannot both be the last one allowed.

### Playtime

`play_sessions`, from migration `0011` (plan 8.5, T60). A game starts a session, sends a heartbeat every minute, and ends it (`packages/db/src/play.ts`, `apps/api/src/game/play.ts`).

- **One row for each session,** however long it lasts. `covered` is an `int4multirange` of minutes since 1970. A heartbeat adds the minute in which it comes in, by our clock, so nothing a device says makes play longer.
- **The total of a licence** is `playedMinutes`: the length of the union of its sessions' minutes. Two devices at once, and whatever is sent again, count once. Ask that function, and add nothing up elsewhere.
- **Heartbeats are numbered.** `last_seq` is the highest number so far, and one that is not above it adds nothing. The row's lock decides between two at once.
- **Whose it is.** A session belongs to the licence and the install that started it. For any other, the ID is unknown (`session_not_found`), or taken when it tries to start with it (`session_conflict`).
- **When it began and ended** is what the device says, as far as that can be right: not in the future, not more than 30 days ago, and no end before the last heartbeat. Those two times are for people to read. Rules go by `covered`.
- **What the database holds.** A trigger lets a session only gain minutes and end once, whoever asks.

Migration `0075_offline_play` (plan 8.5, AT-29, AT-30). Without a connection a game keeps the times it was played, by the device's clock, and sends them in a batch later (`packages/db/src/offline-play.ts`).

- **Counted as heartbeats would be:** one minute for each full minute of an interval. A session that is part online and part offline is one row.
- **Only time that a licence token covered.** The rows of `licence_tokens` for this licence and install say when that was, so they are never deleted. A revoked token covers its time to the end: a game without a connection cannot know that it was revoked.
- **Never more than has passed.** What a batch claims ahead of our clock does not count. It is kept in `claimed_ahead`, because the same batch may come again once those times are over, and must add nothing then.
- **The batches of one licence wait for each other,** so that the `minutes_added` of two devices add up to what the licence gained.
- **A session of which nothing counts leaves no row,** unless some of it was ahead. So a licence without rows is one whose playtime nobody knows, which is not the same as 0 minutes.

### Chapters

`game_events` holds the chapters and checkpoints that a creator reaches in their copy (plan 8.2, T60; `packages/db/src/chapters.ts`). `recordChapters` keeps each event once, by the ID the game gave it. `seriesProgress` lists what one licence has reached, with the first and the last time.

- **Creator copies only.** The api refuses any other kind of copy before it reads the body, because the Game Licence (9.3) promises that no other copy sends chapters.
- **The time is the device's,** unless it cannot be right: later than now, or longer ago than a game keeps its queue. Then it is the time we got it.

### Crash reports

`crash_reports` has one row for each crash that a player agreed to report (plan 8.2, 8.6; `packages/db/src/crashes.ts`). Its `id` is the one the game made for the crash, so a report that is sent again counts once. `reportCrash` keeps the report and signs a URL for the log, good for 15 minutes. The game sends the log to the bucket itself, and the api never sees it.

- **The URL takes one private file** of the size and type the game declared, at most 5 MiB, and nothing else: all of that is signed.
- **A second report of the same crash** gives another URL for the same log, for 30 days. If the ID is another install's, there is nothing to send, so nobody can replace that log.
- **It works before activation,** with the install ID alone and a stricter limit. With a licence token the token says which install it is. To find the crashes behind a refund request, go from the licence to its `devices`, and from their `install_id` to the reports.
- **Whether a log came** is not known here. The game sends it to the bucket, so ask the bucket for `log_object_key`.

## The founder queue

Migration `0060_founder_queue` (plan 14.2, P36), on the table from `0012`. `packages/db/src/queue-kinds.ts` declares each kind once: what its evidence must hold (a strict schema that clips long text instead of refusing the item), its line and its sections in the console, what is read only as a founder opens the item (`detail`), whether founders hear at once, its rule (a decision, the days until it applies, and what blocks it at the deadline), and its decisions, each with what it says, whether it needs a reason or an answer, and what it changes. A new kind is an entry there and in the table's CHECK.

- **Opening.** `openQueueItem(tx, { kind, subject, evidence, now })` joins the caller's transaction. One item per kind and subject is open at a time (unique index), so a job that runs twice opens one; a kind whose subject is one event (a Stripe item, a reply) never opens a second, even after the first was decided. Never put a buyer's or lead's words in evidence when they are stored sealed elsewhere: name the row in the subject and open it in the kind's `detail`, as a reply does.
- **Deciding.** `decideQueueItem()` takes the row's lock, refuses an item that was decided already with a `QueueError` that says what was decided, and records the decision, what it changes (`apply`) and its audit row (`founder_queue.decide`) in one transaction. `apply` writes rows only; a refund at Stripe or an email belongs to the job that watches those rows.
- **The rules.** The worker's `founder-queue-rules` job runs `applyQueueRules()` every minute: an item past its deadline is decided by its own rule (`founder_queue.default`, by `system:founder_queue`), each in its own transaction, skipping one a founder is deciding at that moment. When something now blocks the rule (another refund, a fraud flag), the default is withdrawn (`founder_queue.withdraw_default`, with why) and the item waits for a founder.
- **What the database holds.** The application may only insert open items and set the decision columns. Triggers make a decision final, take one only from a live founder, or from the item's own rule at its deadline, and refuse at COMMIT any change without its audit row.
- **Telling founders.** `founder-queue-urgent` raises `queue_urgent:<item>` for each open urgent item (a legal or press reply) and clears it once decided. `founder-digest` runs hourly and sends each founder one digest a week, due on Monday at 07:00 UTC (`FOUNDER_DIGEST` in `@sp/config`): counts, the coming deadlines and what the rules decided, never what an item is about. `founder_digests` records who has had which week's, so a late run catches up and nobody gets two.

## Replies

Migrations `0061_reply_intake` and `0062_reply_actions` (plan 4.1, 11.3). What people send in answer to our emails is stored once, whoever sent it, sorted by a job, and acted on by code or by a founder. What they wrote is sealed as it is stored and opened only to classify it or to show it to a founder: it is never in a log, a job's payload or a queue item.

- **Where replies arrive.** The worker's `reply-intake` job (`apps/worker/src/replies.ts`) reads an `InboundSource` (`@sp/integrations`): what waits, one message, and that it is done. Resend receiving and a mailbox both fit it (O10, ADR 0002); `fixtureInbox` holds raw messages in memory. The job is registered with its first real source (M1b.3). A message is done at the source only once it is stored here; one that fails waits for the next run and holds up no other, and one that can never be read (no sender, past the limits) is logged by its ID and put away.
- **Reading a message.** `parseMail` reads a raw message within limits (10 MB, 50 levels, 500 parts, 256 kB of headers) and never opens an attachment or a message inside it. `wordsOf` takes the plain part, or the HTML one as text when the plain part says nothing, and `ownWords` (`@sp/domain`) strips the history quoted with it: Gmail's and Apple's "On … wrote:" lines, Outlook's header blocks and `>` lines, in the languages leads are likely to use. Answers written between our lines are kept. When only history is left, all of it is kept and marked `whole`.
- **What is stored.** `storeReply` seals `{ subject, text, whole, attachments, quotedFor }` under `reply:<id>` and queues `reply-classify` with the reply's ID, in one transaction, keyed by `<source>:<its ID there>`, so a message that is delivered twice is stored once. The tokens in links of ours that came back in a quote are taken out first. The sender is matched by the normalized address: a live creator first (by the account's address, or by the lead they were), then a lead, else nobody. A stranger's reply is stored and read like any other.
- **"Stop" is final.** `storeReply` first asks `stopRequest` (`@sp/domain`) whether the reply asks us to stop writing: "unsubscribe", "stop" and "remove me" in the ways people write them, in English and the other languages leads are likely to use, but not "I can't stop watching", "please don't remove me" or a newsletter's footer. If it does, `unsubscribeWithin` runs in a transaction of its own before anything else, so neither a model nor the queue nor the reply's own row can come in between. It covers the address they wrote from, the ones our quoted emails went to (read from the unsubscribe links in them) and those of the account and the lead they belong to, with source `reply_filter`. A forged sender counts too: a wrong stop costs an email, a missed one a promise. A bare request is filed as read (`model` is `keywords`); one that says more is left for the classifier. The wordings are tested against the fixture set `@sp/domain/fixtures/stop-requests`: add a missed one there first.
- **`sender_check`.** What our receiving server's DMARC check found about the `From` address: `pass`, `fail` or `none`. Only the first `Authentication-Results` header under that server's own name counts, and two `From` headers count as a failure.
- **Programs.** Bounces, out-of-office answers, mailing lists and our own mail coming back are known by their headers and stored as `auto_reply` (`model` is `headers`): nothing is classified, and nothing counts as engagement. A list's headers alone do not make a lead or a creator a program, since some tools people write with add them.
- **Limits.** 20 replies a day are read from one address (`REPLIES_READ_PER_SENDER` in `@sp/config`), and 50 from everyone we do not know (`REPLIES_READ_FROM_STRANGERS`). Later ones are stored but not read, and one queue item says so, so two machines that answer each other cost nothing and fill nothing. A request to stop counts past any limit.
- **Sorting.** `reply-classify` (`apps/worker/src/reply-classify.ts`) asks Claude (`classifyReply` in `@sp/integrations`, the model in `ai_model`) what the person wants. It is told the stripped reply, the subject and where the lead stands, nothing else, and its answer is kept before anything follows from it, so a step that fails never asks twice. A refusal, an answer that was cut off or does not fit the form, and a job that never got an answer all put the reply before the founders unsorted. So does a worker without `ANTHROPIC_API_KEY`.
- **What follows** is the table of plan 11.3 step 5, in `replyActions` (`@sp/domain`), not the model's to choose. `actOnReply` does it in one transaction with the reply locked, so a repeated job does it once:

  | Category                          | For a lead                                                                                                |
  | --------------------------------- | --------------------------------------------------------------------------------------------------------- |
  | `unsubscribe`                     | Our mail to them stops, whatever the doubt, with source `reply_classifier`                                |
  | `auto_reply`                      | Nothing, and no engagement                                                                                |
  | `interested`, `sent_channel_link` | The channel is kept, and the sign-in email goes once per lead (`lead.reply_sign_in`, an approved variant) |
  | `question`                        | The channel is kept, and a founder answers, from a draft of Claude's                                      |
  | `not_a_streamer`                  | The lead is closed                                                                                        |
  | `hostile`, `other`                | A founder looks                                                                                           |

  Every category but `auto_reply` records `lead.engaged` at the time the reply arrived, credited to the last email the lead had had by then, which ends their sequence. A reply about money, the law, the press or someone's own data goes to a founder whatever its category. When Claude is not sure, or the address fails its check, nothing but a stop happens until a founder decides; when it says a person should read the reply (`needs_human`), nothing is sent and no lead is closed until then. Creators and strangers are never answered from code.

- **Settled.** `settled_at` says that nothing more is due. Until then the lead's sequence is held (`sequenceHold` gives `reply`), so nobody gets E2 while their reply waits. `reply-actions` runs every minute and does what is left: what goes with a founder's category, what became of a sign-in email (sent, refused, or its job lost), and replies that nothing sorted within four hours, which go to the founders.
- **A founder's decision.** The `reply` item opens the sealed words as it is shown (`replyEvidence`) and offers three decisions. `answer` sends the founder's answer (below). `sort` files the reply under a category (`human_label`, beside what Claude said), and the worker acts on it as if Claude had been sure; filed as a question, it comes back as a second item (`inbound_question:<id>`) with a draft. `done` says a founder dealt with it, settles it and records the engagement.
- **Grants.** `sp_app` may insert and read replies and fill in `classification`, `model`, `human_label` and `settled_at`; the sender, the match and the sealed words never change.

### Answers

Migration `0063_answers` (plan 11.3, P22). The model drafts, a founder sends: nothing here sends anything by itself.

- **The answer bank.** `answer_bank` holds what the model may draft from: a topic, the question and the answer, with a slot for every figure. The first 14 entries are `ANSWER_DRAFTS` (`@sp/emails`), and are drafts until a founder approves them at `/console/messages/answers`. An approved entry never changes (a trigger): new wording is a draft that `replaces` it, and approving that one retires the other. A founder approves the wording they read, or is told that someone changed it. At most 60 entries are in use or in draft at once.
- **Drafts.** A lead's or creator's question that waits for a founder queues `reply-draft` with the reply's ID, and `reply_drafts` keeps what came of it. The job (`apps/worker/src/reply-draft.ts`) gives Claude the reply, its subject and the approved entries, and nothing else. What comes back is checked as every template is (`checkDraft`, AT-48): a figure outside a slot, an unknown slot or a link that is not ours, and it is `rejected`, shown to the founder with what is wrong and never put in the field. No approved entry means no request (`no_answers`), and the worker asks again within a minute of the first approval. A question that is also about disputed money, a legal matter or the press gets no draft unless a founder files it as a question; a stranger's never gets one.
- **Sending.** `sendAnswer` runs inside the founder's decision: the message (kind `answer`, stored as `reply`), its job, the words in `reply_answers` and the settled reply are one transaction, once per reply. The trigger `messages_answer_by_founder` refuses, at COMMIT, any `reply` message without a variant that has no such row, or whose queue item that founder did not decide with "Send answer". It goes to the address the lead gave us, or where the creator wrote from.
- **Who may get one.** Someone who asked something after they unsubscribed may be answered, once: `sendPolicy` compares the two times. A bounce, a complaint, a founder's stop and a reply that itself says "stop" are final. The send job asks again just before it sends.
- **Sealed.** Drafts and answers repeat what people wrote, so both are kept only sealed (`reply_draft:<id>`, `reply_answer:<id>`), and go when the reply goes.

### How well replies are sorted

Migration `0064_reply_checks` and `tools/eval-replies` (plan 11.3, 15 M1b, P23). A founder sees what Claude doubted, never what it was wrongly sure of, so both parts ask for a founder's category (`human_label`) and measure against it.

- **Weekly checks.** The worker's `reply-checks` job (daily at 05:23 UTC, so before Monday's digest) picks replies of the last seven days at random that Claude sorted and code dealt with, and opens a `reply_check` item for each: at most five a week, and at most five open (`REPLY_CHECKS_A_WEEK`). `confirm` files the reply where Claude did and changes nothing else. `sort` files it elsewhere, and the worker does what goes with that within a minute: it opens a lead again that was closed as `not_a_streamer`, but never lifts a stop and cannot take back an email. `skip` files nothing.
- **The eval.** `pnpm eval:replies` has the model sort the labelled set in `tools/eval-replies/fixtures/replies.jsonl` (invented replies, no person's) as the worker would, and prints the agreement per category and overall. It exits with 1 under 90% (the M1b exit). It also names the mistakes that no founder would see. `--mock` replays `answers.jsonl` and needs no key: CI runs it, which proves the way from the request to the score, not the model. `--record` writes the model's own answers there in place of those written by hand. Do it once with a key, and again after every change to the instructions or the model.
- **With founders' categories.** `--from-db` adds every reply that a founder filed, read live and kept nowhere else; the report names them by ID only. The model reads them again, told the stage the person was at when they wrote. With `--mock`, what it said when they came is compared instead. Founders file what Claude doubted, so expect less agreement here than on the set.

## Backups and the restore drill

Besides the managed backups and point-in-time restore (plan 3.9), the worker's `weekly-dump` job (Sundays 02:23 UTC) writes a logical dump to the backups target: `dumps/<time>.dump` (`pg_dump --format=custom`) and, last, its manifest `dumps/<time>.json`. The dump runs inside one repeatable-read transaction that exports its snapshot, counts every table of `public` and `pgboss` in that snapshot, and has `pg_dump --snapshot` read the same one, so the manifest's counts are exactly what the dump holds however busy the database is.

- `pnpm db:dump` makes one now; `pnpm db:restore-drill [--keep]` restores the latest finished dump into a new scratch database (`pg_restore --no-owner --no-privileges`), compares every table's count with the manifest, prints the result, drops the scratch database and exits 1 on any difference.
- Both read `BACKUP_DATABASE_URL` (a direct connection, not the pool, whose role can read every table and create databases), the backups target (`BACKUPS_BUCKET` on Spaces with its own credentials, or `LOCAL_STORAGE_DIR` in development) and optionally `PG_BIN_DIR`. The worker's image needs `pg_dump` and `pg_restore` 16 (M0.30).
- Object storage is `ObjectStorage` in `@sp/integrations`: `spacesStorage` (the S3 API, presigned GETs of at most 7 days, Content-Disposition for downloads) and `localDirectoryStorage` (development and tests, with signed local URLs).

## The expand-then-contract rule

A deploy must be safe to roll back without a schema rollback (plan 3.8). So every schema change that could break the running version is split across releases:

1. **Expand.** Add the new column, table or index alongside the old one. New columns are nullable or have a default. Nothing the running version uses is renamed, retyped or removed.
2. **Migrate.** Ship code that writes both shapes and reads the new one. Backfill existing rows in a separate migration or job.
3. **Contract.** Only after the new code has run in production and no rollback target still needs the old shape, remove the old column, table or constraint in a later release.

Never in one release:

- rename or drop a column or table that the previous release reads;
- add a NOT NULL column without a default;
- tighten a constraint that existing rows or the previous release's writes would violate.

The append-only tables (`ledger_entries`, `hold_events`, `funnel_events`, `referral_voids`, `audit_log`) are never rewritten by a migration. A correction to them is a new row.
