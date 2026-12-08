/**
 * Who gets which email (plan 3.7, 11.2, AT-42; design 7.3 email preferences). Every message has a
 * kind; a kind with a preference category is commercial and stops when the person turns it off
 * or unsubscribes, while receipts and payout notices always go. A bounce, a complaint or a
 * founder's manual suppression stops everything.
 */

/** The switches on the preferences page. */
export const PREFERENCE_CATEGORIES = ['lead_mail', 'nudges', 'recaps'] as const;
export type PreferenceCategory = (typeof PREFERENCE_CATEGORIES)[number];

export type MailStreamName = 'transactional' | 'lead';

interface KindRule {
  /** The switch that turns it off; null for mail that has none. */
  category: PreferenceCategory | null;
  stream: MailStreamName;
}

/** Every kind of message we send, its switch and its sending stream (plan 3.7). */
export const MESSAGE_KINDS = {
  /** E1-E3 (plan 11.2). */
  lead: { category: 'lead_mail', stream: 'lead' },
  /** The notify-me launch email (plan 9.5). */
  launch: { category: 'lead_mail', stream: 'lead' },
  /** Playtest builds for eligible creators (T36). */
  playtest_invite: { category: 'lead_mail', stream: 'lead' },
  /** Agent nudges, the missing-link email included (plan 10.4, 11.4). */
  nudge: { category: 'nudges', stream: 'transactional' },
  /** Asking a creator to invite others (plan 12). */
  invite_ask: { category: 'nudges', stream: 'transactional' },
  /** After-stream recaps (plan 9.10). */
  recap: { category: 'recaps', stream: 'transactional' },
  /** Purchase receipts and refund confirmations. */
  receipt: { category: null, stream: 'transactional' },
  /** Payout sent, first sale cleared, bank details needed. */
  payout_notice: { category: null, stream: 'transactional' },
  /** A sign-in code the person just asked for. */
  sign_in_code: { category: null, stream: 'transactional' },
  /** A confirmation the person just asked for (double opt-in, a bank-detail change). */
  confirm: { category: null, stream: 'transactional' },
  /** Notices that protect the account, such as "your bank details changed" (plan 13). */
  security_notice: { category: null, stream: 'transactional' },
  /** Founder alerts (plan 3.8). */
  founder_alert: { category: null, stream: 'transactional' },
} as const satisfies Record<string, KindRule>;

export type MessageKind = keyof typeof MESSAGE_KINDS;

/** The kinds a `messages` row records (plan 4.1). */
export type StoredMessageKind = 'sequence' | 'nudge' | 'service' | 'recap' | 'launch';

/**
 * How a kind of mail is recorded in `messages` (plan 4.1, 11.4): E1-E3 are the sequence, any other
 * message the agent starts to a creator is a nudge, and the rest are service messages. Founder
 * alerts go to the founders, not to a lead or creator, and are never queued as messages.
 */
export const STORED_MESSAGE_KIND: Readonly<Record<MessageKind, StoredMessageKind | null>> = {
  lead: 'sequence',
  launch: 'launch',
  playtest_invite: 'service',
  nudge: 'nudge',
  invite_ask: 'nudge',
  recap: 'recap',
  receipt: 'service',
  payout_notice: 'service',
  sign_in_code: 'service',
  confirm: 'service',
  security_notice: 'service',
  founder_alert: null,
};

export type SuppressionReason = 'unsubscribe' | 'bounce' | 'complaint' | 'manual';

/** What we know about an address when deciding to send. */
export interface RecipientState {
  suppression: SuppressionReason | null;
  /** null or missing: the default, on. */
  preferences: Partial<Record<PreferenceCategory, boolean | null>>;
}

export type SendDecision =
  | { send: true }
  | {
      send: false;
      reason: Exclude<SuppressionReason, 'unsubscribe'> | 'unsubscribed' | 'opted_out';
    };

/** Whether a kind is commercial: it has a switch, and carries the unsubscribe link and header. */
export const isCommercial = (kind: MessageKind): boolean => MESSAGE_KINDS[kind].category !== null;

/**
 * Whether to send `kind` to an address in `state`:
 * - a bounce, complaint or manual suppression stops every kind;
 * - a switched-off kind stops;
 * - after an unsubscribe, a kind with a switch goes only if that switch was turned back on;
 * - receipts, payout notices, requested codes and confirmations, security notices and founder
 *   alerts have no switch and go.
 */
export function sendPolicy(kind: MessageKind, state: RecipientState): SendDecision {
  const { suppression } = state;
  if (suppression === 'bounce' || suppression === 'complaint' || suppression === 'manual') {
    return { send: false, reason: suppression };
  }
  const { category } = MESSAGE_KINDS[kind];
  if (category === null) return { send: true };
  const choice = state.preferences[category] ?? null;
  if (suppression === 'unsubscribe' && choice !== true) {
    return { send: false, reason: 'unsubscribed' };
  }
  if (choice === false) return { send: false, reason: 'opted_out' };
  return { send: true };
}
