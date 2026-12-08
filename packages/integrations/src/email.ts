import type { CompanyIdentity } from '@sp/config';
import { canonicalEmail } from '@sp/domain';

/**
 * Sending email through Resend (plan 3.7, T29). Two streams, each from its own subdomain, so
 * complaints about lead mail never hurt sign-in codes and receipts. Every message carries an
 * idempotency key, so a retried job never sends twice. Commercial mail carries the company's
 * postal address, a footer unsubscribe link and the one-click unsubscribe headers (RFC 8058), and
 * nothing is sent to a suppressed address, except a transactional message (a receipt, a payout
 * notice) to someone who only unsubscribed from commercial mail.
 */

export type MailStream = 'transactional' | 'lead';

export type SuppressionReason = 'unsubscribe' | 'bounce' | 'complaint' | 'manual';

export interface EmailMessage {
  stream: MailStream;
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Stable across retries of the same message (for example `receipt:<order id>`). */
  idempotencyKey: string;
  /** Lead mail is always commercial; a receipt or a sign-in code is not. Defaults by stream. */
  commercial?: boolean;
  /** The one-click unsubscribe URL (https); required for commercial mail. */
  unsubscribeUrl?: string;
  /** Resend tags, for the bounce and complaint webhooks: ASCII letters, digits, _ and -. */
  tags?: Record<string, string>;
}

/** What a transport is asked to deliver. */
export interface TransportMessage {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  headers: Record<string, string>;
  idempotencyKey: string;
  tags: { name: string; value: string }[];
}

export interface EmailTransport {
  send(message: TransportMessage): Promise<{ id: string }>;
}

export type SendResult =
  { status: 'sent'; id: string } | { status: 'suppressed'; reason: SuppressionReason };

/** A message that breaks a rule and must not be sent; a bug in the caller, never retried. */
export class EmailRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmailRefusedError';
  }
}

/** The transport failed. Retry when `retryable`; otherwise the message itself is wrong. */
export class EmailTransportError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'EmailTransportError';
  }
}

const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,256}$/;
const TAG = /^[A-Za-z0-9_-]{1,256}$/;

const escapeHtml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#x27;');

/** True if `html` holds `value` as written or HTML-escaped (an attribute or text). */
const htmlHolds = (html: string, value: string): boolean =>
  html.includes(value) ||
  html.includes(escapeHtml(value)) ||
  html.includes(value.replaceAll('&', '&amp;'));

export interface MailerOptions {
  transport: EmailTransport;
  /** EMAIL_FROM_TRANSACTIONAL and EMAIL_FROM_LEAD. */
  senders: Record<MailStream, string>;
  /** COMPANY_LEGAL_NAME and COMPANY_POSTAL_ADDRESS. */
  company: CompanyIdentity;
  /** Why an address gets no mail, or null (`suppressionReason` in @sp/db). */
  suppression: (email: string) => Promise<SuppressionReason | null>;
}

export interface Mailer {
  send(message: EmailMessage): Promise<SendResult>;
}

export function createMailer(options: MailerOptions): Mailer {
  return {
    async send(message) {
      let to: string;
      try {
        to = canonicalEmail(message.to);
      } catch {
        throw new EmailRefusedError('the recipient is not an email address');
      }
      if (/[\r\n]/.test(message.subject) || message.subject.trim() === '') {
        throw new EmailRefusedError('the subject must be one non-empty line');
      }
      if (!IDEMPOTENCY_KEY.test(message.idempotencyKey)) {
        throw new EmailRefusedError(
          'every message needs an idempotency key (printable ASCII, 1-256)',
        );
      }
      if (!message.html.trim() || !message.text.trim()) {
        throw new EmailRefusedError('every message needs an HTML and a plain-text part');
      }
      const tags = Object.entries(message.tags ?? {}).map(([name, value]) => ({ name, value }));
      if (tags.some((tag) => !TAG.test(tag.name) || !TAG.test(tag.value))) {
        throw new EmailRefusedError('tags take ASCII letters, digits, _ and - only');
      }

      const commercial = message.commercial ?? message.stream === 'lead';
      if (message.stream === 'lead' && !commercial) {
        throw new EmailRefusedError('lead mail is commercial');
      }
      const headers: Record<string, string> = {};
      if (commercial) {
        const url = message.unsubscribeUrl;
        if (
          !url ||
          !URL.canParse(url) ||
          new URL(url).protocol !== 'https:' ||
          /[\s<>]/.test(url)
        ) {
          throw new EmailRefusedError('commercial mail needs an https unsubscribe URL');
        }
        const { postalAddress } = options.company;
        for (const [part, holds] of [
          ['HTML', (value: string) => htmlHolds(message.html, value)],
          ['plain-text', (value: string) => message.text.includes(value)],
        ] as const) {
          if (!holds(postalAddress)) {
            throw new EmailRefusedError(`the ${part} part lacks the company's postal address`);
          }
          if (!holds(url)) {
            throw new EmailRefusedError(`the ${part} part lacks the unsubscribe link`);
          }
        }
        headers['List-Unsubscribe'] = `<${url}>`;
        headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
      }

      const reason = await options.suppression(to);
      if (reason && !(reason === 'unsubscribe' && !commercial)) {
        return { status: 'suppressed', reason };
      }

      const { id } = await options.transport.send({
        from: options.senders[message.stream],
        to,
        subject: message.subject,
        html: message.html,
        text: message.text,
        headers,
        idempotencyKey: message.idempotencyKey,
        tags,
      });
      return { status: 'sent', id };
    },
  };
}

