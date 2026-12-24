import { createHash } from 'node:crypto';

import { EmailRefusedError, EmailTransportError, type Mailer } from './email';

/** One email to the founders, the same for each of them. */
export interface FounderMail {
  subject: string;
  html: string;
  text: string;
  /**
   * What makes this email itself: 'alert:<incident>'. Each founder's idempotency key is this and a
   * hash of their address (keys are ASCII), so a retry never sends one founder the same email twice.
   */
  key: string;
  /** The Resend tag. */
  tag: string;
}

/**
 * Sends one founder their copy, on the transactional stream (plan 3.8, 14.2). `delivered` when it
 * went, or when its key was used already (they have it, perhaps in an older wording);
 * `unreachable` when it never can (the address bounces, or is refused). Anything that may pass
 * throws, so the caller tries again.
 */
export async function mailFounder(
  mailer: Mailer,
  to: string,
  mail: FounderMail,
): Promise<'delivered' | 'unreachable'> {
  const recipient = createHash('sha256').update(to.toLowerCase()).digest('hex').slice(0, 16);
  try {
    const result = await mailer.send({
      kind: 'founder_alert',
      to,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      idempotencyKey: `${mail.key}:${recipient}`,
      tags: { kind: mail.tag },
    });
    return result.status === 'sent' ? 'delivered' : 'unreachable';
  } catch (error) {
    if (error instanceof EmailRefusedError) return 'unreachable';
    if (error instanceof EmailTransportError && !error.retryable) {
      return error.status === 409 ? 'delivered' : 'unreachable';
    }
    throw error;
  }
}
