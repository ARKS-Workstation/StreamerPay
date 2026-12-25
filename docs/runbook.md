# Runbook

One page for when something is wrong (plan 3.8). Details: docs/infra.md, docs/db.md, docs/secrets.md.

## Kill switches

Every switch is on until an owner turns it off, except `signups_open`: off in production until an
owner opens sign-ups. Change one in the console (Kill switches), with a reason; every service sees it
within 10 seconds.

| Switch            | Off means                                                                     |
| ----------------- | ----------------------------------------------------------------------------- |
| `lead_waves`      | No wave, launch or playtest email sends (each wave also pauses itself; below) |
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

Somebody asks us to stop, by reply or any other way: "Stop emails to an address", on the same page.

## A streamer's account

Warnings, suspensions, closing, lost sign-ins, wrong inviters, disputed codes:
[streamer-accounts.md](streamer-accounts.md).

## Status banner

One plain sentence under the header of every page, for an incident or maintenance (`status_banner`).
Show or hide it in the console (Kill switches, Status banner), with a reason; it takes up to 10
seconds. Its link, a path on the site or an https URL, reads "Details". Info and warning can be
dismissed, danger cannot. Say whether money moved ("Payouts are running late today. Nothing is
lost.").

## Roll back a deploy

1. App Platform, the production app, **Deployments**: pick the last good deployment, **Rollback**.
2. No schema rollback is ever needed: migrations are expand then contract (docs/db.md).
3. If a migration itself is wrong, add a new migration that fixes it; never edit an applied one.

Staging deploys every push to `main`; production deploys only by hand (docs/infra.md).

## Roll back a game release

Run the `release-cli` command from the console's Releases page, then publish its release there
(docs/key-ceremony.md, "Publishing a build"). It signs the older build again with a higher sequence,
since games refuse a lower one: never delete or re-sign an old manifest. "Nobody can download
release ..." means that somebody has replaced its file in the bucket: send your own copy again and
replace the key that writes there (the same page, "A wrong file").

## Rotate a secret

- **Keyrings** (`IP_HASH_KEYS`, `ACCOUNT_HASH_KEYS`, `SEALING_KEYS`): generate the next version
  (`node -e "console.log('2:' + require('node:crypto').randomBytes(32).toString('base64'))"`), put
  it first in the list and deploy. Drop an old `IP_HASH_KEYS` version after 35 days. Keep every
  old version of the other two: without it, stored bank details and replies cannot be read, and
  unsubscribe links in sent email stop working (docs/secrets.md).
- **Provider keys** (Resend, Stripe, Turnstile, Sentry): create the new key at the provider, set it
  in App Platform, deploy, then revoke the old key.
- **`RESEND_WEBHOOK_SECRET`**, **`STRIPE_WEBHOOK_SECRET`**: rotate it there (let Stripe keep the
  old one for 24 hours), set the new value, deploy at once; both send refused deliveries again.
- **`TWITCH_EVENTSUB_SECRET`**, **`YOUTUBE_WEBSUB_SECRET`**: set a new value on the api and the
  worker, deploy; the worker makes every subscription again.
- **Database logins**: reset the password with `doctl databases user reset`, set the new URL as the
  secret, deploy.
- **Signing keys** (`LICENCE_SIGNING_KEY`, releases): docs/key-ceremony.md, "Rotation".
- **A leaked session or a lost or stolen founder passkey**: from the console, any owner can
  - revoke the passkey (`POST /console/api/founders/<id>/passkeys/<passkey>/revoke` with a reason;
    `GET /console/api/founders/<id>/passkeys` lists them). It ends that founder's sessions too. Your
    own last passkey takes another owner.
  - sign a founder out everywhere (`POST /console/api/founders/<id>/sign-out-everywhere` with a
    reason), yourself included.

  Then another owner issues a recovery link, with a reason: Account (`/console/account`), Owners,
  "Recovery link" on their row. It is shown once; send it over a channel you trust. Registering a
  passkey through it ends the founder's other sessions. The audit log has every step.

  A streamer's leaked session: "Sign out everywhere" on their page (Creators). A buyer's has no
  console action yet; end it as the migrate login with
  `UPDATE sessions SET revoked_at = now() WHERE user_id = '<id>' AND revoked_at IS NULL;`.

## Alerts

Founders get one email per incident, and a Sentry alert (phone push) once Sentry is live (M0.36).
Each clears itself when its condition is gone; a new one alerts again. The keys: docs/db.md,
"Founder alerts".

## Backups

Managed backups with point-in-time restore, and a weekly dump. Test one with
`pnpm db:restore-drill`; log each drill here. To restore one, keep the worker off and follow
docs/db.md, "Restoring a backup".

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
