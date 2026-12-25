# Secrets, keys and service settings

## Service settings

Every service reads these (`serviceEnvironmentSchema` in `@sp/config`); one with a database also reads `DATABASE_URL` and `DATABASE_CA_CERT` (`baseEnvironmentSchema`). A missing or malformed value stops the service at start-up, naming the variable but never echoing its value (an empty value counts as unset, so a declared secret not yet filled in, such as `SENTRY_DSN`, leaves its feature off); the web app checks at start-up too (its instrumentation), keys included.

| Variable               | Meaning                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`              | `development`, `test`, `staging` or `production`.                                                                                                                                                                                                                                                                                                                       |
| `LOG_LEVEL`            | pino level; `info` by default.                                                                                                                                                                                                                                                                                                                                          |
| `SENTRY_DSN`           | Sentry starts only when this is set (plan 3.8). It collects no user info, cookies, headers, bodies or query strings, and `/o` and `/join` tokens are removed from URLs.                                                                                                                                                                                                 |
| `TRUSTED_PROXY_HEADER` | The header App Platform's proxy sets to the client's address (plan 3.6 says to verify the exact name on staging, M0.35). Unset, no client IP is read at all. A list takes its last entry.                                                                                                                                                                               |
| `DATABASE_CA_CERT`     | The managed cluster's CA certificate (PEM), bound from App Platform's `${db.CA_CERT}`: every database connection, `pg_dump` and `pg_restore` included, verifies the server against it (docs/infra.md). Required on staging and production. Not a secret, but never written into a spec.                                                                                 |
| `PUBLIC_ORIGIN`        | The site's origin as people reach it, such as `https://streamerpay.com`, with no path or trailing slash. The only origin a state-changing request may come from (the CSRF check), and the base of links in emails. Required and `https` on staging and production; development and test fall back to `http://localhost:3000`.                                           |
| `ASSETS_ORIGIN`        | Web, and the worker for the game's picture in a receipt: the public `assets` bucket's CDN address (plan 3.1), such as `https://assets.streamerpay.com`, with no path or trailing slash. `https` on staging and production; set with the bucket (M0.33). Unset, game pages draw placeholders. Its CORS rule must let `PUBLIC_ORIGIN` read it, for trailers and captions. |
| `FOUNDER_CALL_URL`     | Web: the page where a creator books a call with a founder (plan 9.1, P35), such as one of a scheduling service, `https` only. The dashboard offers it to creators with many followers or viewers. Unset, nobody is offered a call. Not a secret; the owners provide it.                                                                                                 |
| `OUR_HOSTS`            | More hosts of ours besides `PUBLIC_ORIGIN`'s, separated by commas, such as `streamerpay.gg`; their subdomains are ours too. A link to one counts as ours, under a video and in an email (`ourHosts` in `@sp/config`). Unset while we have one domain; then set in every service. Not a secret: a plain value in the specs.                                              |

Keys live only in App Platform's encrypted environment variables (plan 3.6), never in the database or the repository. `loadKeyrings()` in `@sp/domain` reads them; an error names the variable, never its value, and a keyring prints as `[Keyring versions 2,1]`, so it cannot leak through a log line.

## Provider secrets

Each is read only from the environment by the integration that needs it, and redacted from logs by name and by value.

