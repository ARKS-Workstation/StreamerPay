# StreamerPay build progress

The task list the build loop works through, one task per iteration. Scope comes from `docs/build-plan.md` (the § numbers, T-, P- and O-numbers below refer to it). Look, voice and motion come from `docs/design.md` (written "design 6.2" below). Working rules are in `CLAUDE.md`.

## Rules

1. **Statuses.** `- [ ]` is todo and `- [x]` is done. Nothing else goes in the box.
2. **Order.** Take the first `- [ ]` task in file order that is not BLOCKED (and, in M5, not GATED). Do exactly one task per iteration.
3. **BLOCKED.** A task that needs something only the owners can provide carries `BLOCKED: <exactly what is needed>` on its line and is skipped. Never fake the missing thing: no invented keys, no pretending a live check passed. If a task turns out to be blocked midway, add the marker to its line, add it to "Blocked on the owners" at the end of this file, commit that change and move on. When the owners provide the item, remove the marker.
4. **GATED (M5 only).** `GATED: <trigger>` means the task starts only after its trigger has happened and someone has written the date it happened on the task's line.
5. **Done.** A task is done only when every "Done when" check passes and the work is committed and pushed to `claude/wonderful-gates-mzp4sc`. Tick the box and add one sub-line, `- Verified: <what was run and what it showed>`, in the same commit as the work. Commit message: `<ID>: <title>`.
6. **Size.** Each task is one focused session and one commit, roughly 1 to 4 hours. If a task proves bigger, first split it in this file into lettered tasks (M0.7a, M0.7b), then do the first one.
7. **Always green.** Every commit keeps `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build` passing, and CI green.
8. **Mocks are fine unless the check says live.** Stripe, Twitch, Google, Resend, Claude, Cloudflare and Spaces are tested with recorded fixtures, mocks and test keys. Checks that need a live account are separate BLOCKED tasks. Production code paths never contain mock data.
9. **Proposals and deviations.** PROPOSED items (P-numbers) and the design proposals in design Appendix B are built as written, with values in config; they block nothing. The one exception is P34: until the owners sign it off, build URLs are signed for the CDN hostname, as plan §3.6 says. Any other deviation from the plan goes in "Deviations for owner sign-off" at the end of this file.
10. **Stop.** When every remaining task is BLOCKED or GATED, stop and report the "Blocked on the owners" list.

### Conventions

- Packages are named `@sp/<folder>` (`@sp/web`, `@sp/ledger` and so on). The layout is §3.5 plus `packages/ui` (the design system, design 12.1) and `packages/testing` (the test-database harness).
- Relative imports carry no file extension (`from './keys'`), which the shared Bundler resolution allows, so Next's Turbopack compiles the workspace packages' TypeScript directly (since M0.19).
- Acceptance tests from §16 carry their number at the start of the test title, `AT-01` to `AT-48`. "AT-06 passes" means `pnpm at:report --require 6` exits 0 (built in M0.4).
- **UI checks** apply to every task that adds or changes a page, a component or an email:
  1. Built only from `@sp/ui` tokens and components; stylelint and the copy test from M1a.1 pass.
  2. A Playwright test drives the page in Chrome at 375 px and 1440 px wide, in the dark and light themes, with committed screenshot baselines.
  3. axe-core finds no serious or critical violations, and the page meets the design 11 checklist items that apply to it.
  4. Under reduced motion (`reducedMotion: 'reduce'` or `data-motion="reduce"`) nothing travels or scales (design 6.4); otherwise motion follows the design 6.2 catalogue, travel and fades use only `transform` and `opacity` (colour changes per design 6.3), and nothing on the design 6.3 list animates.
  5. Every action works by keyboard alone, with visible focus.
  6. Copy follows the design 9 voice (plain, exact, a gamer talking to a gamer; the words "for gamers" never appear) and the copy rules in `CLAUDE.md`. Money figures come only from ledger and config slots (§11.5).

### Environment (this container)

- Node 22 and pnpm 10.
- PostgreSQL 16 server binaries in `/usr/lib/postgresql/16/bin`, with the `btree_gist` and `pgcrypto` extensions available. Tests start their own throwaway cluster (M0.3); CI uses a `postgres:16` service.
- Chrome for Testing at `/usr/bin/google-chrome`, for Playwright and Lighthouse.
- Docker is installed.
- No Unity, Unreal or Godot editor and no .NET SDK. Engine SDK code is written and unit-tested only where the engine is not needed; engine-side verification is BLOCKED until a machine with the engine is available.
- No live keys. Stripe, Twitch, Google, Resend and the Claude API are built against test modes, fixtures and mocks. Turnstile uses Cloudflare's published test keys.
- Deployment to DigitalOcean is BLOCKED until the owners provide the account and the final domain (O12).
- Never commit a secret, a private key or real personal data. Keys committed for tests are generated for tests and labelled TEST.

---

## M0 Foundations and operations (§15 M0)

M0 builds no web pages. The console shell's server side (passkeys, audit log, kill switches) is built here; its pages are built in M1a.10a and M1a.10b, on the design system (see "Deviations for owner sign-off").

- [x] **M0.1** Monorepo scaffold (§3.4 P1, §3.5)
  - Done when: pnpm workspaces and Turborepo hold every folder in §3.5 plus `packages/ui` and `packages/testing`, each TypeScript one with a `package.json`; TypeScript strict, ESLint, Prettier and Vitest are shared from the root; `engines.node` is 22 and `packageManager` is pnpm 10; `.gitignore` covers `.env*`; `pnpm install --frozen-lockfile && pnpm build && pnpm lint && pnpm typecheck && pnpm test` exits 0 from a fresh clone; the Commands section of `CLAUDE.md` lists install, dev, test, typecheck, lint and migrate.
  - Verified: from a clean copy of the tree, `pnpm install --frozen-lockfile && pnpm build && pnpm lint && pnpm typecheck && pnpm test` all exit 0 (Next.js 16.5 build, tsup builds of api and worker, 14 lint and 14 typecheck tasks, 1 test passing); `pnpm format:check` clean.
- [x] **M0.2** CI on every push (§15 M0 exit 1)
  - Done when: `.github/workflows/ci.yml` runs install, lint, typecheck, test (with a `postgres:16` service), build and a gitleaks secret scan on every push and pull request, with the Turborepo cache; the run for the pushed commit is green (`gh run list --limit 1`, or the Actions page).
- [x] **M0.3** Real-Postgres test harness (§3.4 Tests)
  - Done when: `@sp/testing` starts a throwaway PostgreSQL 16 with `/usr/lib/postgresql/16/bin/initdb` and `pg_ctl` on a free port (or uses `DATABASE_URL` when set, as in CI), gives each test file a fresh database, and tears everything down; Vitest global setup uses it in every package; `pnpm --filter @sp/testing test` proves `CREATE EXTENSION btree_gist` and `CREATE EXTENSION pgcrypto` work.
  - Verified: `pnpm --filter @sp/testing test` passes 3 tests (PostgreSQL 16, `CREATE EXTENSION btree_gist` and `pgcrypto`, separate per-file databases dropped afterwards) on a throwaway cluster started by the Vitest global setup; the full `pnpm test` also passes with `DATABASE_URL` pointed at an existing server; no `/tmp/sp-pg-*` directories remain after a run.
- [x] **M0.4** Acceptance-test report (§16)
  - Done when: `pnpm at:report` runs the suites with Vitest's JSON reporter and prints AT-01 to AT-48 as missing, passing or failing, read from test titles that start with `AT-NN` (several tests may share a number: the number passes when at least one test carries it and every test carrying it passes, and is failing if any of them fails or is skipped); `--require 1-3,11` exits non-zero unless all listed numbers pass; a self-test covers missing, passing, failing and partly failing cases.
  - Verified: `pnpm at:report` runs the whole suite with the JSON reporter and lists AT-01 to AT-48 (all 48 missing today, exit 0); `pnpm at:report --require 1-3,11` exits 1 naming the four missing numbers; 5 self-tests in `tools/at-report` cover title parsing, missing/passing/failing/partly failing/skipped, `--require` parsing and the CLI exit codes.
  - Verified: GitHub Actions run 48012094795 on commit 4325f87 is green: format check, lint, typecheck, tests against the `postgres:16` service (through `DATABASE_URL`), build, and the gitleaks secret scan. The first run (67cbe3a) failed on the format check and was fixed in 490d98d.
- [x] **M0.5** Decided-term config (§2, §6.3)
  - Done when: `@sp/config` holds every config key in the §2 table with its stated value and `ai_model`, validated with Zod at start; `config.test.ts` asserts each value (T5, T9, T16-T18, T22, T25, T26, T30-T32, T34, T42, T48, T60); a missing or malformed environment variable stops start-up (test); `snapshot()` returns the frozen values an order snapshot stores.
  - Verified: `packages/config/src/config.test.ts` (12 tests) asserts T5, T9, T16-T18, T22, T25, T26, T30-T32, T34, T42, T48 and T60, that the terms are frozen and validated with Zod at load (inconsistent splits are rejected), that `snapshot()` returns the frozen order-snapshot values, and that a missing or malformed environment variable throws `EnvironmentError` naming it without echoing its value; `pnpm test`, `lint`, `typecheck` and `format:check` pass.
- [x] **M0.6** Money, IDs and email normalization (§4 conventions, §5.2)
  - Done when: `rhu(a, b)` in `@sp/ledger` (bigint, half-up), UUIDv7 IDs, and `normalizeEmail` in `@sp/domain` (lowercase; plus-tags removed; dots removed for gmail.com and googlemail.com) have unit tests and fast-check properties: `rhu` matches a reference BigInt implementation on random inputs, and normalization is idempotent.
  - Verified: `rhu` and `bpsOf` (bigint, half-up) match an independent BigInt reference on 5,000 fast-check runs, stay within half a cent of the exact quotient, and reproduce the plan 5.4 shares; `uuidv7()` gives RFC 9562 version-7 IDs that sort in creation order across 20,000 IDs, including a frozen or backwards clock; `normalizeEmail` is idempotent on 2,000 fast-check addresses and folds case, plus-tags and Gmail dots (googlemail.com folded into gmail.com; a local part that starts with "+" is kept). 40 tests pass; lint, typecheck and format clean.
- [x] **M0.7** Allocation and boost math (§5.2-§5.4, T16-T19)
  - Done when: pure `allocate()` and `boostTopUp()` in `@sp/ledger` (no I/O) cover the outcomes credited, referred, boosted, boosted and referred, self_purchase, no_code and free_copy; N of zero or less returns "post nothing, flag the order"; AT-01 (the §5.4 table plus the cozy, SZR and no-code examples, to the cent), AT-02 (fast-check over N from 1 cent to $100,000 in every case) and AT-03 pass; `pnpm at:report --require 1-3` exits 0.
  - Verified: `pnpm at:report --require 1-3` exits 0 (AT-01 to the cent for the plan 5.4 table, cozy, SZR and no-code; AT-02 over 20,000 fast-check cases; AT-03). Two independent reviewers checked it against plan 5.2-5.4 (2,000,000 exhaustive N values and 400,000+ random cases at the agreed rates: no errors) and found four defects, now fixed with tests: rates totalling exactly 100% with two shares could over-allocate by a cent (now rejected, plus a property test over random accepted rates); a boost could be applied to a sale without a commission line (boostTopUp now takes the sale lines); a referred sale now posts its platform line as 0 (plan 5.2 step 8); N of zero or less is flagged before attribution, and a free copy is allocated like a no-code sale (plan 5.2 steps 5-9).
- [x] **M0.8** Database tooling and roles (§3.4, §4.2, §3.8 deploys)
  - Done when: drizzle-kit with plain SQL migrations in `packages/db/migrations`; migrations create the roles `sp_migrator` (owner), `sp_app` (application) and `sp_definer` (owns definer functions); `pnpm db:migrate` applies from empty on the test Postgres; a test shows `sp_app` cannot create tables; `docs/db.md` states the expand-then-contract migration rule.
  - Verified: `packages/db/src/migrate.test.ts` (6 tests on the test Postgres) applies all migrations from empty and reports nothing pending on a second run, shows the three NOLOGIN roles exist, that `sp_migrator` owns what migrations create, that `sp_app` gets "permission denied for schema public" on CREATE TABLE and cannot read `schema_migrations`, and that an edited applied migration stops the run. `pnpm db:migrate` against a throwaway cluster applied `0000_roles`, then reported the database up to date, and stopped on a malformed `DATABASE_URL`. `drizzle-kit generate --custom` adds a numbered SQL file and journal entry to this journal (probe file removed). `docs/db.md` states the roles, the deployment login users and the expand-then-contract rule.
- [x] **M0.9** Schema: people, creators, channels, codes (§4.1 People, §4.2, T8)
  - Done when: tables `users` (email plus `email_normalized`), `sessions`, `oauth_identities` (no token columns), `terms_acceptances`, `creators`, `channels` and `creator_codes` exist; tests: code uniqueness is case-insensitive, the format CHECK rejects bad codes, DELETE on a code raises, one primary code per creator, `sp_app` cannot UPDATE `creator_codes.creator_id`, and UNIQUE (platform, platform_channel_id) holds.
  - Verified: migration `0001_people` creates `users`, `sessions`, `oauth_identities` (no token columns), `terms_acceptances`, `creators`, `channels` and `creator_codes`, plus a SQL `uuidv7()` default. `packages/db/src/people.test.ts` (12 tests on the test Postgres): "Maya" is stored as MAYA and "maya"/"MAYA" are then rejected by the case-insensitive unique index; the format CHECK rejects 7 bad codes and accepts 3 good ones; DELETE and TRUNCATE on codes raise even for the owner; a second primary code is rejected; `sp_app` gets permission denied updating `creator_id` or `code` but may switch `is_primary`; UNIQUE (platform, platform_channel_id) holds; accepted terms cannot be changed or deleted by `sp_app`. `schema.test.ts` checks the 7 Drizzle definitions match the migrated columns, types and nullability.
- [x] **M0.10** Schema: games and commerce (§4.1 Commerce, §4.2 one copy per account)
  - Done when: `publishers`, `games` (seeded `horror`, `cozy`, `szr` with the T5 prices, the T22 limits and the group publisher), `orders`, `entitlements`, `refunds`, `disputes`, `stripe_events` and `api_idempotency` exist; tests: a second created, paid, partially refunded or disputed order for the same buyer and game is rejected, the same for active purchase entitlements (the database half of AT-27), and the primary keys on `stripe_events.event_id` and `api_idempotency (scope, key)` hold.
  - Verified: migration `0002_commerce` creates `publishers`, `games` (seeded `horror`, `cozy`, `szr` at 2999/999/1299 cents, 14 days and 120 minutes, under the group publisher; a test checks the seed equals `@sp/config`), `orders`, `entitlements`, `refunds`, `disputes`, `stripe_events` and `api_idempotency`. `packages/db/src/commerce.test.ts` (20 tests): for each of created, paid, partially refunded and disputed, a second order for the same buyer and game is rejected, and refunded, dispute-lost, expired and failed orders free the slot; a second live purchase entitlement is rejected, including while suspended (the database half of AT-27, 5 tests); primary keys on `stripe_events.event_id` and `api_idempotency (scope, key)` hold; slugs are permanent; `sp_app` cannot change prices, the snapshot or delete orders; charged amounts and N are written once; the price, code-source and N CHECKs hold. The schema test now also checks the Drizzle definitions cover every migrated table.
- [x] **M0.11** Schema: ledger tables, append-only and idempotent (§4.1 Ledger, §4.2)
  - Done when: `ledger_entries`, `creator_boosts` and `hold_events` exist; one shared trigger raises on UPDATE or DELETE of `ledger_entries` and `hold_events` (reused later by `funnel_events`, `referral_voids` and `audit_log`); `sp_app` has only INSERT and SELECT on them; `insertEntryGroup(tx, key, lines)` returns the existing group when the key repeats; tests: UPDATE and DELETE on `ledger_entries` fail as `sp_app` and as the owner (M0 exit), the boost key (creator_id, slot) with slot 1-5 and UNIQUE order_id hold, and AT-11 passes.
  - Verified: migration `0003_ledger` creates `ledger_entry_groups` (holding the unique idempotency key for a whole posting; see docs/db.md), `ledger_entries`, `creator_boosts` and `hold_events`, all guarded by the shared `forbid_update_delete()` trigger and with only INSERT and SELECT for `sp_app`. `packages/db/src/ledger.test.ts` (10 tests): `insertEntryGroup()` posts the referred horror sale with the referral linked to its commission; AT-11 passes (a repeat and two concurrent posts with one key write one group); a key reused for different lines throws; UPDATE, DELETE and TRUNCATE on `ledger_entries` fail as `sp_app` (permission denied), as `sp_migrator` and as the superuser (append-only); the boost key (creator_id, slot), slot 1-5 and UNIQUE order_id hold and slots are never given back; holds are append-only. `pnpm at:report --require 1-3,11,27` exits 0.
