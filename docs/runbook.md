# Runbook

One page for when something is wrong (plan 3.8). Details: docs/infra.md, docs/db.md, docs/secrets.md.

## Kill switches

Every switch is on (the feature runs) until an owner turns it off, except `signups_open`, which is
off in production until an owner opens sign-ups. Change one in the console (Kill switches,
`/console/switches`), with a reason. Every change is in the audit log, and every service sees it
within 10 seconds.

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

Somebody asks us to stop, by reply or any other way: "Stop emails to an address", on the same page.

## A streamer's account

On the streamer's page (console, Creators). Each step below tells them by email and on their
dashboard, in words that you see before you send them, and is in the audit log.

- **They break a rule** (Creator Terms 27.5): ask them to fix it. They have 14 days from when our
  notice reaches them. When the days are over the queue says so: end the warning if they fixed it,
  or suspend.
- **Fraud, the law, or somebody too young** (27.6, 27.7, 3.7): suspend at once. The code stops and
  their payouts are held.
- **The review** has to be over in 30 days (27.12). The queue brings the case up every week, and in
  the last days before that. If we wait for them, a bank, the card processor or an authority, say
  so on the case: that gives it 30 more days, up to 180.
- **When the review is over**, either the account works again, or the problem is confirmed. Both
  let their payouts go on (27.10), so first hold the orders that were part of a fraud.
- **Closing** takes 30 days' notice, or a review that confirmed fraud or a breach of the law
  (30.10). Nothing closes by itself: on the day the queue asks you. When somebody writes that they
  want to leave, close the account as they asked (30.1).
- **An objection** (28.2, 28.3) goes to the founder who did not decide; the case names who did.
  Answer within 14 days.
- **They lost their Twitch or Google account, or their address** (3.8, 4.8): ask for proof before
  you change anything. Good proof is a reply from the address that the account has, or a word of
  yours that they put on the channel of the account, in its description or a panel. A name, a code
  or a screenshot is none. Then "Change how they sign in" gives the account the address they name,
  and they sign in with a Twitch or Google account that uses it.
- **They have two accounts** (4.10): with the same proof for both, open the one they keep and close
  the other as their second account. Its money stays theirs. If one invited the other, open the one
  who was invited and void the referral ("They told us themselves").
- **The wrong inviter, or none** (36.10): open the streamer who was invited, and correct who invited
  them. That works for 30 days from their sign-up, and until their first sale. Whoever comes to us
  through a link that worked is on record already, so ask first what went wrong. The new inviter and
  the former one hear of it, and never which streamer it is about.
- **Somebody who invited themselves** (36.24): first write to the inviter, say what matches, and give
  them 14 days. A match on a name, a device or an address proves nothing by itself: families and
  streaming partners share these. If they are one person, void the referral on the page of the one
  who was invited. It is for good.
- **A code that is somebody else's name** (6.7, 6.8): only when a well-known channel has that name,
  and before the code's first sale. Ask the channel for proof, as for a lost sign-in; they need an
  account of their own first, with that channel. Then move the code on the page of the streamer who
  has it. They get a new one at that moment, a T or a Y and five digits, and we tell them why.

## Status banner

One plain sentence under the header of every page, for an incident or maintenance (the
`status_banner` row in `runtime_switches`). Show or hide it in the console (Kill switches, Status
banner), with a reason; it takes up to 10 seconds. The link is a path on the site or an https URL,
shown as "Details". Info and warning can be dismissed, danger cannot. Say whether money moved
("Payouts are running late today. Nothing is lost.").

## Roll back a deploy

1. App Platform, the production app, **Deployments**: pick the last good deployment, **Rollback**.
2. No schema rollback is ever needed: migrations are expand then contract (docs/db.md).
3. If a migration itself is wrong, add a new migration that fixes it; never edit an applied one.

Staging deploys every push to `main`; production deploys only by hand (docs/infra.md).

## Roll back a game release

Run the `release-cli` command from the console's Releases page, then publish its release there
(docs/key-ceremony.md, "Publishing a build"). It signs the older build again with a higher sequence,
since games refuse a lower one: never delete or re-sign an old manifest.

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
    `GET /console/api/founders/<id>/passkeys` lists them by name). This also ends every session of
    that founder. You cannot revoke your own last passkey: another owner does that.
  - sign a founder out everywhere (`POST /console/api/founders/<id>/sign-out-everywhere` with a
    reason), yourself included.

  Then another owner issues a recovery link, with a reason: Account (`/console/account`), Owners,
  "Recovery link" on their row. It is shown once; send it over a channel you trust. Registering a
  passkey through it ends the founder's other sessions. The audit log has every step.

  A streamer's leaked session ends with "Sign out everywhere" on their page (console, Creators). A
  buyer's has no console action yet; end it as the migrate login with
  `UPDATE sessions SET revoked_at = now() WHERE user_id = '<id>' AND revoked_at IS NULL;`.

## Alerts

Founders get one email per incident, and a Sentry alert (phone push) once Sentry is live (M0.36).
Each clears itself when its condition is gone; a new occurrence alerts again. The keys are explained
in docs/db.md, "Founder alerts".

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