- `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`: creator sign-in with Twitch (`twitchSignIn` in `@sp/integrations`, plan 9.1), from the owners' Twitch developer application (M1a.43), whose OAuth redirect URL is `${PUBLIC_ORIGIN}/auth/twitch/callback`. Set together; required in production. Unset elsewhere, the Twitch button returns to `/join` saying sign-in is not available. The same application asks Twitch and IGDB for games on `/console/games` (`gameLookup`, plan 10.1); without it the page takes the IDs by hand. `TWITCH_ID_ORIGIN`, `TWITCH_API_ORIGIN` and `IGDB_API_ORIGIN` point them at a stand-in for Twitch (the UI checks' `e2e/support/mock-twitch.ts`), and `TWITCH_PLAYER_ORIGIN` does the same for the player on `/c/<handle>` (plan 9.9), which needs no key; all four are refused in production.
- `TWITCH_EVENTSUB_SECRET`: what Twitch signs EventSub's messages to `POST /webhooks/twitch` with (`verifyEventSub`, plan 10.1). We choose it: 32 to 100 printable characters, for example `openssl rand -hex 32`. The api and the worker must have the same value; both need it in production. The api serves the route only when it is set. The worker watches channels only with it, the Twitch application above and an `https` `PUBLIC_ORIGIN` on port 443, and its log says what is missing otherwise. After a change the worker makes every subscription again within minutes. Staging needs its own Twitch application, because Twitch keeps one subscription per channel and type for each application.
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`: creator sign-in with Google (`googleSignIn` in `@sp/integrations`, plan 9.1), from the owners' Google Cloud OAuth client of type "Web application" (M1a.43), whose authorized redirect URI is `${PUBLIC_ORIGIN}/auth/google/callback`. The rules are Twitch's: set together, required in production, and unset elsewhere the button says so. `GOOGLE_AUTH_ORIGIN` and `GOOGLE_TOKEN_ORIGIN` point sign-in at the UI checks' stand-in (`e2e/support/mock-google.ts`) and are refused in production.
- `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`: the invisible bot check on the notify-me form (plan 3.10), from a Turnstile widget in invisible mode for the site's hostname in the owners' Cloudflare account. The site key goes into the page; the secret is only our server's (`verifyTurnstile` in `@sp/integrations`). Set together, and never one for the other; required in production, where Cloudflare's published test keys are refused. Unset elsewhere, the form says that sign-ups are not open yet, and the check throws rather than passing. `TURNSTILE_ORIGIN` points both at a stand-in for Cloudflare (the UI checks' `e2e/support/mock-turnstile.ts`) and is refused in production. Cloudflare's test secrets are in `TURNSTILE_TEST_SECRETS`; `TURNSTILE_LIVE_TEST=1 pnpm test` runs a test against them. Cloudflare lets a site use invisible mode only if its privacy policy refers to the [Turnstile Privacy Addendum](https://www.cloudflare.com/turnstile-privacy-policy/).
- `YOUTUBE_API_KEY`: the YouTube channel check and the worker's monitoring (`youTubeApi` in `@sp/integrations`, plan 9.1, 10.2): public data only, from the same Google Cloud project with the YouTube Data API v3 enabled, restricted to that API (M1a.43). Secret: it spends the project's daily quota, which every call is counted against (docs/db.md, YouTube's quota).
- `YOUTUBE_WEBSUB_SECRET`: what YouTube's WebSub hub signs its notices to `POST /webhooks/youtube/<id>` with (`verifyWebSub`, plan 10.2). We choose it, as Twitch's: 32 to 100 printable characters, for example `openssl rand -hex 32`, the same on the api and the worker, and needed by both in production. The api serves the route only when it is set. The worker watches channels only with it and an `https` `PUBLIC_ORIGIN`, and its log says what is missing otherwise. After a change the worker asks for every subscription again within minutes; a notice signed with the old value is refused, and the hub sends it again.

- `RESEND_WEBHOOK_SECRET`: the Svix signing secret (`whsec_...`) of Resend's webhook, which `POST /webhooks/resend` checks (`verifySvix`). The api serves that route only when it is set, and staging and production refuse to start without it.
- `RESEND_API_KEY`: sending email through Resend (`resendTransport`). Without it, development and tests use the in-memory transport, and staging and production refuse to start (`emailTransportFor`).
- `STRIPE_SECRET_KEY`: payments (`stripeClient` in `@sp/integrations/stripe`, plan 3.3, 6.1), from the owners' Stripe account (M2.0). The web app opens payment pages with it and sends the refund that a buyer takes in their library, and the worker asks Stripe how a payment stands, so both have the same key. A secret key (`sk_`) or, better, a restricted one (`rk_`) that may write Checkout Sessions, Refunds and Disputes, and read PaymentIntents, Charges, Balance Transactions, Early Fraud Warnings and Webhook Endpoints. Optional everywhere: without it the store says that it is not open yet. Production takes a live key only, and every other environment refuses one (`stripeEnvironmentSchema`), so a try-out never charges a card and a test payment never gives a game away. `STRIPE_API_ORIGIN` points the client at the stand-in for Stripe (`StripeStandIn` in `@sp/integrations/fixtures`), and is refused in production.
- `STRIPE_WEBHOOK_SECRET`: the signing secret (`whsec_...`) of our endpoint at Stripe, which `POST /webhooks/stripe` on the api checks (`readStripeWebhook`). The api serves that route only when it is set. At Stripe, the endpoint is `${PUBLIC_ORIGIN}/webhooks/stripe` with the event types of `STRIPE_EVENTS`; every hour the worker checks that it is still there, switched on and asking for them all, and tells the founders if not (`stripe-endpoint-check`).
- `ANTHROPIC_API_KEY`: sorting replies with the Claude API (`claudeClient` in `@sp/integrations`, plan 11.3), from the owners' Claude Console organization (`claudeEnvironmentSchema`). The worker reads it, and the web app for two things: the old replies that a founder uploads in the console (plan 11.1), and the AI assistant on the help pages (14.1). It is optional everywhere: without it, every reply that a person wrote waits for a founder, requests to stop are still followed, the upload looks for links only, and the help pages offer the support form in place of the assistant. The client fixes its own log level, so no other variable can print what people write. `ANTHROPIC_API_ORIGIN` points the web app at the UI checks' stand-in; staging and production refuse to start with it, so it cannot send what people write to another server.

## Licence signing key

`LICENCE_SIGNING_KEY` (api only): the private key that signs licence tokens (plan 8.3, `loadLicenceKeys` in `@sp/domain/game`), as `<key ID>:<base64 of the PKCS#8 key>`. It comes from the key ceremony (docs/key-ceremony.md), which also has the steps to rotate it. Redacted from logs by name and by value.

