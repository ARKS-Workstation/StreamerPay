# Runbook

One page for when something is wrong (plan 3.8). Details: docs/infra.md, docs/db.md, docs/secrets.md.

## Kill switches

Every switch is on (the feature runs) until an owner turns it off, except `signups_open`, which is
off in production until an owner opens sign-ups. Change one in the console (Kill switches,
`/console/switches`) or, signed in there: `POST /console/api/switches/<name>` with
`{"on": false, "reason": "..."}`. A reason is required, every change is in the audit log, and every
service sees it within 10 seconds.

| Switch            | Off means                                                                     |
| ----------------- | ----------------------------------------------------------------------------- |
| `lead_waves`      | No lead or launch wave sends (each wave also pauses itself on its own; below) |
| `agent_nudges`    | No agent-drafted nudge is queued or sent                                      |
| `overlay_alerts`  | OBS overlays show no sale alerts                                              |
| `payout_drafting` | No payout batch is drafted                                                    |
| `checkout:horror` | Checkout for the horror game is closed                                        |
| `checkout:cozy`   | Checkout for the cozy platformer is closed                                    |
| `checkout:szr`    | Checkout for SZR racing is closed                                             |
| `signups_open`    | Nobody new can join; creators still sign in                                   |

A new game gets its `checkout:<slug>` switch in the migration that adds it; until then its
checkout counts as paused.

## Lead waves

Weekly waves of 100 to 300 leads (console, Leads), a week apart, at most 8 weeks ahead. A wave
pauses itself when bounces pass 3% or complaints 0.1% of the leads it emailed, and alerts. Check
what bounced, then resume it there with a reason; only a new bounce or complaint pauses it again.
Pause one by hand, or unschedule one that has sent nothing (its leads wait again). Emails held by a
paused wave or the switch go once it runs; one that may already have reached Resend waits at most
23 hours, then counts as sent.

## Status banner

The one sentence under the header on every page, for an incident or maintenance. Show it from
the console (Kill switches, Status banner), or with
`POST /console/api/status-banner` and `{"banner": {"message": "...", "level": "info" | "warning" |
"danger", "link": "/status"}, "reason": "..."}`; hide it with `{"banner": null, "reason": "..."}`.
The row is `status_banner` in `runtime_switches`. Keep the message to one plain sentence; the link
is a path on the site or an https URL, shown as "Details". Every layout shows it within 10
seconds; info and warning can be dismissed, danger cannot. Say whether money moved, as errors do ("Payouts are running late today. Nothing is lost.").

## Roll back a deploy

1. App Platform, the production app, **Deployments**: pick the last good deployment, **Rollback**.
2. No schema rollback is ever needed: migrations are expand then contract (docs/db.md).
3. If a migration itself is wrong, add a new migration that fixes it; never edit an applied one.

Staging deploys every push to `main`; production deploys only by hand (docs/infra.md).

## Roll back a game release

A rollback is a new release whose manifest has a higher sequence and points at the older build
(plan 8.4): publish it with `release-cli` (built in M3a). Games refuse lower sequences, so never
delete or re-sign an old manifest.

## Rotate a secret

- **Keyrings** (`IP_HASH_KEYS`, `ACCOUNT_HASH_KEYS`, `SEALING_KEYS`): generate the next version
  (`node -e "console.log('2:' + require('node:crypto').randomBytes(32).toString('base64'))"`), put
  it first in the list and deploy. Drop an old `IP_HASH_KEYS` version after 35 days. Keep every
  old version of the other two: without it, stored bank details and replies cannot be read, and
  unsubscribe links in sent email stop working (docs/secrets.md).
- **Provider keys** (Resend, Stripe, Turnstile, Sentry): create the new key at the provider, set it
  in App Platform, deploy, then revoke the old key.
- **`RESEND_WEBHOOK_SECRET`**: rotate in Resend, set the new value, deploy at once; deliveries in
  between are retried by Resend.
- **`TWITCH_EVENTSUB_SECRET`**: set a new value on the api and the worker, deploy; the worker makes
  every subscription again.
- **Database logins**: reset the password with `doctl databases user reset`, set the new URL as the
  secret, deploy.
- **Signing keys** (`LICENCE_SIGNING_KEY`, releases): docs/key-ceremony.md, "Rotation".
- **A leaked session or a lost or stolen founder passkey**: from the console, any owner can
  - revoke the passkey (`POST /console/api/founders/<id>/passkeys/<passkey>/revoke` with a reason;
    `GET /console/api/founders/<id>/passkeys` lists them by name). This also ends every session of
    that founder. You cannot revoke your own last passkey: another owner does that.
  - sign a founder out everywhere (`POST /console/api/founders/<id>/sign-out-everywhere` with a
    reason), yourself included.

  Then another owner issues a recovery link: Account (`/console/account`), Owners, "Recovery
  link" on their row, with a reason (or `POST /console/api/founders/<id>/recovery-link`). The link
  is shown once; send it yourself, over a channel you trust. Registering a passkey through it ends
  any session the founder still had. Every step is in the
  audit log with its reason. A leaked buyer or streamer session has no console action yet; end it
  as the migrate login with
  `UPDATE sessions SET revoked_at = now() WHERE user_id = '<id>' AND revoked_at IS NULL;`.

## Alerts

Founders get one email per incident, and a Sentry alert (phone push) once Sentry is live (M0.36).
`job_failed:<queue>`, `queue_stalled:<queue>`, `events_unprocessed:<source>` and `db_connections`
clear themselves when the condition is gone; a new occurrence alerts again.

## Backups

Managed backups and point-in-time restore, plus the weekly dump. Test a restore with
`pnpm db:restore-drill` (docs/db.md); log each drill here.

## Vendor contacts

| Vendor           | For                              | Account owner       | Support                                 |
| ---------------- | -------------------------------- | ------------------- | --------------------------------------- |
| DigitalOcean     | App Platform, PostgreSQL, Spaces | (owners to fill in) | cloud.digitalocean.com/support          |
| Domain registrar | DNS, the domain                  | (owners to fill in) | (owners to fill in)                     |
| Stripe           | Payments, disputes               | (owners to fill in) | dashboard.stripe.com                    |
| Resend           | Email                            | (owners to fill in) | resend.com                              |
| Sentry           | Errors and alerts                | (owners to fill in) | sentry.io                               |
| Cloudflare       | Turnstile                        | (owners to fill in) | dash.cloudflare.com                     |
| Twitch, Google   | Sign-in and stream data          | (owners to fill in) | dev.twitch.tv, console.cloud.google.com |
| Anthropic        | Claude API                       | (owners to fill in) | console.anthropic.com                   |
