import type { SuppressionReason } from './email';

/**
 * Resend's webhook events (plan 3.7), as its SDK types them: `{ type, created_at, data }`, where
 * `data` names the email and its recipients, and a bounce carries `bounce: { type, subType,
 * message }` with a type of Permanent, Transient or Undetermined.
 */

/** The event types we store and act on; Resend's webhook should send only these. */
export const RESEND_ACTIONABLE_TYPES = ['email.bounced', 'email.complained'] as const;

export type ResendActionableType = (typeof RESEND_ACTIONABLE_TYPES)[number];

export interface ResendEvent {
  type: string;
  createdAt: string | null;
  emailId: string | null;
  to: string[];
  bounceType: string | null;
}

/** Reads the fields we use from a Resend event body; null if it is not one. */
export function parseResendEvent(value: unknown): ResendEvent | null {
  if (typeof value !== 'object' || value === null) return null;
  const event = value as { type?: unknown; created_at?: unknown; data?: unknown };
  if (typeof event.type !== 'string' || !/^[a-z0-9_.]{1,64}$/.test(event.type)) return null;
  const data = (typeof event.data === 'object' && event.data !== null ? event.data : {}) as {
    email_id?: unknown;
    to?: unknown;
    bounce?: { type?: unknown };
  };
  const to = Array.isArray(data.to)
    ? data.to.filter((x): x is string => typeof x === 'string')
    : [];
  return {
    type: event.type,
    createdAt: typeof event.created_at === 'string' ? event.created_at : null,
    emailId: typeof data.email_id === 'string' ? data.email_id : null,
    to,
    bounceType: typeof data.bounce?.type === 'string' ? data.bounce.type : null,
  };
}

export function isActionable(event: ResendEvent): boolean {
  return (RESEND_ACTIONABLE_TYPES as readonly string[]).includes(event.type);
}

/**
 * What an event means for the suppression list, and about which email: a complaint suppresses its
 * recipients; a bounce does when it is permanent (a mailbox that does not exist). A transient
 * bounce (a full mailbox) or an undetermined one is kept but suppresses nobody.
 */
export function suppressionFromEvent(event: ResendEvent): {
  reason: Extract<SuppressionReason, 'bounce' | 'complaint'>;
  recipients: string[];
  emailId: string | null;
} | null {
  const about = { recipients: event.to, emailId: event.emailId };
  if (event.type === 'email.complained') return { reason: 'complaint', ...about };
  if (event.type === 'email.bounced' && event.bounceType?.toLowerCase() === 'permanent') {
    return { reason: 'bounce', ...about };
  }
  return null;
}