- Without it the api starts, and serves everything but the game API (`/v1/game`), with a warning in its log.
- Staging and production refuse to start with a key that is not the current or the next licence key of `packages/config/signing-keys.json`, since no game would accept its tokens, or with a published test key.
- Both use the same key. Their tokens differ in `iss` (`streamerpay` on production, `streamerpay-staging` on staging), so neither accepts the other's.
- Development can use the test key that `sdks/conformance` publishes. Everyone has it, so its tokens are good for nothing else:

  ```bash
  export LICENCE_SIGNING_KEY="$(node -e '
    const { keys } = require("./sdks/conformance/vectors/TEST-keys.json");
    const { kid, jwk } = keys.find((key) => key.kid === "TEST-licence-current");
    const key = require("node:crypto").createPrivateKey({ key: jwk, format: "jwk" });
    console.log(kid + ":" + key.export({ type: "pkcs8", format: "der" }).toString("base64"));
  ')"
  ```

## Email settings

Every service that sends email reads these (`emailEnvironmentSchema` in `@sp/config`, plan 3.7), the worker included (founder alerts are email). The owners provide them with the email domain (M0.37).

| Variable                   | Meaning                                                                                                              |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `COMPANY_LEGAL_NAME`       | The company's legal name, in every email footer (see "Company settings").                                            |
| `COMPANY_POSTAL_ADDRESS`   | Its postal address on one line, in every email footer: commercial mail must carry it.                                |
| `COMPANY_CONTACT_EMAIL`    | Where a buyer can write; receipts print it for those who may withdraw from the order.                                |
| `EMAIL_FROM_TRANSACTIONAL` | The sender for sign-in codes, receipts, payout and service messages, such as `StreamerPay <hello@mail.example.com>`. |
| `EMAIL_FROM_LEAD`          | The sender for lead and launch mail, on a different subdomain from the transactional one (enforced).                 |