export const RESEND_EMAILS_URL = 'https://api.resend.com/emails';

/** Delivers through Resend's API; Resend sends a message once per idempotency key (24 hours). */
export function resendTransport(
  apiKey: string,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): EmailTransport {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  return {
    async send(message) {
      let response: Response;
      try {
        response = await doFetch(RESEND_EMAILS_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': message.idempotencyKey,
          },
          body: JSON.stringify({
            from: message.from,
            to: [message.to],
            subject: message.subject,
            html: message.html,
            text: message.text,
            headers: message.headers,
            ...(message.tags.length > 0 ? { tags: message.tags } : {}),
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        throw new EmailTransportError('Resend could not be reached', true);
      }
      const body = (await response.json().catch(() => ({}))) as {
        id?: unknown;
        name?: unknown;
      };
      if (response.ok && typeof body.id === 'string') return { id: body.id };
      // Retry what may pass later: rate limits, Resend's own errors, and a request with the same
      // key still in flight. Anything else (a bad request, a key reused for another message) is
      // the message's fault.
      const retryable =
        response.status === 429 ||
        response.status >= 500 ||
        (response.status === 409 && body.name === 'concurrent_idempotent_requests');
      const name = typeof body.name === 'string' ? body.name : 'unknown_error';
      throw new EmailTransportError(
        `Resend refused the message (${response.status} ${name})`,
        retryable,
        response.status,
      );
    },
  };
}

/** Keeps messages in memory instead of sending them: tests and development. */
export interface MemoryTransport extends EmailTransport {
  readonly sent: readonly TransportMessage[];
  clear(): void;
}

/** Like Resend, it sends a message once per idempotency key, and refuses a key reused for another. */
export function memoryTransport(): MemoryTransport {
  const sent: TransportMessage[] = [];
  const byKey = new Map<string, { id: string; fingerprint: string }>();
  return {
    sent,
    clear() {
      sent.length = 0;
      byKey.clear();
    },
    async send(message) {
      const { idempotencyKey, ...content } = message;
      const fingerprint = JSON.stringify(content);
      const previous = byKey.get(idempotencyKey);
      if (previous) {
        if (previous.fingerprint !== fingerprint) {
          throw new EmailTransportError(
            'Resend refused the message (409 invalid_idempotent_request)',
            false,
            409,
          );
        }
        return { id: previous.id };
      }
      const id = `mem_${sent.length + 1}`;
      byKey.set(idempotencyKey, { id, fingerprint });
      sent.push(message);
      return { id };
    },
  };
}

/**
 * The transport for this environment: Resend when RESEND_API_KEY is set; the in-memory one only
 * in development and tests. Staging and production without a key refuse to start.
 */
export function emailTransportFor(env: {
  APP_ENV: 'development' | 'test' | 'staging' | 'production';
  RESEND_API_KEY?: string | undefined;
}): EmailTransport {
  if (env.RESEND_API_KEY) return resendTransport(env.RESEND_API_KEY);
  if (env.APP_ENV === 'development' || env.APP_ENV === 'test') return memoryTransport();
  throw new Error('RESEND_API_KEY is not set');
}
