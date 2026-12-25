/**
 * Who gets which email (plan 3.7, 11.2, AT-42; design 7.3 email preferences). Every message has a
 * kind; a kind with a preference category is commercial and stops when the person turns it off
 * or unsubscribes, while receipts and payout notices always go. The launch email goes to the
 * notify-me lists as they stand, whatever came before the sign-up. A bounce, a complaint or a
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
  /**
   * Held back while a creator has paused their emails (T32): what we start ourselves. Not what
   * someone asked for, such as the launch email, nor what goes to people who are no creator yet.
   */
  pausable: boolean;
}

/** Every kind of message we send, its switch and its sending stream (plan 3.7). */
export const MESSAGE_KINDS = {
  /** E1-E3 (plan 11.2). */
  lead: { category: 'lead_mail', stream: 'lead', pausable: false },
  /** The answer to a lead who wrote that they want in (plan 11.3). */
  lead_reply: { category: 'lead_mail', stream: 'lead', pausable: false },
  /**
   * A founder's own answer to what someone wrote to us (plan 11.3, P22): mail they asked for, so
   * it has no switch. `sendPolicy` still stops it for whoever has asked us to stop since.
   */
  answer: { category: null, stream: 'transactional', pausable: false },
  /**
   * A founder's answer to somebody who wrote to support about what they have here (plan 14.1). It
   * is about their own purchase or account, so an unsubscribe does not stop it, as with a receipt.
   */
  support: { category: null, stream: 'transactional', pausable: false },
  /** The notify-me launch email (plan 9.5). */
  launch: { category: 'lead_mail', stream: 'lead', pausable: false },
  /** Playtest builds for eligible creators (T36). */
  playtest_invite: { category: 'lead_mail', stream: 'lead', pausable: true },
  /** Agent nudges, the missing-link email included (plan 10.4, 11.4). */
  nudge: { category: 'nudges', stream: 'transactional', pausable: true },
  /** Asking a creator to invite others (plan 12). */
  invite_ask: { category: 'nudges', stream: 'transactional', pausable: true },
  /** After-stream recaps (plan 9.10). */
  recap: { category: 'recaps', stream: 'transactional', pausable: true },
  /** Purchase receipts and refund confirmations. */
  receipt: { category: null, stream: 'transactional', pausable: false },
  /** Payout sent, first sale cleared, bank details needed. */
  payout_notice: { category: null, stream: 'transactional', pausable: false },
  /** A sign-in code the person just asked for. */
  sign_in_code: { category: null, stream: 'transactional', pausable: false },
  /** A confirmation the person just asked for (double opt-in, a bank-detail change). */
  confirm: { category: null, stream: 'transactional', pausable: false },
  /** Notices that protect the account, such as "your bank details changed" (plan 13). */
  security_notice: { category: null, stream: 'transactional', pausable: false },
  /**
   * Notices about our terms and decisions about somebody's account: a hold, a warning, a
   * suspension, a closing (Creator Terms 26.1 (d), 34.6). The dashboard shows them too.
   */
  account_notice: { category: null, stream: 'transactional', pausable: false },
  /** Founder alerts (plan 3.8). */
  founder_alert: { category: null, stream: 'transactional', pausable: false },
} as const satisfies Record<string, KindRule>;

export type MessageKind = keyof typeof MESSAGE_KINDS;

/**
 * Mail somebody waits for: what they have just asked for or bought, an answer to them, and a
 * notice that protects their account. It is sent before everything else that is queued, so a wave
 * of invitations or a run of payout notices never holds it up.
 */
const AWAITED: ReadonlySet<MessageKind> = new Set([
  'confirm',
  'sign_in_code',
  'receipt',
  'lead_reply',
  'answer',
  'support',
  'security_notice',
]);
export const isAwaited = (kind: MessageKind): boolean => AWAITED.has(kind);

/**
 * Of all the mail that is queued, that with the highest number goes first. A sign-in code goes before
 * anything else: nobody can buy a game before it has come, and it does not work for long.
 */
export const mailPriority = (kind: MessageKind): number =>
  kind === 'sign_in_code' ? 2 : isAwaited(kind) ? 1 : 0;

/** The kinds a `messages` row records (plan 4.1). */
export type StoredMessageKind = 'sequence' | 'nudge' | 'service' | 'recap' | 'launch' | 'reply';

/**
 * How a kind of mail is recorded in `messages` (plan 4.1, 11.4): E1-E3 are the sequence, an answer
 * to someone who wrote to us is a reply, any other message the agent starts to a creator is a
 * nudge, and the rest are service messages. A nudge has to pass the message gate (`canSendNudge`);
 * the others are asked only this policy. An invitation to a playtest is no nudge (Creator Terms
 * 26.3 (d)). Founder alerts go to the founders, not to a lead or creator, and are never queued as
 * messages.
 */
