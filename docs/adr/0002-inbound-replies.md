# ADR 0002: How inbound replies arrive (O10)

- **Status:** Recommendation. Open until the owners choose (O10); it changes DNS, so it is chosen
  before the email domain goes live (M0.37).
- **Date:** 8 December 2026
- **Plan:** §3.7, §11.3 (replies are stored, then classified by a job), §4.1 `inbound_replies`

## Context

Leads and streamers reply to our emails. Each reply must be stored (its body encrypted), then a
job classifies it (§11.3) and the founders see it in the console. The plan offers two ways in:
Resend's receiving, or a dedicated mailbox the worker reads.

## Options

|                          | A. Resend receiving                                                                                                       | B. A dedicated mailbox read by the worker                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| DNS                      | An MX record for a reply subdomain, `reply.<domain>`, pointing at Resend                                                  | An MX record for the mailbox provider (Google Workspace, Fastmail)                                   |
| How a reply reaches us   | Resend posts an `email.received` webhook, signed with Svix; we fetch the message and its attachments through Resend's API | The worker logs in over IMAP (IDLE or polling), downloads and parses the MIME message, then moves it |
| Code we have             | The signed-webhook path of M0.27 (store once, queue a job) and the Resend client                                          | None: an IMAP client, a MIME parser and a mailbox credential                                         |
| Credentials              | None beyond the webhook secret and API key we already hold                                                                | A mailbox password or OAuth token the worker keeps                                                   |
| Latency                  | Seconds                                                                                                                   | Seconds with IDLE, otherwise the poll interval                                                       |
| Failure modes            | Webhook retries for days; a missed event can be fetched again from the API                                                | Dropped IMAP connections, partial downloads, a full mailbox                                          |
| A person reading replies | Through the console (and Resend's forward, if needed)                                                                     | In a normal mail client too                                                                          |
| Spam filtering           | Less than a mailbox provider's; the classifier's `other` and `auto_reply` categories absorb it                            | The provider's filters                                                                               |
| Data kept by a vendor    | Resend keeps received mail for its retention period                                                                       | The mailbox keeps mail until the worker deletes it                                                   |
| Cost                     | Resend's receiving pricing (to confirm on the account)                                                                    | One mailbox seat                                                                                     |

## Recommendation

**A, Resend receiving**, on its own subdomain (`reply.<domain>`, with `Reply-To` set on lead and
launch mail). It reuses the signed-webhook path we already built and tested, needs no stored
mailbox credential, and keeps one vendor for all email. If Resend receiving turns out not to fit
when the account exists (region, limits or price), B is the fallback, and it changes only the MX
record of `reply.<domain>` and the worker's adapter (M1b.3).

## To confirm when the Resend account exists (M0.37)

- That receiving is available on the account and in the chosen region, and its price and limits.
- The MX value Resend shows for `reply.<domain>`.
- How long Resend keeps received mail, for the privacy policy's processor list.
