# Secrets, keys and service settings

## Service settings

Every service reads these (`serviceEnvironmentSchema` in `@sp/config`); one with a database also reads `DATABASE_URL`. A missing or malformed value stops the service at start-up, naming the variable but never echoing its value.

| Variable               | Meaning                                                                                                                                                                                                                                                                                                                       |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`              | `development`, `test`, `staging` or `production`.                                                                                                                                                                                                                                                                             |
| `LOG_LEVEL`            | pino level; `info` by default.                                                                                                                                                                                                                                                                                                |
| `SENTRY_DSN`           | Sentry starts only when this is set (plan 3.8). It collects no user info, cookies, headers, bodies or query strings, and `/o` and `/join` tokens are removed from URLs.                                                                                                                                                       |
| `TRUSTED_PROXY_HEADER` | The header App Platform's proxy sets to the client's address (plan 3.6 says to verify the exact name on staging, M0.35). Unset, no client IP is read at all. A list takes its last entry.                                                                                                                                     |
| `PUBLIC_ORIGIN`        | The site's origin as people reach it, such as `https://streamerpay.com`, with no path or trailing slash. The only origin a state-changing request may come from (the CSRF check), and the base of links in emails. Required and `https` on staging and production; development and test fall back to `http://localhost:3000`. |

Keys live only in App Platform's encrypted environment variables (plan 3.6), never in the database or the repository. `loadKeyrings()` in `@sp/domain` reads them; an error names the variable, never its value, and a keyring prints as `[Keyring versions 2,1]`, so it cannot leak through a log line.

## Provider secrets

Each is read only from the environment by the integration that needs it, and redacted from logs by name and by value.

- `TURNSTILE_SECRET_KEY`: the server-side Turnstile check (`verifyTurnstile` in `@sp/integrations`, plan 3.10). Missing, the check throws rather than passing. Cloudflare's published test secrets are in `TURNSTILE_TEST_SECRETS`; `TURNSTILE_LIVE_TEST=1 pnpm test` runs a test against them.

## Keyed hashes and sealing

| Variable            | Holds                                                                           | Key size       | Rotation                                                                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IP_HASH_KEYS`      | HMAC-SHA-256 keys for IP-address hashes (`visits`, `notify_signups`, sightings) | 32 to 64 bytes | Monthly (10.6). Drop a version only once the version after it has been current for 35 days, so the 30-day comparisons in plan 13 always match across a rotation (AT-26); for a few days after each rotation that means three versions. |
| `ACCOUNT_HASH_KEYS` | HMAC-SHA-256 keys for bank-account hashes (`payout_profiles.account_hmac`)      | 32 to 64 bytes | Rarely. Keep every version still stored, since duplicate and identity checks compare against all profiles.                                                                                                                             |
| `SEALING_KEYS`      | AES-256-GCM keys for bank details and reply bodies                              | 32 bytes       | When needed. Keep every version still used by a stored row; re-seal old rows before dropping a version.                                                                                                                                |

Each value is a comma-separated list of `<version>:<base64 key>` entries. The highest version is current: new hashes and sealed values use it, and each row stores its key version next to the hash or ciphertext.

- **Hashes.** `hashIp()` and `hashAccount()` canonicalize first and separate the two purposes, so they never share a hash. An IPv4-mapped IPv6 address hashes as IPv4. A bank account is an IBAN (electronic form, the paper "IBAN " prefix dropped, the mod-97 check required) or a domestic number with its country and bank identifier, since a domestic number is unique only within its bank. Keys must be random: an all-zero or repeating key is refused. `ipHashCandidates()` gives the hash under every kept version, for matching rows written under last month's key.
- **Sealing.** `seal()` writes `nonce (12 bytes) || ciphertext || tag (16 bytes)` and binds a context string (for example `bank_details:<creator id>:<version>` or `reply:<id>`) as associated data, so a ciphertext copied to another row does not open. `open()` fails on any tampering.

To rotate, generate a key and put the new entry first:

```bash
node -e "console.log('2:' + require('node:crypto').randomBytes(32).toString('base64'))"
```

`IP_HASH_KEYS=2:<new>,1:<old>`. Next month, `3:<newer>,2:<new>,1:<old>`, and version 1 is dropped once version 2 has been current for 35 days.

## Logs

`createLogger()` in `@sp/domain` is pino with two layers. `LOG_REDACT_PATHS` removes the secret variables (`SECRET_ENV_NAMES`: the keyrings, `DATABASE_URL`, `LICENCE_SIGNING_KEY` and the provider secrets) at the usual paths, credential fields (`key`, `keys`, `secret`, `password`, `token`, `apiKey`), and authorization, cookie, set-cookie and API-key headers in either casing. Then every written line is scrubbed by value (`secretScrubber`): keyring entries, credentials in URLs, fields named like secrets, and the literal values of the secret variables set in the process, however deep they sit, in arrays or on errors.
