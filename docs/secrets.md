# Secrets, keys and service settings

## Service settings

Every service reads these (`serviceEnvironmentSchema` in `@sp/config`); one with a database also reads `DATABASE_URL`. A missing or malformed value stops the service at start-up, naming the variable but never echoing its value.

| Variable               | Meaning                                                                                                                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`              | `development`, `test`, `staging` or `production`.                                                                                                                                         |
| `LOG_LEVEL`            | pino level; `info` by default.                                                                                                                                                            |
| `SENTRY_DSN`           | Sentry starts only when this is set (plan 3.8). It collects no user info, cookies, headers, bodies or query strings, and `/o` and `/join` tokens are removed from URLs.                   |
| `TRUSTED_PROXY_HEADER` | The header App Platform's proxy sets to the client's address (plan 3.6 says to verify the exact name on staging, M0.35). Unset, no client IP is read at all. A list takes its last entry. |

Keys live only in App Platform's encrypted environment variables (plan 3.6), never in the database or the repository. `loadKeyrings()` in `@sp/domain` reads them; an error names the variable, never its value, and a keyring prints as `[Keyring versions 2,1]`, so it cannot leak through a log line.

## Keyed hashes and sealing

| Variable            | Holds                                                                           | Key size       | Rotation                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `IP_HASH_KEYS`      | HMAC-SHA-256 keys for IP-address hashes (`visits`, `notify_signups`, sightings) | 32 to 64 bytes | Monthly (10.6). Keep the current and the previous key, so the 30-day comparisons in plan 13 still match across a rotation (AT-26). |
| `ACCOUNT_HASH_KEYS` | HMAC-SHA-256 keys for bank-account hashes (`payout_profiles.account_hmac`)      | 32 to 64 bytes | Rarely. Keep every version still stored, since duplicate and identity checks compare against all profiles.                         |
| `SEALING_KEYS`      | AES-256-GCM keys for bank details and reply bodies                              | 32 bytes       | When needed. Keep every version still used by a stored row; re-seal old rows before dropping a version.                            |

Each value is a comma-separated list of `<version>:<base64 key>` entries. The highest version is current: new hashes and sealed values use it, and each row stores its key version next to the hash or ciphertext.

- **Hashes.** `hashIp()` and `hashAccount()` canonicalize first (an IPv4-mapped IPv6 address hashes as IPv4; an account number without spaces, in capitals) and separate the two purposes, so they never share a hash. `ipHashCandidates()` gives the hash under every kept version, for matching rows written under last month's key.
- **Sealing.** `seal()` writes `nonce (12 bytes) || ciphertext || tag (16 bytes)` and binds a context string (for example `bank_details:<creator id>:<version>` or `reply:<id>`) as associated data, so a ciphertext copied to another row does not open. `open()` fails on any tampering.

To rotate, generate a key and put the new entry first:

```bash
node -e "console.log('2:' + require('node:crypto').randomBytes(32).toString('base64'))"
```

`IP_HASH_KEYS=2:<new>,1:<old>`. Next month, `3:<newer>,2:<new>`: version 1 is dropped.

## Logs

`createLogger()` in `@sp/domain` is pino with the shared redaction (`LOG_REDACT_PATHS`): the key variables wherever they appear, `key`, `keys`, `secret`, `password`, `token`, `apiKey`, and authorization and cookie headers.