The mailer (`createMailer` in `@sp/integrations`) sends each stream from its sender, with an idempotency key per message (Resend sends a key once within 24 hours, so a retried job never sends twice). Commercial mail (all lead mail, and launch mail to buyers) must carry the postal address and the unsubscribe link in both its HTML and text parts, and gets `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058); the mailer refuses it otherwise. Nothing is sent to an address suppressed for a bounce, a complaint or by a founder; an unsubscribe stops commercial mail, while transactional messages such as receipts still arrive. The base layout is `BaseLayout` in `@sp/emails`, rendered to HTML and text with `renderEmail`.

## Company settings

Who runs the site: the footer, `/about`, `/contact` and the legal texts in `content/legal/` (`siteCompanyEnvironmentSchema` in `@sp/config`, plan 17.2). The owners provide them (M1a.41). None is secret, but they are not written in this public repository. In production neither web nor the worker starts while one of them is still a placeholder, such as "Example AB" or an address at `example.com`.

| Variable                      | Meaning                                                                                  |
| ----------------------------- | ---------------------------------------------------------------------------------------- |
| `COMPANY_LEGAL_NAME`          | The legal name. Web and the worker need it to start.                                     |
| `COMPANY_POSTAL_ADDRESS`      | The postal address, on one line. Web and the worker need it to start.                    |
| `COMPANY_CONTACT_EMAIL`       | Where anyone can write to the company. Web and the worker need it to start.              |
| `COMPANY_PRIVACY_EMAIL`       | For questions about personal data. Until it is set, the texts give the contact email.    |
| `COMPANY_COUNTRY`             | The country the company is registered in.                                                |
| `COMPANY_REGISTRATION_NUMBER` | The company registration number.                                                         |
| `COMPANY_VAT_ID`              | The VAT or tax number.                                                                   |
| `COMPANY_GOVERNING_LAW`       | Whose law the terms follow, as the texts write it. The owners' lawyer decides (M1a.44).  |
| `COMPANY_COURTS`              | Which courts hear a dispute, as the texts write it. The owners' lawyer decides (M1a.44). |

A legal text marked `status: draft` shows a marked blank for a setting that is missing. A text marked `status: final` must have every setting it uses, or production refuses to start.

## Backups

The worker and the backup commands read these (`backupEnvironmentSchema` in `@sp/config`, plan 3.9). Staging and production need `BACKUP_DATABASE_URL` and the backups bucket; the worker refuses to start without them there.

| Variable                                                        | Meaning                                                                                                                               |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `BACKUP_DATABASE_URL`                                           | A direct connection (not the pool) whose role can read every table and create databases, for `pg_dump` and the restore drill. Secret. |
| `SPACES_ENDPOINT`, `SPACES_REGION`                              | The Spaces endpoint (`https://<region>.digitaloceanspaces.com`) and the SDK region (`us-east-1` by default).                          |
| `BACKUPS_BUCKET`, `BACKUPS_ACCESS_KEY_ID`, `BACKUPS_SECRET_KEY` | The private backups bucket and its own access key, separate from the other buckets' (3.9). The secret is redacted from logs.          |
| `LOCAL_STORAGE_DIR`                                             | Development and tests only: a directory standing in for the buckets.                                                                  |
| `PG_BIN_DIR`                                                    | Where `pg_dump` and `pg_restore` 16 are, if not on `PATH`.                                                                            |
| `DATABASE_CA_CERT`                                              | Read by the dump and the drill too, which verify the server with `sslmode=verify-full`.                                               |

## Game builds

`release-cli publish`, `renew` and `rollback` read these on the computer that uploads a build (`releaseToolEnvironmentSchema` in `@sp/config`, plan 8.4; docs/key-ceremony.md, "Publishing a build"). Keep them in a password manager and set them only for the command.

| Variable                                    | Meaning                                                                                                                                                               |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_ORIGIN`                             | The site whose console registers the release. https, unless it runs on this computer.                                                                                 |
| `SPACES_ENDPOINT`, `SPACES_REGION`          | As for backups. Uploads go straight to Spaces, never through its CDN.                                                                                                 |
| `BUILDS_BUCKET`                             | The private bucket with the builds and their signed manifests (3.1).                                                                                                  |
| `BUILDS_ACCESS_KEY_ID`, `BUILDS_SECRET_KEY` | A key that may read, list and write that bucket. It is on this computer only, so nobody who gets into a server can replace a build. The secret is redacted from logs. |
| `LOCAL_STORAGE_DIR`                         | Development and tests only, with a site on this computer: a directory standing in for the bucket.                                                                     |

The worker reads the same bucket to check each stored build, and web and api sign download links for it (`buildsEnvironmentSchema`, plan 6.5, 8.4). They take `SPACES_ENDPOINT`, `BUILDS_BUCKET` and another key **that can only read**, the same one for all three. Until it is set, no release can be published or downloaded; the worker and the api say so when they start. Never give a server the key above.

The command signs in to the console with a release token, which is not a setting: a founder makes one under Account after signing in with a passkey, and types it when asked. It works for 8 hours (`RELEASE_TOKEN_HOURS`), can list and register releases and nothing else, and is stored as a hash. Making another, signing out everywhere or revoking a passkey ends it.

## Crash logs

The api reads these (`crashLogsEnvironmentSchema` in `@sp/config`, plan 8.2) to sign the links through which games send their logs. Until there is a key, a game that has a log gets an error and keeps it, for up to 30 days. The api says so when it starts.

The web app reads them too, to show a founder the logs that go with a message to support (plan 14.1). Give it **another key, that can only read** this bucket. Until it is set, the founder sees when a game crashed and not its log.

The worker deletes the logs of deleted accounts, which the Privacy Policy promises within 30 days (23.1). It needs **a key that may write** to this bucket, since that is what allows deleting. Until it is set, those logs stay until the bucket's rule deletes them, and the worker says so when it starts.

| Variable                                            | Meaning                                                                                                                                           |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SPACES_ENDPOINT`, `SPACES_REGION`                  | As for backups.                                                                                                                                   |
| `CRASH_LOGS_BUCKET`                                 | The private bucket for the logs (3.1). Its rule deletes each one after 90 days (docs/infra.md).                                                   |
| `CRASH_LOGS_ACCESS_KEY_ID`, `CRASH_LOGS_SECRET_KEY` | A key that opens that bucket and no other: the api's and the worker's may write to it, the web app's only read. The secret is redacted from logs. |
| `LOCAL_STORAGE_DIR`                                 | Development and tests only: a directory standing in for the bucket.                                                                               |

