# ADR 0001: The stack

- **Status:** Proposed (plan P1), built on since M0; the owners may still object.
- **Date:** 8 December 2026
- **Plan:** §3.4 (stack), §3.5 (repository layout), §3.6 (database, storage, secrets)

## Context

One small team builds a storefront, a creator dashboard, an ops console, a game API, background
jobs and engine SDKs, with money rules that must hold under every failure. The plan (§3.4)
proposes one language and one database for all of it, so that the ledger rules are written once
and enforced by the database itself.

## Decision

| Layer            | Choice                                                                                                                        | Why                                                                                          |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Language         | TypeScript (strict) on Node.js 22 LTS                                                                                         | One language for web, API, workers and the shared ledger code                                |
| Monorepo         | pnpm workspaces and Turborepo                                                                                                 | Shared packages, cached builds, one CI pipeline                                              |
| Web              | Next.js (App Router)                                                                                                          | Fast server-rendered game and `/c` pages; the same app serves the dashboard and the console  |
| API              | Fastify with TypeBox schemas                                                                                                  | Validates every request; generates the OpenAPI file the SDKs are built against               |
| Database         | PostgreSQL 16, Drizzle for typed queries, plain reviewed SQL migrations                                                       | Constraints, triggers and definer functions live in SQL, where the ledger rules are enforced |
| Database driver  | postgres.js (`prepare: false` through the pool)                                                                               | Small, fast, tagged-template parameters                                                      |
| Job queue        | pg-boss on the same database                                                                                                  | Retries, cron and singletons with no extra service                                           |
| Live updates     | Short HTTPS polling                                                                                                           | Works in an OBS browser source; App Platform cuts long requests                              |
| Auth             | Our own session table; Arctic for OAuth; email one-time codes for buyers; passkeys for the console (`@simplewebauthn/server`) | Small and auditable; no identity vendor holds our users                                      |
| Email            | Resend, React Email templates                                                                                                 | Templates in code, with typed slots for ledger numbers                                       |
| Storage          | DigitalOcean Spaces through the S3 API (AWS SDK v3)                                                                           | One client for buckets and presigned URLs                                                    |
| AI               | `@anthropic-ai/sdk` with structured outputs                                                                                   | Replies validated against a schema                                                           |
| Tests            | Vitest against a real PostgreSQL, fast-check, Playwright                                                                      | Ledger rules tested against the real constraints                                             |
| Logs and errors  | pino, Sentry                                                                                                                  | Structured logs with redaction; errors with request IDs                                      |
| Abuse protection | One Postgres-backed rate limiter; Cloudflare Turnstile                                                                        | Shared counts across instances                                                               |
| Hosting          | DigitalOcean App Platform and Managed PostgreSQL (T64)                                                                        | The owners' choice                                                                           |

Choices made while building M0, inside this decision:

- Sealing (AES-256-GCM) uses Node's `node:crypto`, not libsodium: the same algorithm with no
  native dependency (docs/PROGRESS.md, deviations).
- Svix webhook signatures (Resend) are checked with our own 40 lines against the Svix library's
  reference vector, rather than with the library and its dependencies.
- The api and worker ship as single bundles (tsup) with the workspace packages inside.

## Consequences

- Every rule the database can express is in SQL migrations, reviewed and covered by tests that
  run as the application role; the snapshot test catches drift.
- One Postgres carries data and jobs, so the connection budget matters on small plans
  (docs/infra.md).
- The SDKs (Unity, Unreal, Godot) are the only non-TypeScript code, held to the shared
  conformance suite.

## Alternatives considered

- **A separate queue service (Redis, SQS):** another service to run and pay for, and jobs could
  not share a transaction with the data they change.
- **An identity vendor (Auth0, Clerk):** faster at first, but it holds every user and costs per
  user; buyers need only email codes, and founders passkeys.
- **Prisma:** hides the SQL the ledger rules need to live in.