export const STORED_MESSAGE_KIND = {
  lead: 'sequence',
  lead_reply: 'reply',
  answer: 'reply',
  support: 'service',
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
  account_notice: 'service',
  founder_alert: null,
} as const satisfies Record<MessageKind, StoredMessageKind | null>;

/** The kinds that are nudges: what we start ourselves, one in 14 days at most (T32). */
export type NudgeKind = {
  [Kind in MessageKind]: (typeof STORED_MESSAGE_KIND)[Kind] extends 'nudge' ? Kind : never;
}[MessageKind];

export const isNudge = (kind: MessageKind): kind is NudgeKind =>
  STORED_MESSAGE_KIND[kind] === 'nudge';

export type SuppressionReason = 'unsubscribe' | 'bounce' | 'complaint' | 'manual';

/** What we know about an address when deciding to send. */
export interface RecipientState {
  suppression: SuppressionReason | null;
  /** null or missing: the default, on. */
  preferences: Partial<Record<PreferenceCategory, boolean | null>>;
  /** The address is a creator's who has paused their emails, and the pause is not over. */
  paused?: boolean;
  /** When they last told us to stop, after an unsubscribe. */
  unsubscribedAt?: Date | null;
  /**
   * On a notify-me list (9.5): the sign-up is confirmed, and no unsubscribe or switch turned off
   * has come since. Missing: on none.
   */
  onLaunchList?: boolean;
}

/** What a switch shows: the choice made, else the default, which is off after an unsubscribe. */
export const switchIsOn = (
  category: PreferenceCategory,
  state: Pick<RecipientState, 'suppression' | 'preferences'>,
): boolean => state.preferences[category] ?? state.suppression !== 'unsubscribe';

/** How long one press of "Pause emails for 30 days" lasts (T32, design 7.3, 9.1). */
export const EMAIL_PAUSE_DAYS = 30;

/** When a pause that starts now ends. */
export const pauseEnd = (now: Date): Date =>
  new Date(now.getTime() + EMAIL_PAUSE_DAYS * 24 * 60 * 60 * 1000);

export type SendDecision =
  | { send: true }
  | {
      send: false;
      reason: Exclude<SuppressionReason, 'unsubscribe'> | 'unsubscribed' | 'opted_out' | 'paused';
    };

/** Whether a kind is commercial: it has a switch, and carries the unsubscribe link and header. */
export const isCommercial = (kind: MessageKind): boolean => MESSAGE_KINDS[kind].category !== null;

/**
 * Whether to send `kind` to an address in `state`:
 * - a bounce, complaint or manual suppression stops every kind;
 * - the launch email goes to everybody on its list and nobody else: who confirmed a sign-up asked
 *   for it after whatever they had turned off before;
 * - a switched-off kind stops;
 * - after an unsubscribe, a kind with a switch goes only if that switch was turned back on;
 * - while a creator's pause lasts, nothing goes that we start ourselves (`pausable`);
 * - an answer to what someone wrote goes after an unsubscribe only when they wrote after it
 *   (`askedAt`): a question is no wish for the rest of our mail, and a stop ends the talk;
 * - receipts, payout notices, requested codes and confirmations, security notices, notices about
 *   our terms or their account and founder alerts have no switch and go.
 */
export function sendPolicy(
  kind: MessageKind,
  state: RecipientState,
  /** For an `answer`: when they wrote what it answers. */
  askedAt: Date | null = null,
): SendDecision {
  const { suppression } = state;
  if (suppression === 'bounce' || suppression === 'complaint' || suppression === 'manual') {
    return { send: false, reason: suppression };
  }
  if (kind === 'answer' && suppression === 'unsubscribe') {
    const { unsubscribedAt } = state;
    const wroteAfter = askedAt && unsubscribedAt && unsubscribedAt < askedAt;
    return wroteAfter ? { send: true } : { send: false, reason: 'unsubscribed' };
  }
  if (kind === 'launch') {
    return state.onLaunchList ? { send: true } : { send: false, reason: 'unsubscribed' };
  }
  const { category } = MESSAGE_KINDS[kind];
  if (category === null) return { send: true };
  const choice = state.preferences[category] ?? null;
  if (suppression === 'unsubscribe' && choice !== true) {
    return { send: false, reason: 'unsubscribed' };
  }
  if (choice === false) return { send: false, reason: 'opted_out' };
  if (state.paused && MESSAGE_KINDS[kind].pausable) return { send: false, reason: 'paused' };
  return { send: true };
}