## Keyed hashes and sealing

| Variable            | Holds                                                                                                                             | Key size       | Rotation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IP_HASH_KEYS`      | HMAC-SHA-256 keys for IP-address hashes (`visits`, `notify_signups`, sightings)                                                   | 32 to 64 bytes | Monthly (10.6). Drop a version only once the version after it has been current for 35 days, so the 30-day comparisons in plan 13 always match across a rotation (AT-26); for a few days after each rotation that means three versions.                                                                                                                                                                                                                                                                                 |
| `ACCOUNT_HASH_KEYS` | HMAC-SHA-256 keys for bank-account hashes (`payout_profiles.account_hmac`) and for the addresses of leads who left (`left_leads`) | 32 to 64 bytes | Rarely. Keep every version still stored, since duplicate and identity checks compare against all profiles. The referral check has only the hashes: two streamers whose accounts were hashed under different versions cannot be compared, and the inviter's shares wait until both have one under the same version (12.3).                                                                                                                                                                                              |
| `SEALING_KEYS`      | AES-256-GCM keys for bank details, reply bodies and unsubscribe links; the stream overlays’ addresses and tickets                 | 32 bytes       | When needed. Keep every version still used by a stored row; re-seal old rows before dropping a version. Unsubscribe links in sent mail carry the version that sealed them and stop working when it is dropped (the page then asks for a newer email's link), so keep a version for as long as its mail is likely to be read. The addresses of the stream overlays come from it too: without the version that made one, the overlay works on, but its streamer cannot copy the address again and has to make a new one. |

Each value is a comma-separated list of `<version>:<base64 key>` entries. The highest version is current: new hashes and sealed values use it, and each row stores its key version next to the hash or ciphertext.

- **Hashes.** `hashIp()` and `hashAccount()` canonicalize first and separate the two purposes, so they never share a hash. An IPv4-mapped IPv6 address hashes as IPv4, and any other IPv6 address by its first 64 bits, which stand for a whole home. A bank account is an IBAN (electronic form, the paper "IBAN " prefix dropped, the mod-97 check required) or a domestic number with its country and bank identifier, since a domestic number is unique only within its bank. Keys must be random: an all-zero or repeating key is refused. `ipHashCandidates()` gives the hash under every kept version, for matching rows written under last month's key.
- **Sealing.** `seal()` writes `nonce (12 bytes) || ciphertext || tag (16 bytes)` and binds a context string (for example `bank_details:<creator id>:<version>` or `reply:<id>`) as associated data, so a ciphertext copied to another row does not open. `open()` fails on any tampering. The answers that the game API keeps for repeated requests are sealed the same way and deleted after a day, so they never hold a version back for longer.

To rotate, generate a key and put the new entry first:

```bash
node -e "console.log('2:' + require('node:crypto').randomBytes(32).toString('base64'))"
```

`IP_HASH_KEYS=2:<new>,1:<old>`. Next month, `3:<newer>,2:<new>,1:<old>`, and version 1 is dropped once version 2 has been current for 35 days.

## Logs

`createLogger()` in `@sp/domain` is pino with two layers. `LOG_REDACT_PATHS` removes the secret variables (`SECRET_ENV_NAMES`: the keyrings, `DATABASE_URL`, `LICENCE_SIGNING_KEY` and the provider secrets) at the usual paths, credential fields (`key`, `keys`, `secret`, `password`, `token`, `apiKey`), and authorization, cookie, set-cookie and API-key headers in either casing. Then every written line is scrubbed by value (`secretScrubber`): keyring entries, credentials in URLs, fields named like secrets, and the literal values of the secret variables set in the process, however deep they sit, in arrays or on errors.
