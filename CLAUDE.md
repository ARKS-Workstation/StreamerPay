# StreamerPay

A storefront where streamers earn commission on the game sales their code brings in, starting with three games owned by the founding group.

- **Plan (source of truth):** `docs/build-plan.md`. Section 2 lists every term and where it came from. Section 15 lists the milestones. Section 16 lists the acceptance tests.
- **Design system:** `docs/design.md`. Minimal Swedish design, with micro-animations. Professional, but made by gamers for gamers.
- **Work tracker:** `docs/PROGRESS.md`. One task per session, in file order.

## How to work

1. Take the first task in `docs/PROGRESS.md` that is not ticked and not marked BLOCKED.
2. Build it completely: no stubs, no TODOs standing in for logic, no mock data in production code paths.
3. Write its tests and run them. Run the task's "Done when" checks and the matching acceptance tests from plan section 16.
4. `pnpm typecheck`, `pnpm lint` and `pnpm test` must pass before a task counts as done.
5. Commit the task as one commit, then push it to `claude/wonderful-gates-mzp4sc`.
6. Tick the task in `docs/PROGRESS.md`, with one line on how it was verified.
7. If a task needs something only the owners can provide (an account, a key, a decision), mark it `BLOCKED: <exactly what is needed>`, list it under "Blocked on the owners", and move on to the next task.

Terms whose source in plan section 2 is "Owners" or "Owners' concept doc" never change without the owners. Implement "Proposed" defaults as written, and record any deviation in `docs/PROGRESS.md` for owner sign-off.

## Money rules (never break these)

- **Integer cents only.** Store amounts as `bigint`; no floating point anywhere money is touched.
- **The base.** N = amount charged - sales tax - actual Stripe fee. Corporate tax and founders' time are never deducted.
- **The split.**
  - Streamer 30%.
  - The platform gets 5%, unless the streamer was referred; then the referrer gets that 5% instead. Strictly one level.
  - The publisher gets the remainder.
  - Each share except the publisher's is rounded half-up.
- **Launch boost.** A streamer's first 5 cleared sales, each from a different buyer, pay 50%. It is posted as a top-up when the sale clears (plan 5.3).
- **The ledger is append-only.** A correction is a new reversal line that points at the line it corrects. Every post has an idempotency key.
- **Company costs.** The company absorbs unreturned card fees, dispute fees, and referral shares that are reversed after being paid. These never touch a streamer's balance.

## Privacy rules

- Streamer-facing views, the OBS overlay and the in-game badge never show a buyer's email, name, country, or the price paid.
- The overlay and badge never show earnings either.
- Referrers see only their combined referral total.
- Store only events about our own games. IP addresses and bank details are kept only as keyed hashes or encrypted fields (plan section 4).

## Stack (plan 3.4)

TypeScript monorepo (pnpm workspaces + Turborepo):

| Folder                                                        | Contents                                |
| ------------------------------------------------------------- | --------------------------------------- |
| `apps/web`                                                    | Next.js                                 |
| `apps/api`                                                    | Fastify + TypeBox                       |
| `apps/worker`                                                 | pg-boss                                 |
| `packages/db`                                                 | Drizzle + reviewed SQL migrations       |
| `packages/ledger`                                             | Pure allocation functions               |
| `packages/domain`                                             | Business rules                          |
| `packages/integrations`                                       | Clients for outside services            |
| `packages/emails`                                             | React Email templates                   |
| `packages/api-contract`                                       | Game API contract                       |
| `packages/config`                                             | Terms from plan section 2               |
| `sdks/unity`, `sdks/unreal`, `sdks/godot`, `sdks/conformance` | Engine SDKs and their shared test suite |
| `tools/release-cli`                                           | Release signing and upload              |

## Local environment

- **PostgreSQL 16:** binaries are in `/usr/lib/postgresql/16/bin`. Tests start their own throwaway cluster; do not rely on a system service.
- **Game engines:** no Unity, Unreal or Godot editor here. Write SDK code and test what can be tested; mark engine-side verification BLOCKED.
- **Outside services:** Stripe, Twitch, Google, Resend and the Claude API run against test mode, recorded fixtures or mocks unless keys are provided through environment variables.
- **Secrets:** never commit any. `.env*` files are gitignored.
- **Claude API:** model `claude-opus-5-5` through the official Anthropic SDK, with structured outputs. Numbers in drafted messages come only from ledger template slots.

## Commands

Run from the repository root:

| Command                                      | What it does                                                                                                                            |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`             | Install every workspace's dependencies from the lockfile                                                                                |
| `pnpm dev`                                   | Run all apps in watch mode (web on 3000, api on 3001)                                                                                   |
| `pnpm build`                                 | Build every app through Turborepo                                                                                                       |
| `pnpm test`                                  | Run every test once with Vitest (one shared run, each workspace is a project)                                                           |
| `pnpm typecheck`                             | Type-check every workspace (`tsc --noEmit`; web runs `next typegen` first)                                                              |
| `pnpm lint`                                  | Lint every workspace with the shared ESLint config, and stylesheets (stylelint)                                                         |
| `pnpm format` / `pnpm format:check`          | Write or check Prettier formatting                                                                                                      |
| `pnpm --filter @sp/ui tokens`                | Regenerate the token outputs from `packages/ui/tokens.ts` (`--check`: stale?)                                                           |
| `pnpm db:migrate`                            | Apply database migrations (added by task M0.8)                                                                                          |
| `pnpm api:contract`                          | Write the game API's OpenAPI file (`pnpm api:contract:check`: stale?)                                                                   |
| `pnpm conformance:vectors`                   | Rewrite the signed test vectors the engine SDKs share                                                                                   |
| `pnpm release-cli keys generate`             | Make the signing keys, in the key ceremony (`docs/key-ceremony.md`)                                                                     |
| `pnpm console:invite <email>`                | Make an account a founder and print its one-time passkey link (M0.24b)                                                                  |
| `pnpm leads:import <file> --dry-run`         | Check a lead CSV and report every row; `--commit` imports the new leads (M1a.11)                                                        |
| `pnpm leads:import-replies <file> --dry-run` | Read channel links out of old replies and report every message; `--commit` fills them in (M1b.10)                                       |
| `pnpm eval:replies`                          | Score how the model sorts replies against the labelled set (`--mock`: recorded answers, `--from-db`: with the founders' labels) (M1b.8) |
| `pnpm --filter @sp/web check:performance`    | Lighthouse on the public pages of a finished `pnpm build` (M1a.38)                                                                      |

Run one workspace's script with `pnpm --filter @sp/<name> <script>`, for example `pnpm --filter @sp/api dev`.

## Copy

- The pitch is always "30% of each sale after sales tax and card fees", never "30% of the price".
- No income claims.
- Follow the voice rules in `docs/design.md`.
