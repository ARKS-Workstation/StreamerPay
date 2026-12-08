# Email DNS

Every DNS record email needs (plan 3.7). The domain is not chosen yet (O12), so
**`example.com` stands for it** throughout. Resend shows the exact values when each domain is
added (M0.37); copy them from there, and use this page to check nothing is missing.

## Subdomains

| Subdomain           | Stream                                                              | Sender (`EMAIL_FROM_*`)                |
| ------------------- | ------------------------------------------------------------------- | -------------------------------------- |
| `mail.example.com`  | Transactional: sign-in codes, receipts, payout and service messages | `StreamerPay <hello@mail.example.com>` |
| `news.example.com`  | Lead and launch mail                                                | `StreamerPay <hello@news.example.com>` |
| `reply.example.com` | Inbound replies, if O10 is Resend receiving (ADR 0002)              | Set as `Reply-To`                      |

Two sending subdomains keep complaints about lead mail away from sign-in codes and receipts.

## Records for each sending subdomain

Add both subdomains in Resend as separate domains, in the region closest to the app (Resend offers
`eu-west-1` near Amsterdam). For `mail.example.com` (repeat for `news.example.com`):

| Purpose           | Type | Name                                 | Value                                                        | Priority |
| ----------------- | ---- | ------------------------------------ | ------------------------------------------------------------ | -------- |
| SPF (return path) | MX   | `send.mail.example.com`              | the `feedback-smtp.<region>.amazonses.com` host Resend shows | 10       |
| SPF               | TXT  | `send.mail.example.com`              | `v=spf1 include:amazonses.com ~all` (as Resend shows it)     |          |
| DKIM              | TXT  | `resend._domainkey.mail.example.com` | the `p=...` public key Resend shows                          |          |

Resend sends with a return path on `send.<subdomain>`, so SPF is checked there and aligns with
the From domain in relaxed mode; DKIM signs with `d=<subdomain>`, which aligns the same way.

## DMARC (once, on the organizational domain)

| Type | Name                 | Value                                                                              |
| ---- | -------------------- | ---------------------------------------------------------------------------------- |
| TXT  | `_dmarc.example.com` | `v=DMARC1; p=none; sp=none; rua=mailto:dmarc-reports@example.com; adkim=r; aspf=r` |

DMARC starts at `p=none` with aggregate reports (plan 3.7) and covers both subdomains through
`sp`. Once the reports show only our own mail passing for a few weeks, tighten to
`p=quarantine` and later `p=reject`. The reports address needs a mailbox (or a DMARC reporting
service) on the organizational domain.

## Receiving (only if O10 is Resend receiving)

| Purpose         | Type | Name                | Value                                          | Priority |
| --------------- | ---- | ------------------- | ---------------------------------------------- | -------- |
| Inbound replies | MX   | `reply.example.com` | the receiving host Resend shows for the domain | as shown |

If O10 is a dedicated mailbox instead, `reply.example.com` (or the mailbox's own domain) gets the
mailbox provider's MX records.

## Not added

- No click or open tracking records: emails carry no tracking pixel and no rewritten links
  (design 10).
- No SPF or DKIM on the bare `example.com` for Resend: it does not send as the root domain.

## Checks once live (M0.37)

A test send from each subdomain shows `spf=pass`, `dkim=pass` and `dmarc=pass` in the received
headers, and Resend shows both domains verified.