- [x] **M0.12** Ledger group-sum and over-reversal triggers (§4.2)
  - Done when: a deferred constraint trigger checks each entry group at commit (a sale group sums to the order's N, a boost or void group to 0, a reversal group to minus the reversed N) and a trigger rejects any reversal that takes an original line past zero; tests: a sale group summing to N minus 1 cent fails at COMMIT, a zero-sum boost group passes, a second full reversal of the same line fails.
  - Verified: migration `0004_ledger_checks` adds deferred constraint triggers on `ledger_entry_groups` and `ledger_entries` that run `ledger_check_group()` at COMMIT, a BEFORE INSERT trigger on reversal and referral links, and an attribution lock on `orders`; the rules are listed in docs/db.md. Sale = N (only when N > 0), boost, void and reattribution = 0, refund and dispute withdrawn = -N after the sale with every sale, boost, void and reattribution line left at zero, failed refund and dispute reinstated = minus the group they negate in full; company fee lines sit outside N. A sale pays a commission only on a credited order, to the code's creator, and the game's publisher; a boost needs the standing sale, its slot and at most the publisher's share; a posting is written in one transaction; each line kind is reversed only by its matching kind, on its own account; a later self-purchase posts a reattribution (plan 13); posting is READ COMMITTED only, serialized per order and per reversed line with advisory locks. `packages/db/src/ledger-checks.test.ts` (52 tests): a sale group at N - 1 cent fails at COMMIT after every INSERT succeeded; a zero-sum boost group passes and a non-zero one fails; a second full reversal of the same line fails; two concurrent reversals commit exactly once and a boost racing a refund is refused (both tests fail with their lock removed); plus the isolation, ordering, attribution, boost, void, fee, reinstatement, one-level and line-order rules. Adversarial review rounds 1, 2 and 3 found 9, 8 and 4 issues; all are fixed and tested. The M0 milestone review re-examines the ledger. The check that a referral line has a `referrals` row and no void comes with the `referrals` table in M0.13. Full `pnpm test` passing; typecheck, lint and format:check clean.
- [x] **M0.13** Schema: referrals, voids, audit log (§4.1, §4.2, T48)
  - Done when: `referrals` (primary key `referred_creator_id`, CHECK referrer differs from referred, a trigger requiring the referrer to have signed up earlier), `referral_voids` and `audit_log` (both insert-only) exist; `sp_app` has no UPDATE or DELETE on `referrals`; AT-22 passes, and the first half of AT-21 (the application role cannot update or delete a referral) passes.
  - Verified: migration `0005_referrals_audit` creates `referrals` (primary key `referred_creator_id`; CHECK the referrer is not the recruit; a trigger requiring the referrer to have signed up earlier, an invite-link referral to be written with the recruit's account, and a new referrer to be a recorded correction; no DELETE or TRUNCATE for anyone), insert-only `referral_voids` (read-only for `sp_app`) and append-only `audit_log`; `sp_app` has no UPDATE or DELETE on `referrals`. The ledger now checks referral lines against it at COMMIT: a credited sale pays the streamer's referrer only while the referral is not voided, and a voided referral's share handed back by a failed refund moves to the platform in the same transaction. `packages/db/src/referrals.test.ts` (20 tests): AT-22 (self-referral, a later-signed-up referrer and a cycle are rejected) and the first half of AT-21 (`sp_app` cannot update or delete a referral; nobody can delete one) pass, plus one referrer ever, sign-up-only invite referrals, corrections, voids, the audit log and the referral-line rules. An adversarial review found 5 issues (the application could add a correction referral or rewrite a creator's sign-up time, the referral check could be run before the lines existed, a paid and absorbed share was wrongly refused after a void, and sign-up could set its own lock time); all are fixed and tested. `pnpm at:report --require 1-3,11,21,22,27` exits 0; full `pnpm test` passing; typecheck, lint and format:check clean.
- [x] **M0.14** Definer functions: referral correction, void, code reassignment (§4.2, T48, P13, P33)
  - Done when: `SECURITY DEFINER` functions owned by `sp_definer`, each with a pinned `search_path` and each writing `audit_log` in the same transaction: `correct_referral` (rejects after `referral_correction_days` or after the recruit's first credited sale), `record_referral_void` (records the confirming founder) and `reassign_code` (only before the code has any credited sale); AT-21 passes in full; tests cover the void and the reassignment rules.
  - Verified: migrations `0006_definer_roles` (run as the connecting user, like `0000_roles`: makes `sp_migrator` a member of `sp_definer` and fixes the default function privileges) and `0007_definer_functions` create `correct_referral`, `record_referral_void` and `reassign_code`, each `SECURITY DEFINER`, owned by `sp_definer`, `search_path` pinned to `public, pg_temp`, executable by `sp_app` and not by PUBLIC, each writing `audit_log` in its transaction; `sp_definer` has only the column grants they need. `packages/db/src/definer.test.ts` (17 tests): AT-21 passes in full (a correction within the window and before any credited sale is applied and audited; one after `referral_correction_days`, kept equal to `@sp/config` by a test, or after the recruit's first credited sale is rejected); a missing referral can be added as a correction, a voided referral is final, a reason and a real founder are required, REPEATABLE READ is refused; a void records the confirming founder once, with an audit entry, and `sp_app` cannot insert one directly; a code is reassigned only before any credited sale, keeps the new owner at one primary code, and `sp_app` cannot change `creator_id` directly. Found and fixed on the way: `0000_roles` used a per-schema default-privilege revoke, which has no effect, so every function had been callable by PUBLIC; a test now checks that none is. An adversarial review found 8 issues, all fixed and tested: a paid sale still awaiting attribution now counts as the first sale for corrections and reassignments, and a payment through a code takes the code and referral locks (a two-connection race test fails with those locks removed); the correction window is measured at the correction's own time; the acting founder must be on a new `founders` list (see deviations); only the definer functions may write their audit actions; `sp_definer` loses CREATE on the schema after its functions exist (`0008_definer_lockdown`) and its unused ledger grants; the reassignment's audit entry records `is_primary`; the runner's role-migration list is documented as choosing the starting role only. `pnpm at:report --require 1-3,11,21,22,27` exits 0; full `pnpm test` 202 passing; typecheck, lint and format:check clean.
- [x] **M0.15** Schema: leads and messages (§4.1, §4.2, T31, T32, T34)
  - Done when: `leads`, `suppressions`, `messages`, `inbound_replies`, `message_variants` and `funnel_events` (append-only) exist; tests: the EXCLUDE constraint rejects a second nudge to a creator within 14 days and allows one at day 14 (M0 exit), a fourth `sequence_step` for a lead is rejected (the database half of AT-47), and a fourth approved variant for a step is rejected.
  - Verified: migrations `0009_extensions` (`btree_gist`, run as the connecting user) and `0010_leads_messages` create `leads`, `suppressions` (the application cannot lift one), `messages`, `inbound_replies` (bodies only encrypted, with a key version), `message_variants` (approved wording fixed, retired stays retired) and append-only `funnel_events`. `packages/db/src/messages.test.ts` (22 tests): the EXCLUDE constraint rejects a second nudge to a creator within 14 days, before or after, and allows one at day 14, with `gate_until` set by a trigger from `nudge_min_gap_days()` (kept equal to `@sp/config`) whatever the application sends (M0 exit); a fourth `sequence_step` for a lead, or a step sent twice, is rejected (the database half of AT-47; titled `AT-47 (database half)`, the sending half comes with the sequence sender); a fourth approved variant for a step is rejected; a sent message is a record; funnel events, suppressions and variants cannot be deleted by the application. An adversarial review found 9 issues, all fixed and tested: the nudge gap is computed in whole hours so a session time zone with a daylight-saving change cannot shorten it, a nudge send time cannot be backdated, and a sent nudge's gate cannot be recomputed; an approved variant cannot go back to draft; a launch email belongs to no creator, so it cannot dodge the nudge gap or file a viewer's address under a streamer; a sent message's idempotency key is fixed; one lead per address, its address fixed and the sequence sent only to it; a cancelled queued nudge is recorded and can never be sent; reply bodies must look like ciphertext and the classification holds only its fixed fields. `pnpm at:report --require 1-3,11,21,22,27,47` exits 0; full `pnpm test` passing; typecheck, lint and format:check clean.
- [x] **M0.16** Schema: payouts and game data (§4.1 Payouts and Game, §4.2)
  - Done when: `payout_profiles`, `payout_batches`, `payouts`, `payout_items` (partial unique on `ledger_entry_id` where not released), `device_codes`, `devices`, `licence_tokens`, `releases` (UNIQUE (game_id, platform, channel, manifest_seq) plus the increasing-sequence trigger), `play_sessions` (`covered` as a multirange), `game_events` and `crash_reports` exist; tests: one ledger line cannot sit in two unreleased payout items, and a `manifest_seq` lower than the latest is rejected.
  - Verified: migration `0011_payouts_game` creates `payout_profiles` (versioned; bank details only encrypted and as a keyed hash; the application can record only checks), `payout_batches` and `payouts` (forward-only states; payouts positive, with fixed payee and amount), `payout_items` (partial unique on `ledger_entry_id` where not released; only the payee's own lines; amount equals the lines' net at COMMIT), `device_codes`, `devices`, `licence_tokens`, `releases` (UNIQUE (game_id, platform, channel, manifest_seq) and the increasing-sequence trigger), `play_sessions` (`covered` as an `int4multirange`), `game_events` and `crash_reports`. `packages/db/src/payouts-game.test.ts` (16 tests): one ledger line cannot sit in two unreleased payout items, and once released it can be paid again; a `manifest_seq` lower than or equal to the latest is rejected, a rollback is a higher sequence, channels count separately; a release does not change and is published only after its hash check; payouts pay only the payee's lines, netted to their amount, never negative; batches and payouts move only forward; user codes use the consonant alphabet; overlapping sessions count 90 distinct minutes, not 120. An adversarial review found 12 issues, all fixed and tested: a payout item is released only, and all together, when its payout failed, and is never inserted released, so no line is paid twice; a payout pays only the payee's own current, verified, screened profile; a paid or exported referral share's reversal must be absorbed by the company and an unpaid one must not (T23, with a `payOut()` test helper running a real batch); payouts and items follow their batch (added only to a draft batch, exported from an approved one, paid or failed in an exported one; a batch exports and closes only with all its payouts); only a founder approves a batch; play minutes are finite and from 2025 on, and a session only gains minutes; device codes, licence-token revocation and new releases only move forward. Full `pnpm test` passing; typecheck, lint and format:check clean.
- [x] **M0.17** Schema: monitoring, support and ops (§4.1 Monitoring, Support, Ops; §13; §14.2)
  - Done when: `live_status`, `streams`, `videos`, `visits`, `command_hits`, `notify_signups` (partial unique per game and email where confirmed), `overlay_tokens`, `support_threads`, `runtime_switches`, plus `founder_queue_items` (§14.2) and `account_sightings` (device and IP-hash sightings per user, for §13) exist; tests cover the notify-me uniqueness; a schema snapshot test passes after `pnpm db:migrate` from empty.
  - Verified: migration `0012_monitoring_ops` creates `live_status`, `streams`, `videos`, `visits`, `command_hits`, `notify_signups` (partial unique per game and email where confirmed), `overlay_tokens`, `support_threads`, `runtime_switches` (seeded; the application can only flip them), `founder_queue_items` and `account_sightings`. `packages/db/src/monitoring.test.ts` (6 tests): a second confirmed sign-up for the same game and email is rejected while the first keeps its credit, and another game or an unconfirmed duplicate is fine; one live overlay token per creator, stored only hashed; the kill switches are seeded and the application cannot add, remove or rename one; IP sightings need a hash and key version; command hits are per whole minute; founder queue items are resolved by a person or their default. The schema snapshot: `packages/db/src/schema-snapshot.test.ts` runs `pnpm db:migrate` on an empty database and compares the result with the committed `packages/db/schema-snapshot.json` (regenerated by `pnpm --filter @sp/db schema:snapshot`), and it passes. Full `pnpm test` passing; typecheck, lint and format:check clean.
- [x] **M0.18** Keyed hashes and encryption helpers (§3.6, §7.4, §10.6)
  - Done when: HMAC helpers for IP and bank-account hashes with key versions (current and previous kept, monthly rotation) and AES-256-GCM sealing with a key version (for bank details and reply bodies) live in `@sp/domain`, with keys read only from the environment; tests: a value hashed under last month's key still matches (the helper half of AT-26), tampered ciphertext fails, and pino redaction keeps key material out of logs.
  - Verified: `packages/domain/src/keys.ts` reads versioned keyrings only from `IP_HASH_KEYS`, `ACCOUNT_HASH_KEYS` and `SEALING_KEYS` (`<version>:<base64>`, highest version current, lengths checked, errors naming the variable but never the value, keyrings that print without their keys), hashes canonical IPs and account numbers with HMAC-SHA-256 per purpose, matches under every kept version, and seals with AES-256-GCM bound to a context; `logging.ts` gives a pino logger with shared redaction. `keys.test.ts` (14 tests) and `logging.test.ts` (1, covering 11 log shapes): an IP hashed under last month's key still matches after rotation and stops matching once that key is dropped (the helper half of AT-26, titled `AT-26 (helper half)`); tampered ciphertext, another row's context, a truncated value or a dropped key all fail; old sealed values still open; pino output contains none of the keys, the authorization or cookie headers, or nested key, token and password fields. Documented in docs/secrets.md. An adversarial review found 8 issues, all fixed and tested: logs are also scrubbed by value, so secrets nested deeper, in arrays or on errors never appear, and more header casings, `DATABASE_URL` and provider secrets are redacted; an IBAN hashes the same with the paper "IBAN" prefix and needs a valid mod-97 check; a domestic account hashes with its country and bank; degenerate keys and empty seals are refused; the rotation rule keeps a version until the next one has been current for 35 days. Full `pnpm test` passing; typecheck, lint and format:check clean.
- [x] **M0.19** Web app skeleton (§3.1, §3.6 client IP, §3.8)
  - Done when: the Next.js App Router app serves `/healthz` only (no pages yet); pino logs carry a request ID; Sentry starts only when a DSN is set; the client IP is read only from the configured trusted proxy header; security headers (CSP, HSTS, Referrer-Policy) are set; `pnpm --filter @sp/web build` passes; route tests cover `/healthz` and the client-IP helper.
  - Verified: `apps/web` serves only `/healthz` (the placeholder page is gone; `/` is a 404); `proxy.ts` (Next 16's Proxy) keeps a plausible incoming `x-request-id` or issues a UUIDv7 and sets a per-request nonce CSP; `next.config.ts` adds HSTS, Referrer-Policy, nosniff, X-Frame-Options and Permissions-Policy; `instrumentation.ts` starts Sentry only when `SENTRY_DSN` is set, through `startSentry` in `@sp/integrations`, which collects no personal data and strips `/o` and `/join` tokens; the client IP comes only from `TRUSTED_PROXY_HEADER` (`clientIp` in `@sp/domain`). `apps/web/web.test.ts` (5 tests), `packages/domain/src/requests.test.ts` (3) and `packages/integrations/src/sentry.test.ts` (2) cover `/healthz`, request IDs on log lines, the CSP and headers, Sentry starting only with a DSN, and the client-IP helper. `pnpm --filter @sp/web build` passes (Turbopack; relative imports in the workspace are now extensionless so it can compile them), and `next start` answered `/healthz` with every header, the echoed request ID and a log line carrying it. Full `pnpm test` 304 passing; typecheck, lint and format:check clean.
- [x] **M0.20** API app skeleton (§3.1, §3.3, §3.6, §9.7)
  - Done when: the Fastify and TypeBox app serves `/healthz` with `trustProxy`, request IDs, one error format, raw-body capture on webhook routes, Sentry only when a DSN is set, and pino redaction of `/o` and `/join` tokens; `app.inject` tests cover each.
  - Verified: `apps/api/src/server.ts` builds the Fastify app with the TypeBox type provider: `/healthz` with a response schema; `trustProxy` and `request.clientIp` from `TRUSTED_PROXY_HEADER` only; request IDs kept when plausible, issued otherwise, echoed in `x-request-id` and logged as `requestId`; one error body `{ error: { code, message, requestId } }` for not-found, validation, expected (`ApiError`) and server errors, a 5xx hiding its cause and reported to Sentry when `SENTRY_DSN` started it; a `/webhooks` scope whose bodies arrive as exact bytes in `request.rawBody`; a request serializer that logs `/o` and `/join` URLs without their tokens and never the client's address. `apps/api/src/server.test.ts` (6 `app.inject` tests) covers each. The `tsup` bundle (workspace packages bundled, third-party dependencies external) started with `node dist/main.js` answered `/healthz` with the request ID, returned the error format, and logged `/join[redacted]`. Full `pnpm test` 307 passing; typecheck, lint, format:check and build clean.
- [x] **M0.21** Worker skeleton (§3.1, §3.3, §3.8)
  - Done when: pg-boss runs on a direct connection, jobs register through one pattern that carries the request ID, a heartbeat job writes a timestamp every minute, retries back off, and shutdown is graceful; a test queues a job on the test database and sees it run with its request ID.
  - Verified: migration `0013_pgboss` (privileged, generated from pg-boss 12.41's construction plan) creates the `pgboss` schema owned by `sp_migrator` with read and write grants for `sp_app`; `0014_worker_heartbeats` adds the heartbeat table. `apps/worker` starts pg-boss on the direct `DATABASE_URL` with `migrate: false`, registers jobs through `defineJob`, `registerJobs` and `enqueue` (request ID in the envelope and on every log line; retries with backoff), schedules `heartbeat` every minute, and stops gracefully on SIGTERM. `apps/worker/src/worker.test.ts` (4 tests, connected as `sp_app`): a queued job runs with the request ID of whatever queued it, also in its log lines; a failing job is retried with growing delays (about 1 s, then about 2 s); the heartbeat writes a timestamp and is scheduled `* * * * *`; a running job finishes before a graceful stop returns. The `tsup` bundle starts and stops at its environment check. Full `pnpm test` passing; typecheck, lint and format:check clean.
- [x] **M0.22** Rate-limit middleware (§3.10)
  - Done when: one Postgres-backed limiter (per IP and per account) serves Fastify and Next.js route handlers from a single table of route limits; a test proves a public POST over its limit returns 429 with `Retry-After` (M0 exit).
  - Verified: `createRateLimiter` (`packages/db/src/rate-limit.ts`, migration `0015_rate_limits`) counts fixed windows per route and per IP and/or account with one atomic upsert, storing only keyed hashes, from the one `ROUTE_LIMITS` table in `@sp/config`; the api uses it through the `rateLimited()` preHandler and the web app through `withRateLimit()`; the worker prunes old windows hourly. Tests: `packages/db/src/rate-limit.test.ts` (5: over the limit until the window ends with the right Retry-After, per-account limits, 25 concurrent requests allow exactly 10, only hashes stored, pruning), `apps/api/src/rate-limit.test.ts` and `apps/web/rate-limit.test.ts` (a public POST over its limit returns 429 with `Retry-After` in the shared error format, M0 exit; another IP or address is unaffected), and the worker's prune job. Full `pnpm test` 321 passing; typecheck, lint, format:check and build clean.
- [x] **M0.23** Turnstile verification (§3.10)
  - Done when: a server-side Turnstile check in `@sp/integrations` reads its secret from the environment; unit tests with mocked siteverify answers cover pass, fail and already-spent tokens; an opt-in test uses Cloudflare's published test keys.
  - Verified: `verifyTurnstile` in `packages/integrations/src/turnstile.ts` posts the token, secret and client IP to siteverify, fails closed (a missing or oversized token, an unreachable or erroring Cloudflare, a wrong secret), reports an already-spent token as `spent`, and can require our hostname and the form's action; `turnstileSecret()` reads `TURNSTILE_SECRET_KEY` only from the environment. `turnstile.test.ts`: 6 tests with mocked siteverify answers (pass, invalid, spent, hostname and action mismatch, missing, unavailable, misconfigured, the secret from the environment). The opt-in test with Cloudflare's published test secrets (`TURNSTILE_LIVE_TEST=1`) is skipped by default; it could not run here because this container cannot reach challenges.cloudflare.com. Full `pnpm test` passing; typecheck, lint and format:check clean.
- [x] **M0.24a** Sessions and CSRF (§3.4 Auth)
  - Done when: cookie sessions in the `sessions` table (httpOnly, Secure, SameSite=Lax, rotation on sign-in, idle and absolute expiry) and a CSRF check on every state-changing request exist in a shared package used by `web` and `api`; tests: expiry, rotation and CSRF rejection.
  - Verified: `createSessionStore` (`@sp/db`) with tokens, the `__Host-sp_session` cookie and `checkCsrf` (`@sp/domain`), used by the api (`apps/api/src/sessions.ts`: an `onRequest` CSRF hook, `requireSession`, `startSession`, `endSession`; webhooks opt out and cannot read the session) and the web app (`proxy.ts` refuses before any route or Server Action; `lib/session.ts`). Migration `0016_sessions` adds `method`, limits `sp_app` to updating last use, idle limit and revocation, and keeps a revoked session revoked. Tests: `packages/db/src/sessions.test.ts` (8, as `sp_app`: idle expiry and sliding, absolute expiry under constant use, passkey limits, rotation and fixation, sign-out, deleted accounts, grants and trigger, pruning), `packages/domain/src/csrf.test.ts` and `sessions.test.ts` (9), `apps/api/src/sessions.test.ts` (6) and `apps/web/session.test.ts` (5: cross-site, same-site, foreign-origin and header-less requests refused with 403; same-origin and reads pass; cookie attributes; 401 and dead-cookie deletion; passkey-only routes), the worker's `session-prune` job, and `PUBLIC_ORIGIN` rules in `config.test.ts`. The built web app answered a cross-site and a header-less POST with 403 and passed a same-origin one. Full `pnpm test` (356 passing), typecheck, lint, format:check and build clean.
- [x] **M0.24b** Founder passkeys, server side (§3.4 Auth, §3.9)
  - Done when: WebAuthn registration and sign-in endpoints for founders (`@simplewebauthn/server`), `pnpm console:invite <email>` issuing a one-time registration link, and an owners-only, audited endpoint that issues a recovery registration link for another owner (§3.9) all exist; tests: a recorded registration and assertion verify, a used or expired link is refused, and console routes answer 401 without a passkey session.
  - Verified: routes under `/console/api` (`apps/web/lib/console.ts`, docs/db.md "Console passkeys") with migration `0017_console_passkeys` (passkeys, links and challenges all tied to `founders`; counters forward only; used links and challenges stay used). `apps/web/console.test.ts` (8) verifies a registration and sign-ins recorded from Chromium's virtual authenticator (`test-fixtures/passkey.json`): registration through the invite signs in and uses the link up; sign-in moves the counter; replays, a tampered signature, a foreign origin, another user handle, a sign-in without user verification and an unknown passkey are refused; used, expired, unknown and mismatched links get 410; console routes answer 401 with no cookie, a buyer's session or junk; the recovery link is owners-only, for another owner, with a reason, audited, and works once; rate limit and body checks. Mutation checks: removing the user-handle check, the user-verification requirement or the counter rule each fails a test. `packages/db/src/console.test.ts` (6, as `sp_app`) covers the invite (also run as `pnpm console:invite` through tsx), link and challenge single use under races, grants and triggers. A smoke run of the built web app with real Chromium registered through an invite, signed out, signed in, issued a recovery link and was refused cross-site. Full `pnpm test` (377 passing), typecheck, lint, format:check and build clean.
- [x] **M0.25** Audit log and kill switches, server side (§3.8, §14.2)
  - Done when: `withAudit(actor, action, entity, fn)` writes `audit_log` with before and after in the same transaction (a rollback leaves no row); the switches `lead_waves`, `agent_nudges`, `checkout:<game>`, `overlay_alerts`, `payout_drafting` and a status-banner text live in `runtime_switches`, change only through an audited owners-only endpoint that requires a reason, and are read through a cached `isPaused()` that reflects a change within 10 seconds; tests for each.
  - Verified: `withAudit` (`packages/db/src/audit.ts`), the switches (`switches.ts`) and migration `0018_switch_changes` (the status-banner row; a change must be a live founder's, with a new `changed_at` and, by COMMIT, an audit row with a reason). `packages/db/src/switches.test.ts` (9, as `sp_app`): `withAudit` writes before and after with the change, a failed change leaves no row, a refused audit row undoes the change; switches change only by a founder with a reason, audited, and an unaudited, reasonless, non-founder or backdated update is refused; the banner shows and hides, keeping its text, with its link and length checked; `isPaused()` serves the cache for under 5 seconds and the change after, a real-time read sees a change in under 10 seconds, a game with no switch is paused and an unknown name throws. `apps/web/switches.test.ts` (3): the console endpoints answer 401 without a passkey session, need a reason, refuse bad input and unknown switches, audit each change, and a reader sees it; `apps/api` routes read `app.switches`. Full `pnpm test` (390 passing), typecheck, lint, format:check and build clean.
- [x] **M0.26** Email foundation (§3.7, T29)
  - Done when: `@sp/emails` has a base layout with the company postal address from config and a footer unsubscribe link; `@sp/integrations` wraps Resend with two senders (transactional and lead subdomains), an idempotency key per message, `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` on commercial mail, a refusal to send to suppressed addresses, and an in-memory transport for tests; tests cover each rule. (The look comes in M1a.9.)
  - Verified: `BaseLayout` and `renderEmail` (`packages/emails/src`), `createMailer`, `resendTransport`, `memoryTransport` and `emailTransportFor` (`packages/integrations/src/email.ts`), `emailEnvironmentSchema` and `companyIdentity` (`@sp/config`), `suppressionReason` (`@sp/db`); docs/secrets.md "Email settings". `email.test.ts` (10): the rendered layout carries the address and the unsubscribe link in HTML and text; each stream goes from its own sender; one send per idempotency key (a reused key for another message is refused, as Resend does); one-click headers on commercial mail only; commercial mail without its link, an https header URL or the address is refused; malformed messages (header injection in the subject, no text part, bad tags) are refused; bounced, complained and blocked addresses get nothing, unsubscribed ones get receipts but no commercial mail; the Resend request shape and which failures are retryable; the in-memory transport only in development and tests. `suppressions.test.ts` matches normalized addresses as `sp_app`; `config.test.ts` checks the settings (different subdomains enforced). Full `pnpm test`, typecheck, lint, format:check and build clean.
- [x] **M0.27** Resend bounce and complaint webhooks (§3.7)
  - Done when: `POST /webhooks/resend` verifies the Svix signature on the raw body, stores the event once and queues a job that writes `suppressions` at once for bounces and complaints; fixture tests: a valid event suppresses, a bad signature gets 400, a replay changes nothing.
  - Verified: `verifySvix` (`packages/integrations/src/svix.ts`, which reproduces the reference signature from the Svix library's own tests), `resendWebhook` and `startJobQueue` (`apps/api/src`), `resendEventJob` (worker), migration `0019_provider_events`; docs/db.md "Webhook events and suppressions". `apps/api/src/resend-webhook.test.ts` (5, fixtures in `apps/api/test-fixtures/resend`): a signed permanent bounce is stored once with its job queued in the same transaction and the job suppresses the address; a wrong secret, a bad or cut signature, a tampered body and a timestamp over five minutes off each get 400 and store nothing; a replay of the same message ID changes nothing (and a complaint makes an earlier unsubscribe stricter); a transient bounce suppresses nobody and a delivered event is not stored; an unsigned or non-event body gets 400. `apps/worker/src/resend.test.ts`: the queued job, run by pg-boss as `sp_app`, suppresses a complained address within seconds. `provider-events.test.ts` and `svix.test.ts`/`resend-events.test.ts` cover the table rules, the stricter-only suppressions, pruning and parsing. Full `pnpm test`, typecheck, lint, format:check and build clean.
- [x] **M0.28** Founder alerts watchdog (§3.8)
  - Done when: a worker job every minute raises an alert for a failed job, an oldest queued job older than 15 minutes, a Stripe or Twitch event unprocessed for 15 minutes, and database connections above 80% of the limit; alerts go through one `raiseAlert()` notifier (founder email now; phone push through Sentry alert rules in M0.36) and are de-duplicated per incident; tests inject each condition. The other §3.8 alerts call the same notifier in their own tasks: EventSub revocation (M1b.14), WebSub renewal failure (M1b.19), bounce or complaint spike (M1a.19), Stripe disabling the webhook endpoint (M2.6) and nightly ledger invariants (M2.34).
  - Verified: `createAlerter` (`packages/db/src/alerts.ts`, migration `0020_alert_incidents`), `alertEmailNotifier` and `reportAlert` (`@sp/integrations`), and the `watchdog` job (`apps/worker/src/watchdog.ts`), wired in the worker with the mailer; docs/db.md "Founder alerts". `apps/worker/src/watchdog.test.ts` injects a failed job, a job due 20 minutes ago, a Stripe and a Twitch event unprocessed for 20 minutes, and connections over 80% of the limit: each raises its incident and both founders get one email per incident on the transactional sender; a second run sends nothing; each clears when fixed, and a failure after its incident cleared alerts again. `alerts.test.ts`: once per incident, a failed notification retried, a new incident after clearing, incidents append-only for `sp_app`, recipients are the live founders. Full `pnpm test`, typecheck, lint, format:check and build clean.
- [x] **M0.29** Storage client, weekly dump and restore drill (§3.1 buckets, §3.9, M0 exit)
  - Done when: an S3-compatible storage client in `@sp/integrations` (Spaces, presigning, and a local-directory adapter for tests) exists; a weekly worker job runs `pg_dump` to the `backups` target; `pnpm db:restore-drill` restores the latest dump into a scratch database and compares row counts per table; the drill passes locally against the test Postgres (the local half of the M0 exit).
  - Verified: `spacesStorage`, `localDirectoryStorage` and `backupStorage` (`packages/integrations/src/storage.ts`), `dumpDatabase`, `restoreDrill` and the `weekly-dump` job (`apps/worker/src/backup.ts`), `pnpm db:dump` and `pnpm db:restore-drill`; docs/db.md "Backups and the restore drill". `storage.test.ts` (6): key rules; the local adapter puts, streams files both ways, lists, deletes and signs expiring URLs; the Spaces adapter sends signed PUT, GET, paginated LIST and DELETE requests to `<bucket>.<region>.digitaloceanspaces.com` (HTTP layer mocked) and presigns a 15-minute GET with Content-Disposition offline; the backups target by environment. `apps/worker/src/backup.test.ts` (3, real `pg_dump` and `pg_restore` 16): a dump of the test database with its manifest (snapshot-consistent counts over `public` and `pgboss`) restores into a scratch database with every count equal and the scratch database dropped; the latest dump is used, and a manifest that differs fails the drill with the table named; no dump, no drill. Locally, `pnpm db:dump` then `pnpm db:restore-drill` against a throwaway cluster: 70 tables compared, 0 different, "Drill passed". Full `pnpm test`, typecheck, lint, format:check and build clean.
- [x] **M0.30** App Platform spec and connection budget (§3.1, §3.6, §3.8)
  - Done when: `infra/app-spec.staging.yaml` and `infra/app-spec.production.yaml` define `web`, `api` and `worker` with health checks, PostgreSQL 16 pinned, pooled connections for `web` and `api` (`prepare: false`), a direct connection for `worker`, and environment variables only as encrypted secret references; `pnpm infra:check` parses both specs and asserts these rules and that no secret value is inline; `docs/infra.md` shows the connection budget (instances x pool size + pg-boss) against the plan's limit.
  - Verified: `infra/app-spec.staging.yaml` and `infra/app-spec.production.yaml` (web, api, worker, a `PRE_DEPLOY` migrate job, Managed PostgreSQL 16; web and api on the `apps` PgBouncer pool, the worker direct; `/v1` and `/webhooks` routed to api on one origin; every secret a `type: SECRET` without a value), `infra/worker.Dockerfile` (Node 22 and PostgreSQL 16 client tools), `pnpm infra:check` (`tools/infra-check`) and docs/infra.md with the budget (20 of 22). `tools/infra-check/src/check.test.ts` (4): both specs pass; a secret value, a plain DSN, a credential in a plain value, web on a direct connection, the worker on the pool, PostgreSQL 15, a missing health check, migrations after deploy, production deploying on push, a missing required secret and a wrong route are each refused; the budget is computed from the pool sizes in the code and a third worker goes over the limit. Not verified here: the worker image build (Docker Hub rate-limited and the apt repositories unreachable from the build), which the first staging deploy does (M0.33). Full `pnpm test`, typecheck, lint, format:check and build clean.
- [x] **M0.31** Decision records and the DNS plan (§3.4, §3.7, O10)
  - Done when: `docs/adr/0001-stack.md` records P1; `docs/adr/0002-inbound-replies.md` compares Resend receiving with a dedicated mailbox and recommends one (O10 stays open until the owners choose); `docs/email-dns.md` lists every DNS record both sending subdomains need (SPF, DKIM, DMARC `p=none` with reports, MX if receiving), with the domain as a placeholder.
  - Verified: `docs/adr/0001-stack.md` records P1 with the choices made while building M0; `docs/adr/0002-inbound-replies.md` compares Resend receiving with a dedicated mailbox on DNS, code, credentials, latency, failure modes, spam, retention and cost, and recommends Resend receiving on `reply.<domain>` (O10 stays open, listed for M0.37); `docs/email-dns.md` lists, with `example.com` as the placeholder, the SPF (MX and TXT on `send.<subdomain>`) and DKIM records for `mail.` and `news.`, one DMARC record (`p=none`, `sp=none`, reports) and the receiving MX if O10 is Resend. The record kinds and regions were checked against the Resend SDK's own types (v6.42: SPF as MX or TXT, DKIM, a receiving MX, regions including `eu-west-1`); Resend's documentation could not be fetched here, so exact values are to be copied from its dashboard (M0.37). Format check clean.
- [x] **M0.32** Runbook (§3.8)
  - Done when: `docs/runbook.md` fits on one page and covers the kill switches, deploy and release rollback, secret rotation, vendor contacts (placeholders) and the status banner; a test fails when a switch name in code is missing from the runbook.
  - Verified: `docs/runbook.md` (under 700 words) covers the kill switches with what each one stops, the status banner, deploy rollback (one step in App Platform, no schema rollback), game release rollback (a new manifest with a higher sequence), secret rotation (keyrings, provider keys, the webhook secret, database logins, sessions and passkeys), alerts, backups and vendor contacts with the owners' details as placeholders. `packages/db/src/runbook.test.ts`: every switch in `KILL_SWITCHES`, the banner row and every row seeded in `runtime_switches` (so a new game's `checkout:` switch too) must appear in the runbook, the required sections must exist, and it stays under 1,000 words. Full `pnpm test`, typecheck, lint and format:check clean.
- [ ] **M0.33** Provision staging on DigitalOcean (§3.1, §3.6, §3.9, T64) — BLOCKED: a DigitalOcean account with billing, the final domain (O12) and DNS access
  - Done when: the staging app deploys from the main branch using `infra/app-spec.staging.yaml`; Managed PostgreSQL 16 has automated backups, point-in-time restore and `btree_gist`; Spaces buckets `builds` (private), `crash-logs` (private, 90-day lifecycle rule), `assets` (public, CDN) and `backups` (separate credentials) exist; secrets are set; `/healthz` is green on `web` and `api`.
- [ ] **M0.34** Production, manual promote and one-step rollback (§3.8, §15 M0 exit) — BLOCKED: a DigitalOcean account with billing, the final domain (O12) and DNS access
  - Done when: production is promoted by hand from a staging build, and rolling back the last production deploy takes one documented step, rehearsed once.
- [ ] **M0.35** The M0 platform checks of §3.6 (§3.6, §3.9) — BLOCKED: a DigitalOcean account with billing (staging from M0.33)
  - Done when: `docs/infra.md` records the verified usable connections on the chosen plan, whether the pool supports protocol-level prepared statements, the trusted client-IP header, Spaces request-rate limits per bucket and whether Spaces supports object versioning (otherwise a nightly second-region copy of `builds` is scheduled).
- [ ] **M0.36** Monitoring live: Sentry, uptime and logs (§3.8, §15 M0 exit) — BLOCKED: a Sentry account, and staging on DigitalOcean (M0.33)
  - Done when: Sentry DSNs are set for `web`, `api` and `worker`; DigitalOcean Uptime checks watch `web`, `api` and the worker heartbeat; logs are forwarded with at least 30 days' retention; a forced error in staging alerts a founder by email and phone push within 5 minutes.
- [ ] **M0.37** Email domain live (§3.7) — BLOCKED: a Resend account, the final domain (O12) with DNS access, the owners' O10 choice, and the company's legal name and postal address for email footers (`COMPANY_LEGAL_NAME`, `COMPANY_POSTAL_ADDRESS`)
  - Done when: both sending subdomains are verified in Resend; SPF, DKIM and DMARC (`p=none` with reports) pass on a test send; the inbound path chosen under O10 is configured; Resend webhooks point at staging.
- [ ] **M0.38** Restore drill on DigitalOcean (§3.9, §15 M0 exit) — BLOCKED: a DigitalOcean account with billing (staging from M0.33)
  - Done when: a managed backup (or a point-in-time restore) and the weekly dump are each restored into a scratch database, and the drill is logged in `docs/runbook.md`.
- [ ] **M0.39** Branch protection (§15 M0 exit 1) — BLOCKED: a repository admin turns on branch protection for `main` that requires the CI check
  - Done when: a pull request with a failing test cannot be merged.
- [ ] **M0.40** Account security (§3.9) — BLOCKED: each founder turns on two-factor authentication at DigitalOcean, Stripe, GitHub, Resend, Google Cloud, the Twitch developer console, the Anthropic console, Sentry and the domain registrar, and registers two console passkeys once the console runs on staging (M1a.10a, M0.33)
  - Done when: the owners confirm each item on this line.

Exit criteria (§15 M0): CI on every push, M0.2; merging blocked on failure, M0.39; staging, manual promote and one-step rollback, M0.33 and M0.34; AT-01 to AT-03, M0.7; ledger UPDATE and DELETE fail and the second nudge is rejected, M0.11 and M0.15; backup restored, M0.29 (local) and M0.38; forced error alerts within 5 minutes, M0.36; 429 over the limit, M0.22.

---

## M1a First contact (§15 M1a)

`docs/design.md` is the authority on look, voice and motion; its token file (design Appendix A) wins over its prose. The design-system foundation (M1a.1 to M1a.9) comes first: no product page is built before M1a.8 is done.

- [ ] **M1a.1** Token pipeline and CI guardrails (design 2, 5, 12.1, 12.7, Appendix A)
  - Done when: `packages/ui/tokens.ts` holds every token in design Appendix A, and `scripts/build-tokens.ts` generates `tokens.css`, `tokens.email.ts` and `tokens.engine.json`, with a test that fails when the generated files are stale; the contrast test asserts every pair in design 2.4 and 3.5 (4.5:1 for text, 3:1 for boundaries), the chip fills and game washes, plus the overlay and badge worst cases, compositing as design 2.4 says (it reproduces the published ratios to two decimals); stylelint enforces the three lint rules in design 12.7; the copy test implements design 12.7 (the banned phrases, and every sentence with a percentage and "sale" or "sales" must contain "after sales tax and card fees"), with fixtures that prove it catches "30% of the price" and "Your 5% of their sales" and passes every pitch line in design 9.4; CI runs all of them.
- [ ] **M1a.2** Themes, game accents and the component gallery (design 3, 12.3, 12.7)
  - Done when: `<html data-theme>` defaults to dark; the Dark, Light and System setting is read from a cookie on the server so the first render never flashes the wrong theme, and System renders through the generated `prefers-color-scheme` block (design 12.3) with no script (Playwright checks with `colorScheme` set to light and dark); `data-game="<slug>"` maps to `--sp-game` per theme; the hidden `/dev/design` route (absent from production builds, proven by a production-build test) shows every token in both themes.
- [ ] **M1a.3** Typography and formatting (design 4, 12.2)
  - Done when: Familjen Grotesk and JetBrains Mono load through `next/font` (`next/font/google`, or `next/font/local` with the `@fontsource` files if the build cannot reach Google Fonts, design 12.2) with the `latin` and `latin-ext` subsets and `display: swap`, served from our own domain (a Playwright check finds no request to a third-party font host); the type classes in `packages/ui/typography.css` match design 4.2; TTF copies for OG images sit in `packages/ui/fonts`; `format.ts` formats money from integer cents (true minus sign, `+` deltas) and dates in the request's locale and `tz` cookie per design 4.3, with unit tests for negative amounts, deltas, the en-US and en-GB date forms and a date that differs between UTC and the viewer's zone; `/dev/design` shows the scale.
- [ ] **M1a.4** Motion (design 6, 12.4)
  - Done when: the design 6.1 tokens and the 6.2 catalogue exist as CSS transitions and keyframes, Web Animations API helpers for the sequenced moments and a `useCountUp` hook, moving only through `transform` and `opacity` and only through the `--sp-move-*` and `*-scale` tokens; reduced motion is one switch (those tokens go to their rest values under `prefers-reduced-motion` or `data-motion="reduce"`, set from a System, Reduce or Full cookie) and every JS animation calls the `reducedMotion()` helper of design 6.4; the console's `animated` context turns off dialog, menu, tooltip and tab motion (design 6.3); count-ups pause in background tabs, only count up, and expose only the final value to assistive tech; Playwright with `reducedMotion: 'reduce'` and again with `data-motion="reduce"` finds no travel or scale on `/dev/design`.
- [ ] **M1a.5a** Foundation components: buttons (design 7.1, 7.2 Foundations, 12.5)
  - Done when: Button (primary, secondary, ghost, danger; three heights; loading keeps the width and shows the three-pixel loader), Icon button, the `<Icon>` wrapper over lucide-react (sizes and strokes of design 5.5) and the platform sign-in buttons (Twitch, and Google per its branding rules) exist in `@sp/ui` with every design 7.1 state and are shown on `/dev/design` in every state, theme and motion mode; Testing Library tests cover keyboard use, loading and disabled-with-a-reason; UI checks pass on `/dev/design`.
- [ ] **M1a.5b** Foundation components: form controls (design 7.1, 7.2 Foundations, 12.5)
  - Done when: text input, email, select and textarea, the single-field 6-digit code input (paste, auto-submit at 6 digits, the wrong-code shake), checkbox, radio and switch, and tabs and segmented control exist in `@sp/ui` with every design 7.1 state, on Radix where design 12.5 says so, and are shown on `/dev/design` in every state, theme and motion mode; Testing Library tests cover keyboard use (arrow keys in tabs), disabled-with-a-reason and error linking through `aria-describedby`; UI checks pass on `/dev/design`.
- [ ] **M1a.6a** Foundation components: layers (design 7.2 Foundations, 12.5)
  - Done when: Tooltip, Dialog and sheet (default, confirm, and destructive confirm that restates the action and starts focus on Cancel; bottom sheet on mobile) and Toast (at most 3, errors stay, hover or focus pauses the timer, `role="status"` or `role="alert"`) exist on Radix with the same kind of tests as M1a.5a, and honour the console's `animated` context; UI checks pass on `/dev/design`.
- [ ] **M1a.6b** Foundation components: status and display (design 7.2 Foundations)
  - Done when: Banner, Skeleton (shown after 300 ms), Empty state, Keycap, Avatar (with the letter fallback) and the LIVE indicator exist with the same kind of tests as M1a.5a; UI checks pass on `/dev/design`.
- [ ] **M1a.7** Shared product components (design 7.2, 8.1, 12.5)
  - Done when: the Code chip (one button, copy confirm), the Copy field (middle truncation, masked variant with Reveal), the Money figure through one `<Money>` component that can mask before render, the Money state chip and the console Data table exist with tests, including that a masked `<Money>` never puts the real value in the DOM; UI checks pass on `/dev/design`.
- [ ] **M1a.8** Layouts and system pages (design 7.3, §3.8 status banner)
  - Done when: the public layout (the header and footer of design 7.3, including the visitors' theme select), the dashboard layout (Home, Money, Content, Tools, Invite, Settings), the console layout (the §14.2 sidebar, a top bar, the STAGING strip outside production), the skip link, focus styles, the status banner driven by the M0.25 switch, and the 404 and 500 pages with their design 7.3 copy exist; e2e: keyboard-only navigation through each layout, and switching the banner on shows it in every layout; UI checks pass.
- [ ] **M1a.9** Email templates: base, Note, Code and Confirm (design 10, §3.7)
  - Done when: the M0.26 base layout follows design 10.1 (600 px table layout, light by default with the dark-mode block, `tokens.email.ts` colours, the bulletproof button, a preheader, a plain-text part), and the Note, Code and Confirm templates of design 10.2 exist; snapshot tests of HTML and text; a test proves no image is needed to understand the email and no tracking pixel is included; UI checks 1, 3 and 6 pass on rendered previews. (Receipt, Numbers and Launch are built in M2.7, M2.23 and M3a.25.)
- [ ] **M1a.10a** Console sign-in and shell (§14.2, §3.9, design 7.2 Ops console, 7.3)
  - Done when: console sign-in and passkey registration (prompting for a second passkey), the owner-recovery link from M0.24b in the UI, and the shell with every §14.2 section in the sidebar (sections not built yet say which milestone brings them), the top bar with the signed-in founder (the palette trigger is added in M1b.40) and the STAGING strip exist; e2e with a Chrome virtual WebAuthn authenticator registers, signs in and signs out; UI checks pass.
- [ ] **M1a.10b** Console kill switches, settings and audit log (§3.8, §14.2, design 7.2 Ops console)
  - Done when: the kill-switch page (rows with state chips; a change needs a reason in a confirm dialog), a read-only Settings table of every §2 value with its config key, and an audit-log viewer with the audit diff exist; e2e signs in, pauses a switch with a reason and sees its audit row; UI checks pass.
- [ ] **M1a.11** Lead CSV import script (§11.1, T28)
  - Done when: `pnpm leads:import <file> --dry-run` maps columns (email required; name, form date, channel URL, notes), checks syntax, checks MX per domain with a cache and timeout (resolver mocked in tests), normalizes, drops duplicates within the file and against leads, creators and suppressions, and prints counts per outcome with a reason for every rejected row; `--commit` writes `leads` and one `lead.imported` funnel event per row; running it again changes nothing; a fixture CSV covers every rejection reason.
- [ ] **M1a.12** Unsubscribe and suppressions (§3.7, §11.2, AT-42)
  - Done when: signed unsubscribe tokens, the one-click POST (RFC 8058), and the confirmation and preference pages of design 7.3 (lead and launch mail, nudges, recaps; a GET never unsubscribes) exist; a send-policy function lets only receipts and payout notices through after an unsubscribe; AT-42 passes, with the one-minute limit measured in the test; UI checks pass.
- [ ] **M1a.13** Message send pipeline (§4.1 messages, §3.7)
  - Done when: `queueMessage()` writes a `messages` row with kind, step, template, variant and idempotency key; a worker job renders and sends it through the right sender for its kind, stores `provider_id`, retries transient failures and never sends one key twice; tests use the in-memory transport.
- [ ] **M1a.14** Ledger slots and the draft validator (§11.5, T20, T32, AT-48)
  - Done when: templates use slots such as `{{per_sale.horror}}` and `{{pending_total}}`; a filler computes per-sale examples from `allocate()` and the fee estimate in config (horror gives "about $7.62 a copy"); a validator rejects any digit, currency sign or percent sign outside a slot and any link not on our domains; AT-48 passes.
- [ ] **M1a.15** E1 and E2 drafts (§11.2, P21, P25, design 10.2 Note)
  - Done when: E1 (quotes the form's promise and the lead's form date, the horror per-sale slot in T20 wording, free to join, exactly one "Sign in with Twitch or YouTube" button) and E2 (build your launch list now, credited to you) exist as Note templates and as `message_variants` rows in status `draft`, in the design 9 voice; both pass the M1a.14 validator; rendered previews are committed for the founders; UI checks pass.
- [ ] **M1a.16** Variant approval in the console (§11.6, §14.2 Messages)
  - Done when: the design 7.2 Variant review page lists variants per step with rendered previews (600 px and 375 px, light and dark) and the validator result, and a founder approves or retires one (audited); the database caps approved variants at 3 per step and the page disables Approve with the reason; e2e; UI checks pass.
- [ ] **M1a.17** Approve E1 and E2 (P25) — BLOCKED: a founder approves or rewrites the E1 and E2 variants in the console (needs the console running on staging, M0.33)
  - Done when: each step has one approved variant.
- [ ] **M1a.18** Pre-engagement sequence (§11.2, T31, AT-47)
  - Done when: a lead gets E1 on day 0 and E2 on day 4 of its wave, and E3 is never scheduled by date; the sequence stops at engagement, sign-up, unsubscribe, bounce, complaint or "not a streamer"; AT-47 passes; a test proves a lead who signs up or unsubscribes gets no further sequence email, checked within 1 minute (M1a exit).
- [ ] **M1a.19** Waves and automatic pause (§11.2, §3.8, P21)
  - Done when: a founder schedules weekly waves of 100 to 300 leads from the console; sends go from the lead subdomain; the `lead_waves` switch stops sending; a wave pauses itself and raises a founder alert (M0.28) when bounces exceed 3% or complaints exceed 0.1% (tests with injected Resend events); UI checks pass.
- [ ] **M1a.20** Console lead import (§11.1, §14.2 Leads, design 7.2 CSV import)
  - Done when: upload, column mapping, outcome tiles with reasons, an audited commit ("Import 212 leads") and a lead list with status work in the console; e2e with the fixture CSV; UI checks pass.
- [ ] **M1a.21** Storefront home (design 7.3)
  - Done when: `/` shows one display line, a sub-line, the three game cards (Coming soon and Notify me before launch) and the "For streamers" band with the money pitch (design 9.4) and one "Sign in with Twitch or YouTube" button linking to `/join`, with no carousel and no pop-up; UI checks pass.
- [ ] **M1a.22** `/join` page (§11.2, T31, T49, design 7.3)
  - Done when: `/join?t=<signed lead token>` and plain `/join` show the pitch in three short lines and the two sign-in buttons; engagement is recorded only when a button is clicked, and a GET from a link scanner records nothing (test); a `ref` parameter is kept for M1b.12; UI checks pass.
- [ ] **M1a.23** Code issuance (§9.1 P13, T8)
  - Done when: the code is the channel name in capitals with letters, digits and underscore, 3 to 20 characters; a platform letter or digit is added when another platform's channel holds the name; profanity and reserved-name lists apply; one primary code per creator; unit tests per rule; a property test proves every issued code passes the database CHECK.
- [ ] **M1a.24** Twitch sign-in (§9.1, T35, §10.6)
  - Done when: an Arctic Twitch client asks only for `user:read:email` with a signed state; the callback creates the user, `oauth_identity`, creator, channel (verified via OAuth) and code, and discards the token; e2e against a local mock OAuth server ends signed in; a test proves no token is stored.
- [ ] **M1a.25** Google sign-in (§9.1)
  - Done when: an Arctic Google client asks only for `openid email profile`; the same e2e and no-token tests as M1a.24 pass.
- [ ] **M1a.26** YouTube description-code verification (§9.1, T35, §3.10, design 7.3 YouTube channel check)
  - Done when: the streamer pastes a channel URL (handle, `/channel/` or custom URL); `channels.list` resolves it (YouTube Data API, fixtures); a code such as `SP-7K2Q` is shown on screen (never emailed); a rate-limited check finds it in the channel description and marks the channel verified via `description_code`; every state of the design 7.3 blueprint exists; fixture tests; UI checks pass.
- [ ] **M1a.27** Terms screen with the code reveal (§9.1 step 2, T20, T52, design 6.2 code reveal, 9.4)
  - Done when: one screen reveals the code, shows the five-line terms summary of design 9.4 (config slots filled, marked draft until M1a.44), and "I agree"; the accepted version is stored; bumping the creator-terms version asks again at the next sign-in (e2e); a Twitch sign-up and a YouTube description-code sign-up against the mock servers each end on the dashboard with a working code and links in one session (M1a exit, mocked half); UI checks pass.
- [ ] **M1a.28** Legal and company pages, draft text (§15 M1a scope, §17.2)
  - Done when: `/terms/creator`, `/privacy`, `/about` (company identity) and `/contact` render versioned text from `content/legal/` marked DRAFT; company name, postal address and contact email come from config, and production start-up fails while they are placeholders; a `signups_open` setting, off in production by default, hides the sign-in buttons; UI checks pass.
- [ ] **M1a.29a** Game pages with permanent slugs (§9.1 P13, T10, design 3, 7.2 Commerce, 7.3)
  - Done when: `/games/horror`, `/games/cozy` and `/games/szr` follow the design 7.3 game-page blueprint (hero with the wash, legibility fade and game accent; the price block without a code; the horror content notice; a click-to-play trailer; system requirements; the refund rule from config; the mobile bottom bar; an OG image per game), rendered from `games` with placeholders until M1a.40; changing a display name keeps every old link working (test, M1a exit); UI checks pass.
- [ ] **M1a.29b** Codes in links on game pages (§6.1 step 1, §6.2, T9, T11)
  - Done when: `?code=` stores the code in the session and the price block shows "Code MAYA · 10% off" (percentage from `code_discount_bps`) with the struck list price and "Remove code", and no free-text code field while a link-applied code is locked; "Have a creator code?" opens the field only when no code is locked; an unknown code says so; game cards show the code price; tests; UI checks pass.
- [ ] **M1a.30** Visit logging and tagged links (§9.3, §10.6, T10)
  - Done when: visits are logged per code, `&s=` tag, game and minute, with `ip_hmac` and key version, a first-party device ID and the browser family; logging is rate-limited; a test proves tags never affect attribution; game links and `/c/<handle>` share one logger.
- [ ] **M1a.31** Notify-me lists (§9.5, T36, T57, AT-39, design 7.2 notify-me form)
  - Done when: each game page has the notify-me form with invisible Turnstile and rate limits, and every form state from design 7.2; a double opt-in email (the Confirm template) confirms it; the credit goes to the session's code, and the first confirmed sign-up per normalized email and game keeps it; disposable domains (blocklist) and duplicates are not counted; tests prove the M1a exit (the right streamer is credited; duplicates and disposable emails are not counted); AT-39 passes; UI checks pass.
- [ ] **M1a.32** `/c/<handle>` page v0 (§9.9, T41, design 7.3)
  - Done when: the page shows the avatar, display name, channel link, a "Code MAYA applied" banner, the three game cards with the code applied (notify-me before launch) and the commission disclosure line, rendered on the server with an OG image; UI checks pass.
- [ ] **M1a.33** Dashboard Home v0: code, links, tagged-link maker (§9.4, §9.3, design 7.2, 7.3)
  - Done when: Home shows the code chip, the three game link rows, the `/c` link and the tagged-link maker; dashboard visits record device and IP-hash sightings in `account_sightings`; UI checks pass.
- [ ] **M1a.34** Dashboard: notify-me counters and text kit (§9.4, §9.9)
  - Done when: confirmed, unique notify-me counts per game and the text kit per game (title template, YouTube description block with the tagged link and the disclosure line, pinned-comment text) show with copy fields; UI checks pass.
- [ ] **M1a.35** Streamer-safe mode (design 8.1)
  - Done when: the top-bar toggle and the `s` key turn it on at once; it masks every money amount, payout details, the account email and the overlay URL before render (`$ ••••`, announced as "hidden"); codes, links, counts, states and dates stay; the 2px accent line shows while it is on; turning it off while live needs a 1-second hold (live status arrives in M1b.22); tests prove masked values never reach the DOM; UI checks pass.
- [ ] **M1a.36** Dashboard keyboard shortcuts (design 8.2, WCAG 2.1.4)
  - Done when: `?`, `c`, `1` to `3`, `t`, `s`, the `g` sequences and `Esc` work as design 8.2 lists, never fire while typing, show as keycaps on large screens and in a `?` sheet, and can be switched off; no money action has a shortcut; tests; UI checks pass.
- [ ] **M1a.37** Dashboard settings, pause and the locked invite card (§9.4, T32, T49, design 7.3)
  - Done when: Settings holds theme, motion, keyboard shortcuts, streamer-safe auto mode, email preferences, a one-click pause that sets `paused_until`, terms, and the danger zone placeholder for M1b.44; Home shows the locked invite card that says how it unlocks; e2e: pausing stores the date and the dashboard shows it; UI checks pass.
- [ ] **M1a.38** Performance and accessibility budget (design 12.7, 11)
  - Done when: Lighthouse CI with `/usr/bin/google-chrome` on a production build scores at least 90 for performance and 95 for accessibility (mobile) on `/`, `/games/horror`, `/c/<seeded handle>` and `/join`, with Largest Contentful Paint under 2.5 s on the simulated mid-range phone over 4G and at most four font files per page; CI runs the check.
- [ ] **M1a.39** Design consistency pass, creator side (design 11)
  - Done when: every M1a page is reviewed against the design 11 checklist and the relevant design 7.3 blueprint, with the result per page in `docs/screenshots/m1a/README.md`; deviations are fixed; screenshots of each page at both widths and in both themes are committed under `docs/screenshots/m1a/`; the full Playwright suite passes against the updated baselines.
- [ ] **M1a.40** Real game names, art and store text (§17.2, O1, design 3.6) — BLOCKED: working names, key art at the design 3.6 sizes, trailers and store text for the three games (final names are O1)
  - Done when: the assets are in the `assets` bucket and the `games` rows, and the game pages, cards and kit show them.
- [ ] **M1a.41** Real company identity (§3.7, §15 M1a scope) — BLOCKED: the company's legal name, postal address and contact email for the email footer and contact page, and a founder's booking-page link for the optional call (§9.1)
  - Done when: the values are set as production config and the start-up check from M1a.28 passes.
- [ ] **M1a.42** Import the real lead CSV (§11.1, M1a exit) — BLOCKED: the lead CSV exported from the form
  - Done when: the dry-run report gives a reason for every rejected row, a founder reviews it, and the import is committed.
- [ ] **M1a.43** Live Twitch and Google sign-in (§9.1, M1a exit) — BLOCKED: a Twitch developer application (client ID and secret), and a Google Cloud OAuth app with brand verification, published rather than in Testing, with redirect URIs on the final domain (O12)
  - Done when: a real Twitch sign-up and a real YouTube description-code sign-up on staging each end with a working code and links in one session.
- [ ] **M1a.44** Open sign-ups in production (§15 M1a, §17.2) — BLOCKED: the lawyer's creator terms with the referral program (T52), the privacy policy naming the processors (Stripe, Resend, Anthropic), and the cookie and device-ID decision; also production (M0.34) and M1a.43
  - Done when: the lawyer's texts replace the DRAFT files and `signups_open` is on in production.
- [ ] **M1a.45** First real wave (§11.2, M1a exit) — BLOCKED: the founders' go-ahead after M1a.17 and M1a.42, the email domain (M0.37), production (M0.34) and sign-ups open (M1a.44), because E1's button leads to sign-in
  - Done when: at least 100 leads were sent with bounces under 3% and complaints under 0.1%, and SPF, DKIM and DMARC pass on seed inboxes at Gmail and Outlook.

Exit criteria (§15 M1a): real CSV report, M1a.42 (M1a.11 is the tool); at most 3 emails and no email after sign-up or unsubscribe within 1 minute, M1a.18; Twitch and YouTube sign-ups in one session, M1a.27 (mocked) and M1a.43 (live); notify-me credit, M1a.31; renamed game keeps old links, M1a.29a; first wave with clean bounces, complaints and authentication, M1a.45.

---

## M1b Creator loop (§15 M1b)

- [ ] **M1b.1a** Founder queue service and digest (§14.2, P36 part 3)
  - Done when: a `founder_queue_items` service takes fraud flags, review refunds, replies, unmatched reconciliation items, partial refunds and support exceptions, each with its kind, evidence, rule-based default and deadline; a decision is recorded through `withAudit`; a weekly digest email goes to the founders, and legal and press replies send an immediate notification; tests with a fake clock.
- [ ] **M1b.1b** Founder queue in the console (§14.2, design 7.2 queue split view)
  - Done when: the console queue shows the split view (list beside the detail, collapsible evidence, each item's default and deadline, decide actions in the fixed footer through confirm dialogs), works by keyboard alone (the `j` and `k` shortcuts come in M1b.40), and the empty state reads "Queue's clear."; e2e decides a seeded item and sees its audit row; UI checks pass.
- [ ] **M1b.2** Inbound reply intake (§11.3 step 1, §4.1 `inbound_replies`, O10)
  - Done when: an `InboundSource` interface with a fixture adapter feeds a pipeline that matches the sender to a lead or creator, strips quoted history, stores the body encrypted (M0.18) and queues a classify job; fixture tests cover plain, HTML, Gmail-quoted and Outlook-quoted replies.
- [ ] **M1b.3** Inbound adapter for the O10 choice (§3.7, O10) — BLOCKED: the owners choose Resend receiving or a dedicated mailbox (O10), and the email domain is live (M0.37)
  - Done when: the chosen adapter feeds M1b.2 on staging, and a real reply lands as an `inbound_replies` row.
- [ ] **M1b.4** Keyword pre-filter (§11.3 step 2, AT-43)
  - Done when: unsubscribe, stop and remove-me phrases (a fixture set of variants plus false-positive guards) suppress the sender before and independent of any model call; AT-43 passes with the Claude client forced to fail; with the model switched off, 100% of the unsubscribe fixture set is suppressed (the second half of the M1b exit).
- [ ] **M1b.5** Claude API client (§11.3, T30, P23)
  - Done when: `@sp/integrations` calls `@anthropic-ai/sdk` `messages.parse()` with Zod schemas and the `ai_model` model, sets effort per call type, checks `stop_reason` for `refusal` and `max_tokens` before parsing, caches the fixed prompt prefix and logs `cache_read_input_tokens`, supports the server-side fallback beta, and sends refusals, schema failures, `needs_human` and low confidence to the founder queue; unit tests run on recorded responses with no key. Check the current API details with the claude-api skill before writing.
- [ ] **M1b.6** Reply classifier job (§11.3 steps 3-5, P22)
  - Done when: the model gets only the stripped reply, the lead's stage and the subject line; the output schema has category, channel URLs, question topics, needs_human, confidence and summary; code applies the §11.3 action table; any human reply records `lead.engaged`; a founder can correct the category from the queue item, stored in `inbound_replies.human_label` (§11.3); tests with mocked model outputs cover every category.
- [ ] **M1b.7** Answer bank and question drafts (§11.3, P22)
  - Done when: the console holds a founder-approved answer bank; for `question` replies the model drafts from the bank into the founder queue, and the founder edits and sends; a test proves nothing is sent automatically; UI checks pass.
- [ ] **M1b.8** Reply-classification eval harness (§15 M1b exit)
  - Done when: `pnpm eval:replies` scores the model against a labelled JSONL set and prints agreement per category and overall; the set has at least 50 synthetic replies covering every category; `--from-db` adds every reply that carries a founder `human_label`; `--mock` mode runs in CI.
- [ ] **M1b.9** Live reply-classification eval (§15 M1b exit) — BLOCKED: a Claude API key, and a founder's labels on the set of at least 50 replies (real replies to the automatic reply where they exist, plus the synthetic ones)
  - Done when: category agreement is at least 90% on the founder-labelled set.
- [ ] **M1b.10** Auto-reply import tool (§11.1 step 4)
  - Done when: `pnpm leads:import-replies <mbox or csv>` and a console upload match replies to leads, pull channel URLs out by pattern first and the model second (mocked), and fill `channel_url_hint`; fixture tests.
- [ ] **M1b.11** Import the real auto-reply export (§11.1 step 4) — BLOCKED: an export of the replies to the form's automatic reply, if any exist
  - Done when: the replies are imported and their channel URLs fill the matching leads.
- [ ] **M1b.12** Referral capture and lock (§12.1, P26, T17, T48, design 7.3)
  - Done when: `/join?ref=CODE` carries the code through the signed OAuth state with no cookie; the recruit sees "Referred by {channel}. Their share is paid by StreamerPay and doesn't reduce your earnings." and confirms; the `referrals` row is written when the account is created; existing creators cannot be referred and leads can; e2e via the mock OAuth server; UI checks pass.
- [ ] **M1b.13** Twitch Helix client (§10.1, T43)
  - Done when: the app access token is cached and refreshed; Get Users, Get Streams (by user and by game IDs) and EventSub create, list and delete work; rate-limit headers are respected; tests run on recorded fixtures.
- [ ] **M1b.14** EventSub webhook receiver (§10.1, §3.3)
  - Done when: the HMAC-SHA256 signature over message ID, timestamp and raw body is verified; replays are rejected (a seen message ID, or a timestamp over 10 minutes old); `webhook_callback_verification` is answered with the raw challenge as plain text; `revocation` messages alert and recreate where allowed; events are stored once and queued; fixture tests cover each case.
- [ ] **M1b.15** EventSub subscription lifecycle (§10.1)
  - Done when: sign-up creates `stream.online`, `stream.offline` and `channel.update` subscriptions; one `user.authorization.revoke` subscription for our client ID deletes a leaving user's subscriptions and monitoring data; a daily reconcile job recreates anything missing; fixture tests.
- [ ] **M1b.16** Twitch stream detection (§10.1, §10.6, T43, AT-38)
  - Done when: `stream.online` sets `live_status`, calls Get Streams (retrying after 30-60 seconds while empty) and opens a `streams` row only if the category is one of ours or the title has the code or a game name; `channel.update` catches category switches; `stream.offline` closes the row and schedules the activation check and the recap; replayed EventSub fixtures are detected correctly (M1b exit); AT-38 passes.
- [ ] **M1b.17** Category poll and IGDB mapping (§10.1)
  - Done when: every 10 minutes Get Streams by our category IDs catches missed webhooks for our streamers, while other channels are only counted, never stored; the console games page holds `igdb_id` and `twitch_category_id` with an IGDB lookup helper (fixtures); detection falls back to title and code when a game has no category; tests.
- [ ] **M1b.18** IGDB entries and category IDs (§10.1, §17.1) — BLOCKED: final game names (O1), the owners' IGDB submissions, and the Twitch developer application for IGDB lookups
  - Done when: each game's `igdb_id` and `twitch_category_id` are stored.
- [ ] **M1b.19** YouTube WebSub subscriptions (§10.2)
  - Done when: each verified channel's upload feed is subscribed with a secret; `X-Hub-Signature` (HMAC-SHA1) is verified on the raw body; the hub challenge is echoed; a job renews each lease at half its life, and a failed renewal alerts (§3.8); fixture tests.
- [ ] **M1b.20** YouTube video handling (§10.2, T43)
  - Done when: a notification triggers one `videos.list` call (snippet, content details, live-streaming details; never `search.list`); a video is ours when its title, description or tags name a game or the streamer registered it (session overlap comes in M4.11); our videos are stored in `videos` and others discarded; replayed WebSub fixtures are detected correctly (M1b exit).
- [ ] **M1b.21** YouTube live detection and daily poll (§10.2)
  - Done when: a started but unfinished, live or upcoming video sets `live_status` and is re-checked every 5 minutes until it ends; any notification makes the streamer "maybe live" for 3 hours; a daily `playlistItems.list` call per channel catches missed uploads; quota units per call are logged; tests.
- [ ] **M1b.22** Streamer-safe mode follows live status (design 8.1)
  - Done when: with auto mode on (the default), streamer-safe mode turns on when `live_status` says live or maybe live and stays on until the streamer turns it off, which needs the 1-second hold while live; the dashboard shows the LIVE indicator; tests; UI checks pass.
- [ ] **M1b.23** Stored-data refresh and retention (§10.2, §10.6, P20)
  - Done when: a job refreshes or deletes `videos` and `channels` rows past the refresh period (30 days default) using `refreshed_at`, and deletes raw `visits` rows older than 90 days while keeping aggregates; tests with a fake clock.
- [ ] **M1b.24** Safe link checker (§10.2, AT-41)
  - Done when: only http and https are fetched; DNS is resolved and private, loopback, link-local and cloud-metadata addresses are blocked at every hop; at most 5 redirects, 5 seconds and 64 KB; it stops at the first URL on our domain and reports the code found; AT-41 passes, including DNS-rebinding and redirect-to-metadata fixtures.
- [ ] **M1b.25** Description link check and Shorts (§10.2, §10.5, P19, T44)
  - Done when: our videos' description links are checked with M1b.24 for our domain and the streamer's code; a Short (3 minutes or less, and `/shorts/<id>` opens without a redirect) gets a code-text check instead and never produces missing-link messages; tests.
- [ ] **M1b.26** Chat endpoints (§9.8, T40, design 8.5)
  - Done when: `GET /chat/<code>/game`, `/code` and `/earn` return the design 8.5 replies as one line of ASCII text under 200 characters, answer first and disclosure last ("<streamer> earns a commission"; for the unlocked `!earn`, "earns a referral share, paid by us"; the locked `!earn` has none, design Appendix B 5), with the discount from `code_discount_bps`; `!game` follows the live Twitch category, else the latest detected content's game, else the `/c` page; `!earn` gives the invite link once unlocked, else the plain sign-up page; replies are cached for 30 seconds; tests at the longest display name (25), code (20), game name (30) and the configured domain prove the limit, using the design 8.5 fallbacks (the `!game` discount clause dropped first, the short `!earn` form) and never dropping the disclosure or "after sales tax and card fees".
- [ ] **M1b.27** Verified chat hits (§9.8, AT-40)
  - Done when: hits are counted per code, command and minute in `command_hits`, and a hit is verified only when the `Nightbot-Channel` header matches the streamer's channel; the Tools page shows the chat-bot lines card (Nightbot and StreamElements tabs); AT-40 passes; UI checks pass.
- [ ] **M1b.28** Tier assignment (§9.2, P14)
  - Done when: at sign-up a channel at least 30 days old with a stream or video in the last 60 days is `full`, and anything else, or any fraud signal, is `limited` (Twitch account age and videos, YouTube `publishedAt` and uploads, from fixtures); tests. The move to full after a cleared sale is wired in M2.19.
- [ ] **M1b.29** Activation detector (§10.3, T37, P18)
  - Done when: Twitch activation needs our game being played (category, or the code in the title) plus link evidence (a visit with the code from a device not seen on the streamer's account during the stream or up to 2 hours after, or a verified `!game` or `!code` hit during the stream); YouTube activation needs our video plus a description link that resolves with the code; the first activation records `creator.activated`, and for a referred creator `referral.first_recruit_activated`; tests on replayed fixtures.
- [ ] **M1b.30** Invite unlock (§12.2, P27, T49, §12.7, design 7.2 invite card)
  - Done when: the check runs on events and stores only `invite_unlocked_at`: a visit through the streamer's link from a non-creator device, or a verified chat hit, while live; for YouTube creators also the first non-creator visit or first confirmed notify-me sign-up; the unlocked invite card shows the link, "Copy a ready-to-send DM" and the terms in one line ("You get 5% of their sales after sales tax and card fees, paid by us. They keep their full 30%."), and `/c` shows the referral footer; tests; UI checks pass.
- [ ] **M1b.31** Milestone cards and the Unlocks list (design 6.2, 7.2, §11.7)
  - Done when: the code reveal, link live and invite unlocked appear in the Unlocks list with dates, and link live and invite unlocked show a milestone card (at most one per page view; several merge into one card with a count; masked in streamer-safe mode); later milestones plug in through the same funnel events (first sale in M2.10, first sale cleared in M2.23, first payout in M2b.8, proven seller in M4.14); tests; UI checks pass.
- [ ] **M1b.32** Message gate (§11.4, T32, T33, AT-44, AT-45, AT-46)
  - Done when: `canSendNudge()` in `@sp/domain` checks every row of the §11.4 table; service messages are classified apart from nudges; any streamer action cancels queued nudges; the `agent_nudges` switch blocks all nudges; AT-44, AT-45 and AT-46 pass, which covers "a streamer marked live or maybe live gets no agent message" (M1b exit).
- [ ] **M1b.33** Missing-link card (§10.4 steps 1, 2 and 6, design 7.2 fix-link card)
  - Done when: gameplay evidence without link evidence (a Twitch stream that ended without it, or our YouTube video without a working link) puts the fix-link card at the top of Home within one hour, with the exact text to paste (tagged link, code, disclosure line) and Copy; ambiguous matches create nothing; a fixture test with a fake clock shows the card within one hour (M1b exit); UI checks pass.
- [ ] **M1b.34** Missing-link email, re-check and cancel (§10.4 steps 3-5)
  - Done when: if the gate allows, an email with the same text goes out and counts as the nudge; if not, the text waits for the next recap; a YouTube edit notification or the daily poll re-checks the video, and a fixed link marks the card fixed and cancels queued nudges; tests.
- [ ] **M1b.35** Funnel events and metrics 1 and 5 (§11.7, §11.8, P32)
  - Done when: each §11.7 event that exists by M1b is recorded by its source (`lead.imported`, `lead.engaged`, `creator.code_issued`, `creator.link_live`, `creator.activated`, `referral.first_recruit_activated`); the console metrics page (design 7.2 Metrics: tiles over cohort tables, no charts) shows metric 1 (engagement within 14 days of E1 by weekly cohort, with the 72-hour rate) and metric 5 (posting streamers per month, with credited sales per posting streamer once sales exist); tests on seeded events; UI checks pass.
- [ ] **M1b.36** Variant fast signals and harm monitor (§11.6, P25, T34)
  - Done when: fast signals (a human reply or sign-in within 72 hours) are recorded per variant from the first send; approved variants rotate equally; a variant whose unsubscribe-plus-complaint rate or pause rate exceeds twice the step's average after at least 30 sends goes to the founder queue for retirement; tests.
- [ ] **M1b.37** Console: leads (§14.2)
  - Done when: the lead list and detail (status, messages, replies, funnel events), wave scheduling and the auto-reply upload sit in one console section; UI checks pass.
- [ ] **M1b.38a** Console: creators (§14.2)
  - Done when: the creator list (data table with search and tier and status filters) and the creator profile (tier, codes, channels, referral shown read-only, notes, pause and suspend through confirm dialogs, each audited) exist; e2e suspends a creator and sees the audit row; UI checks pass.
- [ ] **M1b.38b** Console: referral and code corrections (§12.1, T48, P13, P33)
  - Done when: on the creator profile, the referral correction form (reason required, calls `correct_referral`), void confirmation (calls `record_referral_void`, records the confirming founder) and code reassignment (calls `reassign_code`) work through destructive confirm dialogs that restate the change; a refused correction shows the function's reason; e2e for each; UI checks pass.
- [ ] **M1b.39** Console: messages (§14.2)
  - Done when: message history per person, reply drafts waiting for a founder and the variant approval queue sit in one section; UI checks pass.
- [ ] **M1b.40** Console command palette and shortcuts (design 7.2, 8.2)
  - Done when: `Ctrl+K` or `Cmd+K` opens a cmdk palette searching creators, leads, orders by ID, batches and sections; `/`, `j`, `k`, `Enter`, `x`, `Esc`, `?` and the `g` sequences work per design 8.2; no money, refund, suspension, switch, referral, release or overlay action has a shortcut (test); UI checks pass.
- [ ] **M1b.41** Dashboard: content and per-video links (§9.3, §9.4, design 7.2 content row)
  - Done when: the Content page lists detected streams and videos with link-health chips (Working, Missing, Checking, Code only) and "Copy link for this video" (tagged with its video ID); the credited-sales count is added in M2.21b; UI checks pass.
- [ ] **M1b.42** `/c` page v1 (§9.9, design 7.3)
  - Done when: the page adds the Twitch live embed while live (16:9, our domain as `parent`) and the latest detected videos; UI checks pass.
- [ ] **M1b.43** Disclosure guidelines page (§9.9, §12.8)
  - Done when: `/disclosure` explains how to disclose commission, free copies and referral earnings, and the kit and terms link to it; UI checks pass.
- [ ] **M1b.44** Creator data export and account deletion (§9.4, §10.6)
  - Done when: Settings offers an export (JSON of profile, codes, channels, content and messages) and, in the danger zone, deletion (monitoring data deleted, EventSub and WebSub subscriptions removed, ledger kept); tests; UI checks pass.
- [ ] **M1b.45** Live detection smoke test (§15 M1b exit) — BLOCKED: the Twitch developer application, a company Twitch test channel, and staging on DigitalOcean with HTTPS on port 443 (M0.33)
  - Done when: a live stream on the test channel with the code in the title is detected.
- [ ] **M1b.46** Google `youtube.readonly` verification (§9.1) — BLOCKED: the owners submit Google's verification for `youtube.readonly` in their Google Cloud project (it needs the final domain, the published privacy policy and a demo video)
  - Done when: the submission is made; once Google grants it, a follow-up task adds incremental authorization so new YouTube sign-ups need no description code.

Exit criteria (§15 M1b): 90% agreement, M1b.9; pre-filter 100% with the model off, M1b.4; referral lock and AT-21, AT-22, M0.13, M0.14 and M1b.12; replayed EventSub and WebSub fixtures, M1b.16 and M1b.20; live smoke test, M1b.45; missing-link text within one hour, M1b.33; no agent message while live or maybe live, M1b.32; nothing stored for other games, M1b.16.

---

## M3a Game API and first SDK (§15 M3a)

The server side, the conformance suite and a TypeScript reference client need no engine. The SDK for the first game's engine (M3a.27 onward) waits for O5.

- [ ] **M3a.1** Game API contract v1 (§8.1, §8.2)
  - Done when: TypeBox schemas for every §8.2 endpoint and its errors (the RFC 8628 errors, 403, 422, 429) generate `packages/api-contract/openapi.v1.json`; every POST documents `Idempotency-Key`; `pnpm api:contract:check` fails when the committed file differs from the generated one, and CI runs it.
- [ ] **M3a.2** Game API idempotency (§8.1, §4.2, AT-10)
  - Done when: a Fastify plugin stores scope, key, request hash and response in `api_idempotency`; a repeat with the same key and body returns the stored response and creates nothing; the same key with a different body gets 422; AT-10 passes, and every game POST uses the plugin.
- [ ] **M3a.3** Signing keys and test vectors (§8.3, §8.4, P12)
  - Done when: `release-cli keys generate` creates an RSA-3072 release key and an RSA licence key, each with a key ID, written encrypted outside the repository; test-only keys and vectors (valid and one-byte-tampered manifests and JWTs, sequences) are committed in `sdks/conformance/vectors/` and labelled TEST; `docs/key-ceremony.md` describes the ceremony (two founders, two offline copies).
- [ ] **M3a.4** Key ceremony (§8.4, §3.9, P12) — BLOCKED: two founders run the ceremony in `docs/key-ceremony.md` and keep the offline copies; the licence private key is then set as a staging and production secret
  - Done when: the public keys and key IDs are committed and the SDK key sets updated.
- [ ] **M3a.5** Manifest library (§8.4, T59, AT-32, AT-33)
  - Done when: shared TypeScript code builds a manifest (version, required, min_supported, size, notes, sha256, issued_at, expires_at, manifest_seq), signs the exact bytes with RSASSA-PKCS1-v1_5 and SHA-256 as `{payload_b64, sig_b64, key_id}`, and verifies against a current-and-next key set; AT-32 (any changed byte fails) and AT-33 (a lower sequence than the last accepted is rejected) pass against the library and the vectors.
- [ ] **M3a.6** release-cli: build, sign, upload (§8.4, T63)
  - Done when: `release-cli publish` computes the SHA-256, uploads the build by multipart upload (S3 API; `aws-sdk-client-mock` in tests), writes and signs the manifest offline, uploads it and registers the release through an authenticated console API; `release-cli rollback` signs a higher-sequence manifest that points at an older build; tests.
- [ ] **M3a.7** Release hash verification (§8.4, AT-34)
  - Done when: a worker job reads the stored object once and compares its SHA-256 with the manifest, setting `hash_verified_at` only on a match; publishing is refused before that; AT-34 passes.
- [ ] **M3a.8** Device-code activation API (§8.2, T58, §3.10, design Appendix B 6)
  - Done when: `POST /v1/game/device-codes` returns an 8-character user code from the consonant-only alphabet of design Appendix B, a device code (stored hashed), the verification URL, poll interval and expiry; `POST /v1/game/token` answers `authorization_pending`, `slow_down`, `expired_token` and `access_denied` per RFC 8628, and polling faster than the interval gets `slow_down`; both are rate-limited; tests.
- [ ] **M3a.9** Licence and refresh tokens (§8.3, P11, T58)
  - Done when: after approval the token endpoint returns an RS256-only JWT (entitlement, game, kind, install ID, expiry, `kid`, 30 days offline) and a refresh token stored hashed; `POST /v1/game/token/refresh` issues a new token only for an active entitlement; at most 3 active devices per entitlement; `licence_tokens` rows support revocation, and game endpoints check the token and its revocation; tests: `alg: none` and HS256 are rejected, a revoked entitlement gets no new token, a fourth device is refused.
- [ ] **M3a.10** Creator, playtest and review licences (§4.1 entitlements, §9.2, T36, P14)
  - Done when: each creator gets `creator` entitlements for the three games; a founder can grant `review` entitlements in the console (audited); `playtest` entitlements go only to verified-channel, full-tier creators (M3a exit); tests; UI checks pass.
- [ ] **M3a.11** `/activate` page (§8.2, §3.10, design 7.2 device approval card, 7.3)
  - Done when: a single centred card takes the 8-character code (auto-uppercase, auto-hyphen, paste-friendly), then shows game, platform and device name with "Approve this device" and "That's not me", with every design 7.2 state (wrong code shakes, expired, approved, device limit with Remove); approval needs a signed-in user with an active entitlement for that game; guesses are rate-limited; e2e with a creator licence; UI checks pass.
- [ ] **M3a.12** EULA acceptance at first launch (§8.1)
  - Done when: the token request carries the accepted EULA version and install ID, stored as a `terms_acceptances` row (`eula`) linked to the licence; a missing or outdated version is refused with a clear error; the EULA text lives in `content/legal/eula.md` marked DRAFT; tests.
- [ ] **M3a.13** Manifest endpoint and release channels (§8.2, §8.4, §9.11)
  - Done when: `GET /v1/game/{game}/manifest?platform=&channel=&version=` returns the latest verified, published signed manifest; `stable` needs any licence, `playtest` a playtest licence, `early` a proven-seller opt-in (the flag arrives in M4.14); tests for each channel and licence kind.
- [ ] **M3a.14** Downloads (§6.5, P7, P34, AT-35)
  - Done when: `POST /v1/game/{game}/downloads` and the website's download route both check the entitlement and issue a presigned GET valid for 15 minutes (signed virtual-hosted style for the CDN hostname until P34 is signed off), rate-limited per entitlement, with each download logged; AT-35 passes.
- [ ] **M3a.15** Console releases page (§14.2 Releases)
  - Done when: the console lists releases with their hash status; a founder publishes to stable, playtest or early, marks a release required and publishes a rollback manifest made by `release-cli`, each through a confirm dialog and audited; UI checks pass.
- [ ] **M3a.16** Play sessions and heartbeats (§8.5, T60, AT-28, AT-29)
  - Done when: sessions start, heartbeat (the server's receive minute is added to `covered`) and end; a licence's total is the length of the union of its sessions' minutes; AT-28 and the heartbeat half of AT-29 pass.
- [ ] **M3a.17** Offline session batches (§8.5, AT-29, AT-30)
  - Done when: `POST /v1/game/sessions/batch` accepts offline sessions only inside the token's validity and capped at real elapsed time, and a re-sent batch adds nothing; AT-29 and AT-30 pass.
- [ ] **M3a.18** Chapter and checkpoint events (§8.2, T60)
  - Done when: `POST /v1/game/events` takes batches, idempotent per event UUID, and chapter IDs are queryable per creator licence for series progress (§11.4); tests.
- [ ] **M3a.19** Crash reports (§8.2, §8.6, P20)
  - Done when: `POST /v1/game/crashes` stores the metadata and returns a presigned PUT to `crash-logs` that signs the declared `Content-Length`, capped by the server; install-ID access before activation is rate-limited; the 90-day lifecycle rule is in the infra spec; tests.
- [ ] **M3a.20** Badge API (§8.2, §9.6, T38, T61, P15, design 8.4)
  - Done when: a migration creates the `sale_events` table (creator, game, kind, test flag, created_at; no price, country or earnings column) that the overlay and badge share; `GET /v1/game/creator-badge` returns, for a creator licence only, the text (for example "Code MAYA - <site>"), the "AFFILIATE" tag, position, size (S, M, L), opacity (80-100%, design Appendix B 2), on/off and sale flash (off by default); `GET /v1/game/creator-badge/events?since=` reads anonymous sale events whose schema has no price, country or earnings field (M2.25 writes them; tests seed rows); the badge half of AT-37 passes.
- [ ] **M3a.21** Refund eligibility rules (§6.6, T22, P29, AT-31)
  - Done when: `refundEligibility(order, now)` in `@sp/domain` implements the §6.6 table using server playtime, the sync times of devices holding offline tokens, and the window and limit from the order snapshot; AT-31 passes (119 minutes eligible, 120 not; an activated licence with no data asks the buyer to sync and goes to review after 48 hours).
- [ ] **M3a.22** Conformance suite: mock server and scenarios (§8.6, §15 M3a exit)
  - Done when: `sdks/conformance` has a mock server for the v1 contract with scriptable faults and a scenario runner for activation, offline token use, a tampered manifest rejected, an older manifest rejected, replayed heartbeats de-duplicated, an offline batch uploaded once, and a server outage that never blocks play; an SDK under test is driven through a small control interface that each sample project exposes.
- [ ] **M3a.23** TypeScript reference client passes conformance (§8.6)
  - Done when: a reference client in `sdks/conformance/reference` passes every scenario against the mock server and against the real API on the test database, including keeping the current version when a manifest fails (AT-32); CI runs it.
- [ ] **M3a.24** Per-game integration checklist (§8.1, §8.6, design 3.6, 8.4)
  - Done when: `docs/sdk-integration-checklist.md` lists each step a game team takes (install, keys, activation UI, EULA, updates, telemetry, chapters, crash logs, badge corner and cutscene hiding, reduce-motion and reduce-flashing hooks, conformance run, key art deliverables, store build settings), each with a check.
- [ ] **M3a.25** E3 and playtest invitations (§11.2 E3, T31, T36, design 10.2 Note and Launch)
  - Done when: the E3 Note template (one "Sign in with Twitch or YouTube" button) and the Launch template exist; a founder-triggered "playtest is live" send gives eligible creators (verified channel, full tier) a Launch-template invite through the validator and the gate, and gives leads still in the sequence their E3 (sequence step 3, so each lead gets E3 at most once and LG.4 skips leads who already had it); tests, including that a lead never gets a fourth pre-engagement email; UI checks pass.
- [ ] **M3a.26** Mac signing pipeline (§8.7, O4) — BLOCKED: the owners decide O4 (sign builds or not), and if yes an Apple Developer account with a Developer ID certificate
  - Done when: a signed, notarized and stapled Mac build downloaded through a browser opens without a Gatekeeper block, or the "no" decision is recorded here (M3a exit).

### First-engine SDK

What each engine allows in this container:

| | Unity (C#) | Unreal (C++) | Godot (GDScript) |
|---|---|---|---|
| Location | `sdks/unity` (UPM package) | `sdks/unreal` (plugin) | `sdks/godot/addons/streamerpay` |
| Testable without the engine | Engine-free C# core in a separate assembly, `dotnet test` in CI (no .NET SDK in this container) | Engine-free C++ core compiled with g++ and OpenSSL, with a small test runner | Nothing runs without Godot; a CI job that downloads the official headless Godot binary counts as a machine with the engine |
| Engine-side verification | Needs a machine with the game's Unity version and a licence | Needs a machine with the game's Unreal version | Needs the game's Godot version |

All SDK screens and the badge are built natively from `tokens.engine.json` per design 8.4 and 12.6.

- [ ] **M3a.27** First-engine SDK: package, HTTP and config (§8.6 Packaging and HTTP) — BLOCKED: O5, which engine the first game to ship uses
  - Done when: the package in the engine's form with a sample project; an HTTP wrapper with timeouts, retry with backoff, the `Idempotency-Key` header and an offline mode that never blocks play; a random install ID; config for game ID, API base and the current and next public keys; core unit tests where the table above allows.
- [ ] **M3a.28** First-engine SDK: signature checks (§8.3, §8.4, §8.6) — BLOCKED: O5, which engine the first game to ship uses
  - Done when: manifest and licence-JWT verification (RS256 pinned, `kid` lookup across current and next keys) passes every vector in `sdks/conformance/vectors` in the core tests; Unity uses `RSA.ImportParameters` with a `link.xml` that keeps the crypto code, Unreal the bundled OpenSSL, Godot `Crypto.verify`.
- [ ] **M3a.29** First-engine SDK: activation flow and token storage (§8.3, §8.6) — BLOCKED: O5, which engine the first game to ship uses
  - Done when: device-code start and polling honour `slow_down`; licence and refresh tokens are kept in OS-protected storage where available, otherwise in an encrypted file tied to the install ID; the token refreshes silently when online and over a day old; a "go online once" prompt appears near expiry; core tests against the mock server.
- [ ] **M3a.30** First-engine SDK: activation and update screens, EULA (§8.1, §8.6, design 8.4) — BLOCKED: O5, which engine the first game to ship uses
  - Done when: the activation screen (user code in two groups of four, the address, the instruction line), the EULA screen and the update prompt follow design 8.4 (28 px minimum text, 64 px focus targets, controller navigation, input-device glyphs), and the accepted EULA version goes with the token request.
- [ ] **M3a.31** First-engine SDK: update check (§8.4 v1 flow, T7, T59) — BLOCKED: O5, which engine the first game to ship uses
  - Done when: the SDK verifies the manifest, persists the last accepted `manifest_seq` and rejects a lower one, prompts for a new version (required or optional), and opens the signed URL in the browser, or the library page if the URL has expired; any failure leaves the current version running; core tests for AT-32 and AT-33 behaviour.
- [ ] **M3a.32** First-engine SDK: telemetry, offline queue and chapters (§8.5, §8.6, T60) — BLOCKED: O5, which engine the first game to ship uses
  - Done when: session start, a heartbeat every `heartbeat_seconds` and session end are sent; an offline queue bounded to 30 days uploads through the batch endpoint on reconnect; `Chapter("ch3")` sends events with UUIDs; core tests against the mock server.
- [ ] **M3a.33** First-engine SDK: crash detection and log upload (§8.6) — BLOCKED: O5, which engine the first game to ship uses
  - Done when: an unclean shutdown (a session with no end) uploads the previous log on the next launch (Unity `Player.log`, the Unreal game log, or Godot `user://logs/godot.log` plus the Godot 4.5 logger hook) through the presigned URL.
- [ ] **M3a.34** First-engine SDK: badge widget (§9.6, §8.6, T38, P15, design 8.4) — BLOCKED: O5, which engine the first game to ship uses
  - Done when: under a creator licence only, the badge follows design 8.4 (sizes S, M, L; opacity floor 80%; "AFFILIATE" tag; F8 hotkey by default), polls sale events every 30 seconds for the optional flash (skipped when the game's reduce-motion or reduce-flashing option is on), and hides through `SetBadgeVisible(false)` for cutscenes.
- [ ] **M3a.35** First-engine SDK: conformance run in the engine (§15 M3a exit) — BLOCKED: O5, and a machine with that engine installed
  - Done when: the sample project passes every `sdks/conformance` scenario against the mock server, and its screens match the design 12.6 reference screenshots.
- [ ] **M3a.36** First-engine SDK: sample project against staging — BLOCKED: O5, a machine with that engine installed, and staging (M0.33)
  - Done when: the sample activates, checks for updates, reports playtime and shows the badge against staging.

Exit criteria (§15 M3a): the SDK passes conformance, M3a.35 (M3a.23 proves the suite); the Mac build or the recorded decision, M3a.26; refund eligibility from server playtime, M3a.21; playtest builds only for verified-channel, full-tier streamers, M3a.10 and M3a.13.

---

## M2 Commerce and buyer support (§15 M2)

- [ ] **M2.1** Buyer email-code sign-in (§6.1 step 2, P5, §3.10, design 7.2 checkout steps)
  - Done when: checkout steps 1 and 2 (email, then the single-field 6-digit code from the Code email template) create or sign in the buyer; codes are stored hashed, single-use and expiring; the email form has invisible Turnstile; sending and verifying are rate-limited; tests; UI checks pass.
- [ ] **M2.2** Price block, Buy button and code validation (§6.1 step 1, §6.2, T11, AT-25, design 7.2)
  - Done when: the server checks that the code exists (case-insensitive), its streamer is not suspended and the signed-in buyer is not that streamer, who sees "You can't use your own code" and pays full price; a link-applied code stays locked unless removed by hand, with no free-text field while locked; the price block and Buy button show every design 7.2 state (struck list price, "Supporting: MAYA", owned, paused by the switch); prices never animate; AT-25 passes; UI checks pass.
- [ ] **M2.3** Orders and the snapshot (§6.1 step 3, §6.2, §6.3, AT-27)
  - Done when: a buyer has at most one open order per game (reused, with its earlier Checkout Session expired); the §6.3 snapshot is written at creation and never changes; an owned game links to the library instead; 100%-discounted orders never reach Stripe and post nothing; AT-27 passes.
- [ ] **M2.4** Checkout summary and withdrawal consent (§6.1 step 4, design 7.3)
  - Done when: step 3 of checkout shows the summary, and buyers in the EU and UK must tick the express-consent box before paying; the consent is stored on the order and repeated in the receipt; the wording lives in `content/legal/withdrawal.md` marked DRAFT; tests; UI checks pass.
- [ ] **M2.5** Stripe Checkout Session (§6.1 step 5, §6.8, P6, T14)
  - Done when: `@sp/integrations` creates the session exactly as §6.1 step 5 says (one line item at P; `tax_behavior` from config pending O6; Stripe's tax code for downloadable video games; automatic tax; cards only; the buyer's email; `client_reference_id` and `payment_intent_data.metadata.order_id`; `expires_at` 30 minutes ahead; idempotency key `checkout:<order_id>:<attempt>`); the `checkout:<game>` switch blocks creation; creation is rate-limited; tests assert the request against a fixture with no Stripe key.
- [ ] **M2.6** Stripe webhook intake (§6.4, §3.3)
  - Done when: `POST /webhooks/stripe` verifies the signature on the raw body (tests sign with `stripe.webhooks.generateTestHeaderString`), inserts into `stripe_events` (a repeat does nothing), queues a job and returns 200 for each §6.4 event type; a bad signature gets 400; an hourly job reads our webhook endpoint from the Stripe API and raises a founder alert (M0.28) when its status is `disabled` (§3.8); tests.
- [ ] **M2.7** Payment confirmation, entitlement and receipt (§6.1 steps 6-7, §6.4, §6.5, design 7.2 order status, 10.2 Receipt)
  - Done when: the job fetches the current Checkout Session, marks the order paid only when `payment_status` is `paid`, handles async success, async failure and expiry, grants the `purchase` entitlement at once and sends the Receipt email (with any withdrawal consent); the thank-you page polls with its design 7.2 states until the order is paid, then shows the download and activation steps; tests; UI checks pass.
- [ ] **M2.8** Parallel checkouts and the duplicate safety net (§6.4, AT-12)
  - Done when: two checkouts started in parallel for one buyer and game end with one paid order, and a duplicate paid order that still gets through is refunded automatically; AT-12 passes (M2 exit).
- [ ] **M2.9** Attribution and self-purchase check (§6.2, §13, T12, T53, AT-26)
  - Done when: after payment and before posting, attribution resolves to credited, self_purchase (same account; a card fingerprint seen on the streamer's own orders; a device or IP hash from `account_sightings` within 30 days under either key version), no_code or free_copy, and the reason is stored; AT-26 passes.
- [ ] **M2.10** Allocation posting (§5.2, §6.4, AT-01, AT-20)
  - Done when: a job reads the balance transaction's `stripe_fee` (converted at its exchange rate when needed), stores A, T, F and N on the order and posts `alloc:<order_id>` through `allocate()`; while the fee is missing it retries and the buyer keeps the game; a streamer's first credited sale records `creator.first_sale` (§11.7 S5) and shows the First sale milestone card (M1b.31); with an injected fee at the §5.4 estimate a coded purchase posts the §5.4 amounts (M2 exit, first half); AT-20 passes.
- [ ] **M2.11** Radar handling (§13 stolen cards, P28, T55)
  - Done when: the order stores `radar_risk_level`; for `elevated`, the buyer gets the game while commission, alert and boost eligibility are held in `hold_events` until clearing, then released automatically when no dispute or early fraud warning arrived; `radar.early_fraud_warning.created` refunds at once; tests.
- [ ] **M2.12** Full-refund reversal (§5.5, T23, P4, AT-06, AT-15)
  - Done when: a succeeded refund (`refund:<stripe_refund_id>`) reverses every line of the sale group and any boost group (rounded half-up on size, then negative; `available_at` is the later of now and the original's); the referrer's reversal goes to `referrer_absorbed` when that line is paid or in an exported batch; the unreturned fee is posted on `company_cost`; the entitlement and its tokens are revoked; the full-refund half of AT-06 and the refund half of AT-15 pass.
- [ ] **M2.13** Failed refunds and partial-refund holds (§5.5, P4, AT-06, AT-08)
  - Done when: `refund.failed` posts a group that negates the reversal line for line and restores the entitlement (AT-08); a partial refund or partial dispute posts nothing, holds all the order's lines and opens a founder-queue item (second half of AT-06); AT-06 and AT-08 pass.
- [ ] **M2.14** Disputes (§5.5, §6.7, AT-07, AT-15)
  - Done when: funds withdrawn posts the full-refund reversal (`dispute:<id>:withdrawn`), the dispute fee from the dispute's balance transactions on `company_cost`, and suspends the licence; funds reinstated negates that line for line (`dispute:<id>:reinstated`), returns an absorbed referrer part to `company_cost`, posts any returned fee from its balance transaction and restores the licence; a lost dispute revokes the entitlement; AT-07 and AT-15 pass.
- [ ] **M2.15** Dispute evidence (§6.7, P36 part 2)
  - Done when: the worker gathers the receipt, download log, activation and playtime records and IP country, and submits the evidence through the API without a founder when activation or playtime records exist, otherwise accepts the dispute; the console disputes page shows status, evidence and any counter fee; tests; UI checks pass.
- [ ] **M2.16** Webhook replay safety (§6.4, AT-09)
  - Done when: a fast-check property delivers every handled event three times in random order and always gets one allocation and one reversal; replaying all webhooks three times changes nothing (M2 exit); AT-09 passes.
- [ ] **M2.17** Library page (§6.5, §14.1, design 7.2 library item, 7.3)
  - Done when: the buyer library lists owned games with download (M3a.14), platform select, activation steps, "Devices: 2 of 3" and refund, with every design 7.2 library-item state; the Manage devices view of design 7.3 removes a device (its licence tokens revoked); receipt links land here; the empty state links to the store; UI checks pass.
- [ ] **M2.18** Self-serve refunds and the review path (§6.6, P29, P36 part 1, T66, design 7.2 refund flow)
  - Done when: "Request refund" opens the refund dialog driven by `refundEligibility()`: refund at once (Stripe refund, entitlement and tokens revoked, the webhook posts the reversal), ask the buyer to sync first, or decline and offer the "The game doesn't work" and "Legal rights" paths; review requests (with crash logs and system details) go to the founder queue and are approved automatically after 3 days unless the buyer had a refund before or the order is flagged; tests; UI checks pass.
- [ ] **M2.19** Clearing job and launch boost (§5.3, T18, T24, P3, P14, P30, AT-04, AT-05)
  - Done when: an hourly job clears lines that reach `available_at` unless held; a credited sale gets the boost when it has no refund or open dispute, no hold, a buyer distinct (P30) from the buyers of earlier boosted sales, and a free slot; the boost group (`boost:<order_id>`) and its `creator_boosts` slot are written in one transaction and clear at once; P3 applies; the first cleared sale records `creator.first_sale_cleared`; a limited creator with activation and one cleared sale from a distinct buyer moves to full; AT-04 and AT-05 pass.
- [ ] **M2.20** Balance states (§5.6, T25)
  - Done when: `balances(creatorId)` returns Pending, Cleared, Held, Reserved (by the first-payout rule), In payout, Paid, Reversed and a negative balance from the ledger lines, holds and payout items; tests seed each state.
- [ ] **M2.21a** Dashboard money: balance summary and sale list (§9.4, §5.6, AT-36, design 7.2)
  - Done when: the Money page and Home show the balance summary (cleared total in `mono-display`, Pending, Held and Reserved tiles, the negative-balance sentence) and the sale list (no buyer data; reversals as their own rows with the reason), all from `balances()` and the ledger, masked in streamer-safe mode, with the count-up only on rises; AT-36 passes for these views; UI checks pass.
- [ ] **M2.21b** Dashboard money: payout bar and per-content sales (§9.10, §9.4, design 7.2 payout bar)
  - Done when: the payout bar shows every design 7.2 state (before the first payout the larger of sales still needed to reach $25 and distinct buyers still needed to reach 3, "N more <game> sales" from the streamer's own average credited amount per sale, plus the date the oldest sale turns 30 days old; afterwards cleared plus pending against $50 and the next batch date), with the fill animation and masking; credited sales per content item are added to the Content rows of M1b.41; unit tests for the bar's numbers at each state; UI checks pass.
- [ ] **M2.22** Referral identity check and voids in the ledger (§12.3, P33, AT-24)
  - Done when: referral lines stay Held after clearing until the identity check passes; a bank-account-hash or card-fingerprint match is hard (held, both accounts flagged) and a payout-name, device or IP (within 30 days) match is soft (held, in the weekly digest); a confirmed void stops new referral lines and moves held ones to the platform line in a zero-sum group; the check runs when payout details change and before each batch; the invite card shows the combined referral total by state and recruit counts only; AT-24 passes.
- [ ] **M2.23** Service messages for money events (§11.4, §12.7, design 10.2 Numbers)
  - Done when: the first-sale-cleared notice (with the invite ask once unlocked, and its milestone card) and "bank details needed" once money is pending (a dashboard link, never a form in the email) go out as Numbers emails through the send pipeline with ledger slots; tests; UI checks pass.
- [ ] **M2.24** Fraud rules: refund rate, dispute rate, coupon pattern (§13, P28, T54, T55, T56)
  - Done when: alerts switch off for a code with more than 15% refunds over its last 20 or more orders; a streamer's 90-day dispute rate over 1% places a payout hold; typed-code orders far from the streamer's live and upload windows, compared with their own pattern, open a founder-queue flag; tests on seeded orders.
- [ ] **M2.25** Sale events for the overlay and badge (§9.7, §9.6, T39, AT-37)
  - Done when: once attribution and the Radar check pass and M2.24 allows alerts, each credited sale writes one anonymous sale event (sales close together collapse into one alert) whose schema has no price, country or earnings field; the badge endpoint reads them; AT-37 passes (the schema check, and a log-capture test proving no `/o` token reaches server logs).
- [ ] **M2.26** Privacy boundary sweep (§12.6, AT-23, AT-36, AT-39)
  - Done when: a test seeds buyers, referrers and recruits, calls every streamer-facing route and API response, and fails on any buyer email, name, country, per-sale price, per-recruit amount or sale, or notify-me email; AT-23, AT-36 and AT-39 pass.
- [ ] **M2.27** Help pages and the horror content notice (§14.1, design 7.3)
  - Done when: help pages cover download, activation, device limits, refunds and system requirements (MDX in a 680 px column, searchable, "On this page" on wide screens); a test proves the horror content notice from M1a.29a shows before the trailer can play; UI checks pass.
- [ ] **M2.28** Support inbox and "the game doesn't work" (§14.1)
  - Done when: the Contact support form of design 7.3, and the "doesn't work" flow with crash logs and system details attached, create `support_threads` in the founder queue, and a founder replies by email; tests; UI checks pass.
- [ ] **M2.29** AI support assistant (§14.1, T66, P23, design 7.3 help pages)
  - Done when: the assistant opens in a side sheet (bottom sheet on mobile), uses the Messages API with read-only tools (order status, entitlements, refund eligibility), is grounded in the help pages, links to the self-serve flows, cannot grant refunds or change anything, and hands over to the support inbox; tests with a mocked model cover tool calls, hand-over and a refusal; UI checks pass.
- [ ] **M2.30** Assistant test set and harness (§15 M2 exit)
  - Done when: `pnpm eval:assistant` runs at least 40 buyer questions and checks each answer cites the help pages and never promises a refund outside the rules; `--mock` mode runs in CI.
- [ ] **M2.31** Live assistant eval (§15 M2 exit) — BLOCKED: a Claude API key
  - Done when: the assistant answers the test set from the help pages and never promises a refund outside the rules.
- [ ] **M2.32** Buyer data export and account deletion (§14.1)
  - Done when: the Buyer account page of design 7.3 lets a buyer export their account, orders, entitlements, devices and support threads as JSON, and delete the account (personal fields erased, order and ledger records kept as the accountant requires); tests; UI checks pass.
- [ ] **M2.33** Stripe balance-transaction sync (§5.7)
  - Done when: a daily job pages balance transactions from its last cursor, stores them and matches each to an order, refund or dispute by Stripe ID; unmatched items on either side go to the founder queue; tests on paged fixtures.
- [ ] **M2.34** Per-order checks and nightly invariants (§5.7, §3.8)
  - Done when: the per-order checks (total and tax match Stripe, fee matches the balance transaction, N = A - T - F, the group sums to N, reversals match) and the nightly invariants (one allocation group per paid order; no streamer line on self-purchase, no-code or free orders; referral lines only with a referral, no void and a source line of the recruit; at most 5 boost lines per streamer) run; a failure alerts the founders and opens a queue item; tests break each invariant on purpose.
- [ ] **M2.35** Ledger export and the reconciliation console (§5.7, §14.2)
  - Done when: a CSV export for any date range, per publisher and for the platform, gives gross, tax, fees, refunds, disputes, streamer commission, boosts, referral shares and company costs; the console reconciliation page lists unmatched items and invariant failures; tests; UI checks pass.
- [ ] **M2.36** Scripted month on fixtures (§15 M2 exit)
  - Done when: `pnpm sim:month --fixtures` generates orders, refunds and disputes through the real handlers with Stripe fixtures and reconciles to zero unmatched items.
- [ ] **M2.37** Stripe test-mode runs (§15 M2 exit) — BLOCKED: a Stripe test-mode secret key and webhook signing secret from the company's Stripe account
  - Done when: in test mode N = A - T - F holds with whatever fee Stripe reports, and `pnpm sim:month --stripe-test` with test cards reconciles to zero unmatched items.
- [ ] **M2.38** Buyer legal pages, draft text (§15 M2 depends, §17.2)
  - Done when: `/terms/buyer`, `/refund-policy` and the withdrawal wording render versioned text marked DRAFT; the buyer-terms version is accepted and stored at first purchase; UI checks pass.
- [ ] **M2.39** Design consistency pass, buyer side (design 11)
  - Done when: every M2 page (price block, checkout steps, thank-you, library, refund, `/activate`, help, support, assistant) is reviewed against the design 11 checklist and its design 7.3 blueprint, with the result per page in `docs/screenshots/m2/README.md`; deviations are fixed; screenshots at both widths and in both themes are committed under `docs/screenshots/m2/`; the full Playwright suite passes against the updated baselines. The VoiceOver and NVDA pass (design 11) needs macOS and Windows machines and is listed as M2.40.
- [ ] **M2.40** Screen-reader pass (design 11) — BLOCKED: a person with VoiceOver on macOS and iOS and NVDA on Windows (this container has no screen reader)
  - Done when: the checkout path, `/activate`, sign-up and the dashboard Home are used end to end with each screen reader, and the issues found are fixed or listed as tasks here.

Exit criteria (§15 M2): §5.4 amounts with an injected fee, M2.10; N = A - T - F in test mode, M2.37; webhooks replayed three times change nothing, M2.16; parallel checkouts, M2.8; a reconciled month, M2.36 (fixtures) and M2.37 (test mode); the assistant's test set, M2.30 and M2.31.

---

## Launch gate, per game (§15 Launch gate)

Before the first sale of each game. Owner items are BLOCKED. Per-game items record the date each game passed in their "Passed:" list; such a task is ticked only when all three games have passed.

- [ ] **LG.1** Acceptance report (§16)
  - Done when: `pnpm at:report --require 1-12,15,20-48` passes and its output is committed as `docs/acceptance-report.md` with the commit it ran on.
- [ ] **LG.2** Checkout load test, local (§15 Launch gate)
  - Done when: an autocannon script drives about 700 checkouts in one hour against a production build on the test Postgres with Stripe mocked, with zero errors and the latency targets written in the script; the overlay half runs in M4.5, because the overlay ships in M4.
- [ ] **LG.3** Simulated Q2 month (§15 Launch gate, P36)
  - Done when: `pnpm sim:month --volume 15000 --fixtures` runs a month of sales, refunds, disputes, fraud signals and replies through the real handlers and reports founder-queue items per week, at most 40.
- [ ] **LG.4** Launch emails and E3 in throttled batches (§9.5, §11.2, §15 Launch gate, design 10.2 Launch)
  - Done when: at a game's launch each confirmed notify-me sign-up gets one Launch email with the crediting streamer's code link, and E3 goes to leads still in sequence that have not had E3, both in throttled batches spread over a configured window (hours to days) that the `lead_waves` switch can pause; tests with a fake clock; UI checks pass on the Launch template.
- [ ] **LG.5** Checkout load test on staging (§15 Launch gate) — BLOCKED: staging on DigitalOcean (M0.33) and Stripe test-mode keys (M2.37)
  - Done when: LG.2's script passes against staging.
- [ ] **LG.6** Lawyer-approved buyer texts and EULA (§15 Launch gate, §17.2) — BLOCKED: the lawyer signs off the buyer terms, refund policy, EU and UK withdrawal-consent wording and the game EULA
  - Done when: the approved texts replace the DRAFT files with new versions.
- [ ] **LG.7** Tax setup (§6.8, §15 Launch gate) — BLOCKED: the accountant's registration list entered in Stripe Tax with threshold monitoring on (monthly alert), and the accountant's answers on O6 (tax-inclusive or tax-exclusive prices by region) and P2 (VAT on Stripe fees and conversion costs)
  - Done when: config reflects O6 and P2, and the owners confirm the Stripe Tax settings on this line.
- [ ] **LG.8** Stripe live mode (§6.8, §15 Launch gate, design 7.3 checkout) — BLOCKED: the company's Stripe account in live mode, with its country and US-dollar settlement confirmed, and production (M0.34)
  - Done when: Stripe Checkout branding is set as design 7.3 says (with dark text on the yellow button), and per game one real-card purchase and its refund reconcile. Passed: horror —, cozy —, szr —.
- [ ] **LG.9** Build signing per O4 (§8.7, §15 Launch gate) — BLOCKED: the O4 decision; if yes, the Apple Developer account and an OV code-signing certificate with a cloud signing service
  - Done when: per game, its builds are signed as O4 decides. Passed: horror —, cozy —, szr —.
- [ ] **LG.10** Release-ready build, names and listing (§15 Launch gate, O1, O2) — BLOCKED: each game's release-ready build with the SDK integrated, its final name and price (O1), its IGDB entry submitted, and its launch date (O2)
  - Done when: per game, the build is published with `release-cli`, passes the integration checklist, and its launch emails are scheduled through LG.4. Passed: horror —, cozy —, szr —.
- [ ] **LG.11** Help pages and runbook current, per game (§15 Launch gate) — BLOCKED: each game's system requirements and final name (O1)
  - Done when: per game, the help pages and `docs/runbook.md` match the shipped behaviour. Passed: horror —, cozy —, szr —.

---

## M2b Payouts (§15 M2b)

May ship after the first sale; its tests must pass before launch plus 30 days.

- [ ] **M2b.1** Payout provider interface and the manual bank file (§7.5)
  - Done when: the §7.5 `PayoutProvider` interface lives in `@sp/domain`; `ManualBankFile.submitBatch` writes the file through a pluggable formatter (a generic CSV formatter until O8), and its status comes from mark-paid; a test with a fake provider proves the ledger never knows which provider paid.
- [ ] **M2b.2** Payout details form (§7.4, T27)
  - Done when: the Payout details section of design 7.3 appears only once money is pending; legal name, country and bank details in the country's format (IBAN, US routing and account number, SWIFT fallback) are validated, sealed with AES-256-GCM under a key version and stored with `account_hmac` as a new profile version; saving runs the referral identity check (M2.22) for the creator as referrer and as recruit; nothing is ever collected by email; the section is hidden in streamer-safe mode; tests; UI checks pass.
- [ ] **M2b.3** Sanctions blocklist and payee screening (§7.4)
  - Done when: profiles from countries on the configured blocklist cannot be saved; payee names go through a screening interface (a list-based screener until the bank's requirement under O8 is known); tests.
- [ ] **M2b.4** Bank-detail change protection (§7.4, P10, §13)
  - Done when: changing bank details needs a fresh OAuth sign-in and an email confirmation (Confirm template), sends a security notice to the old email (Confirm template) and puts a 7-day hold on the next payout; tests; UI checks pass.
- [ ] **M2b.5** Payout eligibility and netting (§7.1, T25, T26, P30, AT-13, AT-16 to AT-19)
  - Done when: `payableLines(creator, cutoff)` applies the first-payout rule (sales at least 30 days old at cutoff, at least 3 distinct buyers under P30, at least $25; failing lines show Reserved) and later netting (all cleared lines, at least $50, otherwise roll over); negative lines clear at once; no payout is negative and no debit instruction exists; AT-13, AT-16, AT-17, AT-18 and AT-19 pass.
- [ ] **M2b.6** Batch drafting and approval (§7.2 steps 1-2, P8, §3.8, design 7.2 batch stepper, Appendix B 7)
  - Done when: on the first working day of the month the worker drafts a batch from creators with a verified profile and no payout hold, after running the referral identity check (M2.22); the `payout_drafting` switch stops it; the console batch page (stepper) shows totals, new payees, flags and the largest amounts; a founder approves through a confirm dialog that restates the batch, after a passkey re-check (audited); tests; UI checks pass.
- [ ] **M2b.7** Bank-file export (§7.2 step 3)
  - Done when: the export job alone decrypts bank details, writes the file, stores only its SHA-256, writes an audit row and moves the lines to In payout; a property test proves no row is ever negative; tests.
- [ ] **M2b.8** Mark paid and failed transfers (§7.2 step 5, §7.3, P9, §5.7, §12.7, design Appendix B 7)
  - Done when: a founder marks payouts paid with the bank reference after a passkey re-check (lines become Paid; the streamer gets a "Paid $X" Numbers email with the invite ask once unlocked and a milestone card; `creator.first_payout_paid` is recorded); marking a payout failed with the bank's reason releases its items to Cleared, flags the profile "needs update" and posts any bank return fee on `company_cost`; exported payouts unpaid after 7 days are flagged; tests; UI checks pass.
- [ ] **M2b.9** Refunds after the referrer is paid (§5.5, T23, AT-14)
  - Done when: AT-14 passes end to end through a real batch: a refund after the referrer was paid, or while the referrer's line sits in an exported batch, leaves the referrer's balance unchanged and posts `referrer_absorbed`.
- [ ] **M2b.10** The bank's bulk-payment format (§7.2, O8) — BLOCKED: which bank and its bulk-payment file format and import process (O8), its outgoing transfer fees and its sanctions-screening requirements
  - Done when: the bank's formatter replaces the generic CSV, and the exported file is accepted by the bank's import tool or matches its published specification (M2b exit).
- [ ] **M2b.11** Referral holds when the recruit never adds bank details (§12.3, O9) — BLOCKED: the owners decide O9
  - Done when: the chosen release rule is implemented with tests.
- [ ] **M2b.12** Creator tax information (§7.4, O7) — BLOCKED: the accountant says what tax information must be collected from streamers before paying them (O7)
  - Done when: the payout form collects it, and batches exclude creators who have not provided it.

Exit criteria (§15 M2b): AT-13, AT-14 and AT-16 to AT-19 with no negative bank-file row, M2b.5, M2b.7 and M2b.9; the bank accepts the file, M2b.10.

---

## M4 Live-stream tools (§15 M4)

- [ ] **M4.1** Overlay tokens and tickets (§9.7, T39)
  - Done when: `/o#<token>` uses a 128-bit random token stored hashed; the page posts the token once for a short-lived ticket that also carries its layout settings; one click regenerates the URL and revokes the old token; the page sends `Referrer-Policy: no-referrer` and `noindex` and loads no third-party script; tests, including that logs never contain the token.
- [ ] **M4.2** Overlay events endpoint (§9.7)
  - Done when: `GET /o/events?since=<cursor>` with the ticket answers with an ETag and `Cache-Control: no-store` from a 1-second per-creator cache; it returns anonymous alerts and counters (this stream, today, all time), where "this stream" follows the live status and the streamer can reset it; before launch it can return notify-me sign-ups instead (P15); the `overlay_alerts` switch pauses alerts; test alerts are flagged TEST; AT-37 still passes; tests.
- [ ] **M4.3a** Overlay page: bundle, polling and layout (§9.7, design 8.3, 12.6)
  - Done when: `/o` is a separate framework-free TypeScript bundle under 15 KB of gzipped JavaScript with inlined CSS and two subset fonts, always on the dark tokens, transparent for OBS at 1920x1080, polling every 5-10 seconds with back-off, idle when nothing happens, with the design 8.3 alert and counter anatomy at the safe placements from the ticket's settings; a bundle-size test fails over 15 KB; Playwright screenshots at 1920x1080 and 1280x720 show the layout scaling; UI checks pass.
- [ ] **M4.3b** Overlay page: alert queue and motion (§9.7, §15 M4 exit, design 6.2, 8.3)
  - Done when: alerts enter, merge, queue and exit per design 6.2 and the design 8.3 alert queue, the counter digits roll, and Calm alerts switches both to their fade-only forms; e2e: a test sale reaches the overlay within 60 seconds and a self-purchase produces no alert (M4 exit); a test with a fake clock covers merging, the 3-alert queue and the maximum on-screen time; UI checks pass.
- [ ] **M4.4** Overlay tools in the dashboard (§9.4, §9.7, design 7.2 tool cards)
  - Done when: the Tools page overlay card shows the masked URL with Copy, "Send test alert", "Regenerate URL" (confirm dialog), alert and counter positions with the position picker, counter choice and the Calm alerts switch, with a 16:9 preview; UI checks pass.
- [ ] **M4.5** Overlay load test, local (§15 Launch gate)
  - Done when: 2,000 overlays polling at once against a production build meet the latency targets in the LG.2 harness with zero errors.
- [ ] **M4.6** After-stream recap: content (§9.10, T42, P31)
  - Done when: 60 minutes after a Twitch stream ends, or when a YouTube video is detected, a recap computes credited sales and money pending from the stream window against the streamer's average over their last 5 tracked streams, the payout-bar line and any link-fix text, all through ledger slots; tests.
- [ ] **M4.7** After-stream recap: delivery (§9.10, T42, §11.4, design 10.2 Numbers)
  - Done when: the recap always shows in the dashboard as the design 7.2 recap card (on Home until the next stream, then on its Content row) and is sent as a Numbers email unless switched off, as a service message; several recaps on one day merge into one message (`recap_max_per_day`); tests; UI checks pass.
- [ ] **M4.8** Stall-after-a-series trigger (§11.4, P24, T33)
  - Done when: at least 2 tracked streams or videos of a game (or the final chapter event on stream) followed by nothing tracked for 14 days or twice the streamer's usual gap, whichever is longer, queues a message with their series earnings (slots) and the next game, through the gate; tests.
- [ ] **M4.9** No-sale-after-3-streams trigger (§11.4, T33)
  - Done when: 3 tracked streams or videos with gameplay and no credited sale queue a link-health check plus one tip from the approved bank, through the gate; tests.
- [ ] **M4.10** Simulated month of nudges (§15 M4 exit, AT-46)
  - Done when: a simulated month with every trigger firing gives each streamer at most one agent-initiated message per 14 days and none while live or maybe live.
- [ ] **M4.11** Session-overlap activation (§10.3, §10.2, P18)
  - Done when: a creator-licence play session overlapping a stream by at least 10 minutes counts as gameplay evidence, and a session in the prior 14 days makes a YouTube video ours; replayed fixtures detect activation without a live Twitch category (M4 exit).
- [ ] **M4.12** Badge settings in the dashboard (§9.6, P15, design 7.2 tool cards, 8.4)
  - Done when: position (position picker), size S, M or L, opacity 80-100%, on/off and sale flash (off by default) are edited on the Tools page with a live preview, and the badge API serves them; UI checks pass.
- [ ] **M4.13** Panel art and the Shorts code card (§9.9, T41, T44, design 7.3 kit assets)
  - Done when: the kit generates, per streamer and game, the 320 px Twitch panel image (game capsule crop plus the code in `mono-xl`) and the transparent 900x240 Shorts code card, both downloadable; UI checks pass.
- [ ] **M4.14** Proven sellers and perks (§9.11, P16, T45)
  - Done when: a proven seller has at least $100 of cleared commission from distinct buyers (recorded as a milestone); the design 7.2 perks card on Tools lets proven sellers opt in to early builds (the `early` channel, M3a.13) and to the "Live now" strip on game pages, which links to the channel and never applies the code; tests; UI checks pass.
- [ ] **M4.15** Optional call card (§9.1, P35)
  - Done when: full-tier creators with at least 1,000 followers or subscribers, or at least 50 average viewers over tracked streams, see a dismissable "Book a 15-20 minute call" card linking to the founder booking link in config; tests; UI checks pass.
- [ ] **M4.16** Metrics 2 to 4 (§11.8, P32)
  - Done when: the content detector and ledger record `creator.repeat_seller` (S7: a new content item at least 7 days after the first selling one, followed within 7 days by a credited sale); the console metrics page (design 7.2 Metrics) shows the activation rate, the first-conversion rate (before and after launch, separately) and the repeat-seller rate, with median days to activation and referral figures on drill-down views; tests on seeded events; UI checks pass.
- [ ] **M4.17** Design consistency pass, live tools (design 8.3, 11)
  - Done when: the overlay (in a 1920x1080 frame over a bright and a dark game capture), the Tools page, the recap and the kit are reviewed against design 8.3 and the design 11 checklist, with the result per surface in `docs/screenshots/m4/README.md`; deviations are fixed; screenshots are committed under `docs/screenshots/m4/`; the full Playwright suite passes against the updated baselines.
- [ ] **M4.18** YouTube quota audit (§10.2) — BLOCKED: the owners apply for Google's YouTube Data API quota audit in their Google Cloud project
  - Done when: the application is submitted and the granted quota is recorded in config.

Exit criteria (§15 M4): a test sale on the overlay within 60 seconds with no price, country or earnings, M4.3b and M4.2; no alert for a self-purchase, M4.3b; at most one agent message per 14 days and none while live, M4.10; session-overlap activation from fixtures, M4.11.

---

## M3b Other engine SDKs (§15 M3b)

Each block repeats M3a.27 to M3a.36 for one remaining engine, with the same "Done when" checks. A block starts when O5 names the engine and that game nears playtest.

### Second engine

- [ ] **M3b.A1** Second-engine SDK: package, HTTP and config (as M3a.27) — BLOCKED: O5 names the second engine, and that game nears playtest
- [ ] **M3b.A2** Second-engine SDK: signature checks (as M3a.28) — BLOCKED: O5 names the second engine, and that game nears playtest
- [ ] **M3b.A3** Second-engine SDK: activation flow and token storage (as M3a.29) — BLOCKED: O5 names the second engine, and that game nears playtest
- [ ] **M3b.A4** Second-engine SDK: activation and update screens, EULA (as M3a.30) — BLOCKED: O5 names the second engine, and that game nears playtest
- [ ] **M3b.A5** Second-engine SDK: update check (as M3a.31) — BLOCKED: O5 names the second engine, and that game nears playtest
- [ ] **M3b.A6** Second-engine SDK: telemetry, offline queue and chapters (as M3a.32) — BLOCKED: O5 names the second engine, and that game nears playtest
- [ ] **M3b.A7** Second-engine SDK: crash detection and log upload (as M3a.33) — BLOCKED: O5 names the second engine, and that game nears playtest
- [ ] **M3b.A8** Second-engine SDK: badge widget (as M3a.34) — BLOCKED: O5 names the second engine, and that game nears playtest
- [ ] **M3b.A9** Second-engine SDK: conformance run in the engine (as M3a.35) — BLOCKED: O5, and a machine with that engine installed
- [ ] **M3b.A10** Second game passes the integration checklist (§15 M3b exit) — BLOCKED: that game's build with the SDK integrated, and a machine with that engine installed
  - Done when: every step of `docs/sdk-integration-checklist.md` is checked for the game.

### Third engine

- [ ] **M3b.B1** Third-engine SDK: package, HTTP and config (as M3a.27) — BLOCKED: O5 names the third engine, and that game nears playtest
- [ ] **M3b.B2** Third-engine SDK: signature checks (as M3a.28) — BLOCKED: O5 names the third engine, and that game nears playtest
- [ ] **M3b.B3** Third-engine SDK: activation flow and token storage (as M3a.29) — BLOCKED: O5 names the third engine, and that game nears playtest
- [ ] **M3b.B4** Third-engine SDK: activation and update screens, EULA (as M3a.30) — BLOCKED: O5 names the third engine, and that game nears playtest
- [ ] **M3b.B5** Third-engine SDK: update check (as M3a.31) — BLOCKED: O5 names the third engine, and that game nears playtest
- [ ] **M3b.B6** Third-engine SDK: telemetry, offline queue and chapters (as M3a.32) — BLOCKED: O5 names the third engine, and that game nears playtest
- [ ] **M3b.B7** Third-engine SDK: crash detection and log upload (as M3a.33) — BLOCKED: O5 names the third engine, and that game nears playtest
- [ ] **M3b.B8** Third-engine SDK: badge widget (as M3a.34) — BLOCKED: O5 names the third engine, and that game nears playtest
- [ ] **M3b.B9** Third-engine SDK: conformance run in the engine (as M3a.35) — BLOCKED: O5, and a machine with that engine installed
- [ ] **M3b.B10** Third game passes the integration checklist (§15 M3b exit) — BLOCKED: that game's build with the SDK integrated, and a machine with that engine installed
  - Done when: every step of `docs/sdk-integration-checklist.md` is checked for the game.

If two games share an engine, the matching block is not needed: mark its tasks done with "Verified: same engine as <block>".

---

## M5 Scale (§15 M5)

Each item starts only when its trigger has happened (rule 4).

- [ ] **M5.1** Batch payout provider behind the interface (§7.5, O11) — GATED: before any batch would exceed about 50 payees — BLOCKED: the owners choose the provider (O11) and open a sandbox account
  - Done when: a batch paid through the provider's sandbox gives the same ledger result as the bank-file path.
- [ ] **M5.2** Higher rates for big sellers (T46) — GATED: about 60 days of sales data — BLOCKED: the owners decide the rates and the dollar thresholds
  - Done when: a new rate applies only to sales after its threshold date, and tests cover the boundary.
- [ ] **M5.3** Partial-refund math (§5.5) — GATED: the first partial refund or partial dispute
  - Done when: pure functions compute cumulative tax refunded and per-line targets; the §5.5 example ($10.00, then $16.99) reproduces to the cent; a fixture with non-zero tax passes; a property test proves the last refund closes every line exactly and the company absorbs exactly F.
- [ ] **M5.4** Partial-refund posting and hold release (§5.5, P4) — GATED: the first partial refund or partial dispute
  - Done when: partial refunds and partial disputes post through M5.3 instead of holding, held orders from M2.13 are released and posted, and the buyer keeps the game after a partial refund; tests.
- [ ] **M5.5** Automatically sent answers (P22) — GATED: after launch, once a founder records here that the answer-bank drafts are trusted
  - Done when: approved answers from the bank are sent without a founder for questions above a confidence threshold, with everything else still queued; tests.
- [ ] **M5.6** Model-drafted variants and adaptive allocation (P25, T34) — GATED: after launch, once weekly sends make it meaningful
  - Done when: the model drafts variants for founder approval, and Thompson sampling on the fast-signal rate allocates sends among approved variants; tests with simulated signals.
- [ ] **M5.7** In-game downloader and installer (§8.4) — GATED: browser updates prove a burden for players
  - Done when: the SDKs download, verify and install updates in game, keeping the current version on any failure; conformance scenarios added.
- [ ] **M5.8** Partitioning and a read replica (§8.5, §15 M5) — GATED: database load
  - Done when: `play_sessions` and `visits` are partitioned by month with an expand-then-contract migration, and read-heavy queries use a replica; tests on the test Postgres.

---

## Blocked on the owners

Every BLOCKED task, grouped by what unblocks it. A task that needs several things is listed under the main one, with the rest in brackets.

**DigitalOcean account with billing, the final domain (O12) and DNS access**
- M0.33 Provision staging
- M0.34 Production, manual promote and one-step rollback
- M0.35 The M0 platform checks of §3.6
- M0.38 Restore drill on DigitalOcean
- M3a.36 First-engine sample project against staging (also O5 and a machine with the engine)
- LG.5 Checkout load test on staging (also Stripe test keys)

**Email: a Resend account and the inbound-reply choice (O10)**
- M0.37 Email domain live (also the final domain and DNS, and the company's legal name and postal address for email footers)
- M1b.3 Inbound adapter for the O10 choice

**Sentry account**
- M0.36 Monitoring live (also staging)

**GitHub repository admin**
- M0.39 Branch protection on `main`

**The founders themselves**
- M0.40 Two-factor authentication on every vendor account, and two console passkeys each
- M1a.17 Approve the E1 and E2 variants
- M1a.45 Go-ahead for the first real wave (also the lead CSV, the email domain, production and open sign-ups)
- M3a.4 Key ceremony for the release and licence keys
- M2.40 Screen-reader pass with VoiceOver and NVDA (a person on macOS, iOS and Windows)

**Twitch developer application**
- M1a.43 Live Twitch and Google sign-in (also the Google Cloud OAuth app)
- M1b.18 IGDB entries and category IDs (also final game names, O1)
- M1b.45 Live detection smoke test (also a company test channel and staging)

**Google Cloud project**
- M1b.46 `youtube.readonly` verification
- M4.18 YouTube quota audit

**Claude API key**
- M1b.9 Live reply-classification eval (also the founders' labels on the reply set)
- M2.31 Live assistant eval

**Stripe**
- M2.37 Stripe test-mode runs (test secret key and webhook secret)
- LG.8 Live mode: Checkout branding, and one real purchase and refund per game (also production)

**Data and content**
- M1a.40 Game names, key art, trailers and store text
- M1a.41 Company legal name, postal address, contact email and the founder booking link
- M1a.42 The lead CSV
- M1b.11 The export of replies to the form's automatic reply

**Lawyer**
- M1a.44 Open sign-ups: creator terms with the referral program, privacy policy, cookie and device-ID decision (also production and M1a.43)
- LG.6 Buyer terms, refund policy, withdrawal-consent wording and the game EULA

**Accountant**
- LG.7 Tax registrations in Stripe Tax, O6 and P2
- M2b.12 Creator tax information (O7)

**Bank**
- M2b.10 The bulk-payment format and import process (O8), transfer fees and screening requirements

**Owner decisions**
- M3a.26 O4: sign builds or not (if yes, an Apple Developer account)
- LG.9 O4 for every game (if yes, the Apple account and a Windows code-signing certificate)
- M3a.27 to M3a.35 O5: which engine the first game uses (M3a.35 also needs a machine with that engine)
- M2b.11 O9: releasing referral holds when the recruit never adds bank details
- M5.1 O11: the payout provider and its sandbox (also gated on volume)
- M5.2 The big-seller rates and thresholds (also gated on 60 days of data)

**Engines and game builds**
- M3b.A1 to M3b.A10 The second engine (O5), the game nearing playtest, a machine with the engine and the game's build
- M3b.B1 to M3b.B10 The third engine (O5), the game nearing playtest, a machine with the engine and the game's build
- LG.10 Each game's release-ready build, final name and price (O1), IGDB entry and launch date (O2)
- LG.11 Each game's system requirements and final name (O1)

**For the owners' attention, not blocking any task**
- Proposals P1 to P36 (§17.3) and the design proposals in design Appendix B are built as written. Signing one off later changes nothing; changing one means new work.
- The plan asks for a private repository before code lands (§1, §17.1). The tracker keeps every secret out of git whatever the repository's visibility.

---

## Deviations for owner sign-off

Implementation choices this tracker makes that the plan does not spell out. None changes a money, referral or privacy rule.

- Two extra packages: `packages/ui` for the design system (also design Appendix B 1) and `packages/testing` for the test-database harness.
- The ops-console shell is in §15 M0's scope. M0 builds its server side (passkeys, audit log, kill switches: M0.24a, M0.24b, M0.25); its pages move to M1a.10a and M1a.10b so they are built once, on the design system. Until then a founder changes a kill switch through the audited endpoint.
- The design brief's screen-reader pass (VoiceOver and NVDA) is a separate BLOCKED task, M2.40, because this container has neither.
- Tables beyond §4.1: `founder_queue_items` (the §14.2 queue), `account_sightings` (dashboard device and IP-hash sightings for the §13 self-purchase and referral checks), a rate-limit table (§3.10), stored raw events for Twitch, YouTube and Resend webhooks (§3.3), sale events for the overlay and badge (§9.7), stored Stripe balance transactions (§5.7) and hashed buyer email codes (P5).
- The overlay half of the launch-gate load test (2,000 overlays polling) runs in M4.5, because the overlay ships in M4, after the launch gate. If M4 ships after the first sale, that test must pass before the overlay goes live.
- AT-37 passes before launch through the shared sale-event schema and log redaction (M2.25); M4 runs it again once the overlay exists.
- The referral identity check (§12.3) is built in M2 (M2.22) rather than M2b, because AT-24 must pass before the first sale.
- The design brief's own plan changes (design Appendix B: badge opacity floor, overlay positions and Calm alerts, streamer-safe mode, the `!earn` wording and short form, the consonant-only user-code alphabet, a passkey re-check before batch approval and mark-paid, US English UI copy) are built into M1a.35, M1b.22, M1b.26, M3a.8, M3a.20, M3a.34, M4.3a, M4.3b, M4.4, M4.12, M2b.6 and M2b.8.
- A `founders` table (not in §4.1) lists the users who may act as founders in the definer functions (M0.14), so a void's confirming founder and the audit actor are checked rather than taken on the application's word. Only the owners add rows, through a privileged path (the console invite, M0.24a); the application can only read it.
- A later self-purchase match (§13, "a later match reverses the line") is posted as a new ledger group kind, `reattribution`, in the transaction that changes the order's attribution from `credited` to `self_purchase`: the commission moves to the publisher, the referral share to the platform, and the boost is reversed (M0.12).
- AES-256-GCM sealing (§7.4) uses Node's built-in `node:crypto` rather than libsodium: the same algorithm, with no native dependency and no need for the CPU's AES instructions that libsodium's AES-256-GCM requires (M0.18).
- Rate-limit numbers (§3.10 names the routes but no limits) are defaults in `ROUTE_LIMITS` (`@sp/config`): email-code send 10 per IP and 5 per address per 15 minutes; verify 30 and 10 per 15 minutes; notify-me 10 per IP per hour; `/activate` 20 and 20 per 15 minutes; device-code polling once per 5 seconds per device code (RFC 8628 `slow_down`); description-code checks 30 per IP and 10 per account per hour; checkout 20 per IP and 10 per account per hour; crash uploads 30 per IP per hour; visit logging 120 per IP per minute (M0.22).
- Session lifetimes (§3.4 names our own session table but no limits) are defaults in `SESSION_POLICIES` (`@sp/config`): buyer email-code and creator OAuth sessions end after 7 days idle or 30 days at most; founders' passkey sessions after 30 minutes idle or 12 hours at most. Ended sessions are deleted 30 days later (M0.24a).
- A `method` column on `sessions` (not in §4.1) records how each session was signed in, because the limits depend on it and console routes take passkey sessions only (M0.24a).
- The CSRF check uses the browser's `Sec-Fetch-Site` and `Origin` headers (the rule of Go's `http.CrossOriginProtection`, stricter in refusing a request with neither) plus SameSite=Lax cookies, rather than per-form tokens; it needs a new service setting, `PUBLIC_ORIGIN`. Because the session cookie is `__Host-` prefixed, `web` and `api` must be served on one origin by path routing for the api to see a session (M0.24a).
- Three console tables not in §4.1: `passkey_credentials`, `console_registration_links` (invite and recovery links) and `webauthn_challenges`. The console's sign-in routes live in `web` under `/console/api`, because plan 3.1 puts the ops console there (M0.24b).
- Console defaults (§3.9 sets no numbers): an invite or recovery link works once, within 24 hours; a WebAuthn challenge works once, within 5 minutes; passkeys require user verification; the passkey routes share a limit of 30 per IP per 15 minutes (`console.passkey` in `ROUTE_LIMITS`) (M0.24b).
- The status banner (§3.8, design 7.3) is a `status_banner` row in `runtime_switches` with three new columns (`message`, `level`, `link`), shown while on. The switch cache holds 5 seconds; a game with no `checkout:` switch counts as paused, so a game is added with its switch in one migration. The database refuses a switch change that is not a live founder's with an audit row and reason in the same transaction (M0.25).
- Resend bounces (§3.7 "write to suppressions at once"): Resend's `email.bounced` covers transient bounces too, so only a permanent bounce suppresses; transient and undetermined ones are kept without suppressing. Only bounce and complaint events are stored, and processed webhook events are deleted after 90 days. An unsubscribe may later become a bounce or complaint suppression (never the reverse). Webhook events live in one `provider_events` table for Resend, Twitch and YouTube (M0.27).
- Founder alerts (§3.8): the watchdog also watches Resend and YouTube webhook events, which use the same store as Twitch; a failed job stays an incident for 15 minutes after its last failure; connections are counted from `pg_stat_database`, which the application role can read (M0.28).
- The weekly dump (§3.9) carries a manifest of row counts taken in the dump's own snapshot, which the restore drill compares; it needs a `BACKUP_DATABASE_URL` (a direct connection with read access to every table) and `pg_dump` 16 in the worker's image (M0.29).
- App Platform defaults (§3.1, §3.6 set none): region Amsterdam (`ams`), `apps-s-1vcpu-1gb` instances, one of each component, a PgBouncer pool of 10 for web and api, and `PUBLIC_ORIGIN` bound to `${APP_URL}` until the domain exists. The owners' company identity and email senders are declared as secrets so the specs hold no placeholders (M0.30).
- A playtest send to leads still in the pre-engagement sequence is their E3 (M3a.25), so E3 goes out once, at the first playtest or at launch, whichever comes first (§11.2), and T31's limit of 3 holds.
