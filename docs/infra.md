# Infrastructure

DigitalOcean App Platform (plan 3.1, T64). Two apps, one per environment, described by
`infra/app-spec.staging.yaml` and `infra/app-spec.production.yaml`. `pnpm infra:check` checks both
against the rules below and prints the connection budget; CI runs it through its test.

## Components

| Component | Kind                          | Runs                                                                   | Health                                                     |
| --------- | ----------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------- |
| `web`     | service, port 3000            | `cd apps/web && exec ./node_modules/.bin/next start` (Next.js)         | `GET /healthz`                                             |
| `api`     | service, port 3001            | `node apps/api/dist/main.js` (Fastify)                                 | `GET /healthz`                                             |
| `worker`  | worker                        | `infra/worker.Dockerfile` (Node 22 and the PostgreSQL 16 client tools) | its heartbeat, read by the web app's `GET /healthz/worker` |
| `migrate` | job, `PRE_DEPLOY`             | `pnpm db:migrate`, as the migrate login                                | fails the deploy if a migration fails                      |
| `db`      | Managed PostgreSQL 16, pinned |                                                                        | automated backups and point-in-time restore                |

`web` and `api` start the server process itself (`exec`, or `node`), so the SIGTERM of a deploy
reaches it rather than a pnpm wrapper; `pnpm infra:check` enforces this. Each checks its settings,
database CA and keys at start-up and exits if one is missing or malformed.

People reach `web` and `api` on one origin: `/v1`, `/webhooks`, `/chat` and `/o` (the stream
overlay) go to `api` with their path kept, everything else to `web`. No page of the web app starts
with one of those four, since App Platform does not say whether its rule for `/o` takes `/orders` as
well; `pnpm infra:check` enforces it. The session cookie is host-only (`__Host-`), so the api sees a
session only this way. Staging deploys every push to `main`; production deploys only by hand (plan
3.8).
`PUBLIC_ORIGIN` is App Platform's `${APP_URL}`, which becomes the custom domain once it is added
(O12, M0.33).

## Database connections (plan 3.6)

`web` and `api` connect through a PgBouncer pool in transaction mode, named `apps`
(`${db.apps.DATABASE_URL}`), with prepared statements off in the code (`prepare: false`). The
worker connects directly (`${db.DATABASE_URL}`), because pg-boss needs LISTEN/NOTIFY and session
state.

Every connection verifies the server's certificate. The managed cluster's certificate is signed
by the cluster's own CA, which App Platform binds as `${db.CA_CERT}`; each component that connects
(`web`, `api`, `worker`, `migrate`) has it as `DATABASE_CA_CERT`, required on staging and
production, and `pnpm infra:check` enforces the binding. postgres.js and pg-boss verify against it
(`postgresSsl` and `pgConnection` in `@sp/db`), and `pg_dump` and `pg_restore` run with
`sslmode=verify-full` and the CA as `sslrootcert`. Without the CA (development, tests) the URL's
`sslmode` applies with libpq's meaning, in both drivers: node-postgres on its own reads
`sslmode=require` as verify-full, so pg-boss refused the managed URL before.

Create the pool on each cluster once:

```bash
doctl databases pool create <cluster-id> apps --db streamerpay --user streamerpay_app --mode transaction --size 10
```

The budget against the smallest plan's limit (1 GB: 25 connections, 3 reserved, 22 usable; M0.35
verifies the real figure). `pnpm infra:check` computes it from the pool sizes in the code:

| Connections  | What                                                                                                                                                                          |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 10           | The `apps` pool, shared by every `web` and `api` instance (each instance's own client keeps at most 5 client-side connections to PgBouncer, which cost no server connections) |
| 7            | Each worker instance: postgres.js 3 (two emails at a time hold one each while Resend answers, and one for all else) and pg-boss 4, direct                                     |
| 2            | The weekly dump (`BACKUP_DATABASE_URL`), direct, Sundays: the transaction holding the exported snapshot, and `pg_dump` reading it                                             |
| 1            | Migrations, during a deploy                                                                                                                                                   |
| 2            | Headroom: a founder at `psql`, or the restore drill                                                                                                                           |
| **22 of 22** | One worker instance. A second worker, or a bigger pool, needs a bigger plan                                                                                                   |

## Database logins

| Login                                        | Member of                                                     | Used by                                                  |
| -------------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------- |
| `streamerpay_app` (App Platform's `db_user`) | `sp_app`, with `ALTER ROLE streamerpay_app SET role = sp_app` | web, api, worker                                         |
| the migrate login                            | `sp_migrator`                                                 | the `migrate` job's `DATABASE_URL`                       |
| the backup login                             | `pg_read_all_data`, may create databases                      | the worker's `BACKUP_DATABASE_URL` (dump, restore drill) |

The migrate login cannot create roles, so a new database is first migrated with the admin login
(`doadmin`) from a trusted machine, and the logins are created after it; a later role migration is
applied the same way before its deploy (docs/db.md, "A new database, and later role migrations").
The `migrate` job refuses a pending role migration with a message naming it, before changing
anything, so such a deploy fails without a half-applied migration.

## Buckets (plan 3.1)

Private Spaces, each with access keys of its own, so that a key opens one bucket only.

| Bucket     | Holds                                                                       | Written by                                                       | Read by                                                                                                           |
| ---------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| backups    | The weekly dumps for 90 days, and what a restore must not undo (docs/db.md) | the worker (`BACKUPS_*`)                                         | the worker                                                                                                        |
| crash-logs | The logs that games send after a crash, for 90 days                         | the games, through links that the api signs (`CRASH_LOGS_*`)     | founders, in the console: the web app has a key that can only read (`CRASH_LOGS_*`). The worker deletes there     |
| builds     | Game builds and their signed manifests, under their hash                    | `release-cli`, on a founder's computer (`BUILDS_*`), nobody else | the worker, and players through links that web and api sign; all three have a key that can only read (`BUILDS_*`) |

- The builds bucket has two keys. No service ever gets the one that may write (docs/secrets.md, "Game builds"). The crash-logs bucket has three: the api's and the worker's may write (the worker deletes the logs of deleted accounts), the web app's may only read.
- **Turn versioning on for the builds bucket** (plan 6.5). Then a download link gives the very file that was checked, whatever somebody puts in its place later. Without it, the worker finds a file that was replaced within a minute or two, and nobody gets a link until the right one is back. Spaces has it through the API only, and it cannot be turned off again:

  ```sh
  aws s3api put-bucket-versioning --endpoint-url https://ams3.digitaloceanspaces.com \
    --bucket streamerpay-production-builds --versioning-configuration Status=Enabled
  ```

  Try it on staging first: a link has to work with its `versionId`, at the CDN hostname too, and the key that can only read has to be allowed to ask for a version.

- Give the builds bucket a lifecycle rule that aborts multipart uploads left unfinished for 7 days. `release-cli` clears away an upload that fails or is stopped, but not one whose computer lost power, and its parts cost money until they go.
- Put the rule in `infra/crash-logs-lifecycle.json` on the crash-logs bucket. It deletes each log 90 days after it came, as the Privacy Policy promises (16.6). Only the log of a deleted account goes earlier. Then read it back, and look again after 90 days that the oldest logs are gone:

  ```sh
  aws s3api put-bucket-lifecycle-configuration --endpoint-url https://ams3.digitaloceanspaces.com \
    --bucket streamerpay-production-crash-logs \
    --lifecycle-configuration file://infra/crash-logs-lifecycle.json
  aws s3api get-bucket-lifecycle-configuration --endpoint-url https://ams3.digitaloceanspaces.com \
    --bucket streamerpay-production-crash-logs
  ```

- Turn the CDN on for the builds bucket: download links name its CDN hostname (plan 3.6). The CDN only passes a signed request on to the bucket, so PROPOSED P34 is to name the bucket itself. Once the owners agree, set `BUILDS_AT_CDN` in `@sp/config` to false and turn the CDN off.

## Uptime checks (M0.36)

The uptime checks come through the public origin, so they use paths the ingress routes:

| Check  | URL               | Down when                                                                                      |
| ------ | ----------------- | ---------------------------------------------------------------------------------------------- |
| web    | `/healthz`        | the web app does not answer 200                                                                |
| api    | `/v1/healthz`     | the api does not answer 200 (its `/healthz` is reachable only by App Platform's health check)  |
| worker | `/healthz/worker` | 503: the last heartbeat is 3 minutes old or more, there is none, or the database is unreadable |

The worker serves no HTTP; its heartbeat job writes `worker_heartbeats` every minute and the web
app reads it, reusing one answer for 5 seconds. The alerts watchdog runs in the worker, so only
this check can report the worker itself down.

## Secrets

Every secret is declared in the spec as `type: SECRET` with no value, and set once in the App
Platform console, where it is stored encrypted; `pnpm infra:check` refuses a secret value in the
file, a credential in any plain value, and any setting it does not know to be plain. The values
and what each one is: docs/secrets.md. The owners' company identity and senders are declared as
secrets too, so that no placeholder sits in the file.

## Not verified here

- The worker image (`infra/worker.Dockerfile`) could not be built in this environment: the build
  cannot reach Docker Hub reliably or the Debian and PostgreSQL apt repositories. The first staging
  deploy (M0.33) builds it.
- The pool binding syntax (`${db.apps.DATABASE_URL}`), the trusted client-IP header
  (`do-connecting-ip`) and the connection limit are checked on staging (M0.33, M0.35).
- That what stands in front of the apps at DigitalOcean adds no cookie of its own, such as
  Cloudflare's `__cf_bm`. The Cookie Notice (3.1) lists every cookie that comes from us, and our
  tests see only our own servers. Check it on staging and again on the final domain (M0.33, M0.34):
  `curl -sI https://<the site>/ | grep -i '^set-cookie'` has to print nothing. If it does, it is
  turned off there, or the notice names it before sign-ups open.
