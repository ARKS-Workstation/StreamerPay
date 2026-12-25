import { terms } from '@sp/config';
import {
  ANSWER_TEMPLATE_ID,
  BANK_DETAILS_TEMPLATE_ID,
  EMAIL_CHANGE_TEMPLATE_ID,
  FIRST_SALE_CLEARED_TEMPLATE_ID,
  LAUNCH_TEMPLATE_ID,
  LINK_FIX_TEMPLATE_ID,
  NO_SALE_TEMPLATE_ID,
  NEWS_TEMPLATE_ID,
  NOTICE_TEMPLATE_ID,
  NOTIFY_CONFIRM_TEMPLATE_ID,
  CAME_BACK_TEMPLATE_ID,
  PAYOUT_DETAILS_TEMPLATE_ID,
  PAYOUT_PAID_TEMPLATE_ID,
  PLAYTEST_TEMPLATE_IDS,
  RECAP_TEMPLATE_ID,
  RECEIPT_TEMPLATE,
  REFUND_FAILED_TEMPLATE,
  REFUND_TEMPLATE,
  REPLY_SIGN_IN_TEMPLATE_ID,
  SEQUENCE_TEMPLATE_IDS,
  SIGN_IN_CODE_TEMPLATE_ID,
  STALL_TEMPLATE_ID,
  SUPPORT_TEMPLATE_ID,
  type HistoryEmail,
  type HistoryReply,
  type MessageCancelReason,
  type PersonEvent,
} from '@sp/db';

/**
 * What went between us and somebody, in words for the console (plan 14.2): the emails, why one did
 * not go, what came of it, and the stages of the funnel (11.7). What this list does not know yet
 * is shown by its own name.
 */

const EMAIL_NAMES: Readonly<Record<string, string>> = {
  [SEQUENCE_TEMPLATE_IDS[1]]: 'E1',
  [SEQUENCE_TEMPLATE_IDS[2]]: 'E2',
  [SEQUENCE_TEMPLATE_IDS[3]]: 'E3',
  [REPLY_SIGN_IN_TEMPLATE_ID]: 'Sign-in email',
  [NOTIFY_CONFIRM_TEMPLATE_ID]: 'Link to confirm the launch email',
  [ANSWER_TEMPLATE_ID]: 'Our answer',
  [NOTICE_TEMPLATE_ID]: 'Notice about their account',
  [NEWS_TEMPLATE_ID]: 'Notice about our policy or a game',
  [EMAIL_CHANGE_TEMPLATE_ID]: 'Link to confirm a new address',
  [LINK_FIX_TEMPLATE_ID]: 'Link missing on a stream or a video',
  [NO_SALE_TEMPLATE_ID]: 'Three streams without a sale',
  [STALL_TEMPLATE_ID]: 'A series of theirs stopped',
  [RECEIPT_TEMPLATE]: 'Receipt',
  [SIGN_IN_CODE_TEMPLATE_ID]: 'Sign-in code',
  [PAYOUT_PAID_TEMPLATE_ID]: 'Payout sent',
  [FIRST_SALE_CLEARED_TEMPLATE_ID]: 'First sale cleared',
  [BANK_DETAILS_TEMPLATE_ID]: 'Bank details needed',
  [RECAP_TEMPLATE_ID]: 'Recap of their streams and videos',
  [REFUND_TEMPLATE]: 'Refund confirmation',
  [REFUND_FAILED_TEMPLATE]: 'Refund that did not reach them',
  [PLAYTEST_TEMPLATE_IDS.invite]: 'Playtest invitation',
  [PLAYTEST_TEMPLATE_IDS.moved]: 'New end of a playtest',
  [PLAYTEST_TEMPLATE_IDS.over]: 'Playtest over sooner than told',
  [SUPPORT_TEMPLATE_ID]: 'Our answer from support',
  [LAUNCH_TEMPLATE_ID]: 'Launch email',
  [PAYOUT_DETAILS_TEMPLATE_ID]: 'New bank details',
  [CAME_BACK_TEMPLATE_ID]: 'Closed account open again',
};

const EVENT_NAMES: Readonly<Record<string, string>> = {
  'lead.imported': 'Became a lead',
  'lead.join_clicked': 'Went to sign in from our email',
  'lead.engaged': 'Engaged: wrote to us or signed in',
  'creator.code_issued': 'Signed up and got a code',
  'creator.link_live': 'Their link had its first visitor',
  'creator.activated': 'Active: played our game, with a link that works',
  'creator.first_sale': 'First sale',
  'creator.first_sale_cleared': 'First sale cleared',
  'creator.proven_seller': 'Proven seller: early builds and “Live now” are open to them',
  'creator.first_payout_paid': 'First payout sent',
  'creator.repeat_seller': 'Sold again, with a later stream or video',
  'creator.paused': 'Paused our emails',
  'referral.first_recruit_activated': 'Somebody they invited became active',
};

const SOURCES: Readonly<Record<string, string>> = {
  csv_import: 'CSV import',
  join_click: 'Join page',
  oauth_callback: 'Sign-in',
  reply_classifier: 'Their email',
  sign_up: 'Sign-up',
  dashboard: 'Dashboard',
  console: 'Console',
  visit_logger: 'Their link',
  notify_confirm: 'Launch sign-up',
  activation_check: 'Activation check',
  link_check: 'Link check',
  mark_paid: 'Payout batch',
  settlement: 'A payment',
  clearing: 'End of the refund window',
  repeat_check: 'Sales',
};

/** The name we have for something, or its own. */
const named = (names: Readonly<Record<string, string>>, key: string): string =>
  Object.hasOwn(names, key) ? (names[key] ?? key) : key;

export const emailName = (email: Pick<HistoryEmail, 'templateId'>): string =>
  named(EMAIL_NAMES, email.templateId);
export const eventName = (event: Pick<PersonEvent, 'event'>): string =>
  named(EVENT_NAMES, event.event);
export const eventSource = (event: Pick<PersonEvent, 'source'>): string =>
  named(SOURCES, event.source);

const NOT_SENT: Readonly<Record<MessageCancelReason, string>> = {
  streamer_action: 'They wrote to us, signed in or did something else before it went.',
  unsubscribed: 'They had unsubscribed.',
  opted_out: 'They had turned this kind of email off.',
  bounce: 'An earlier email to them had bounced.',
  complaint: 'They had reported an earlier email as spam.',
  manual: 'One of us had blocked the address.',
  nudge_gap: `The last one went less than ${terms.nudge_min_gap_days} days before.`,
  refused: 'Our own checks or our mail service refused it.',
  not_a_streamer: 'They don’t stream.',
  refused_maybe_sent: 'It was refused, but an earlier try may have arrived.',
  send_failed: 'Every try failed, though one may have arrived.',
  paused: 'Our emails to them were paused.',
  switched_off: 'The kill switch for agent messages was off.',
  account_not_open: 'Their account was suspended or closed.',
  maybe_sent: 'It was stopped, but an earlier try may have arrived.',
  overtaken: 'What it said was no longer so when its turn came.',
};

/** Why an email did not go. The waves' emails are on hold where a creator pauses the others. */
export function notSentWords({ because, kind }: Pick<HistoryEmail, 'because' | 'kind'>): string {
  if (!because) return '';
  if (because === 'paused' && kind === 'sequence') {
    return 'The sequence was on hold, so it was put back.';
  }
  return NOT_SENT[because];
}

const REACTIONS: Readonly<Record<HistoryEmail['reactions'][number], string>> = {
  replied: 'wrote to us',
  signed_in: 'signed in',
  unsubscribed: 'unsubscribed',
  paused: 'paused our emails',
};

/** What came of an email that went: "It bounced. Within 72 hours they signed in." */
export function outcomeWords({
  harm,
  reactions,
}: Pick<HistoryEmail, 'harm' | 'reactions'>): string {
  return [
    ...(harm.includes('bounce') ? ['It bounced.'] : []),
    ...(harm.includes('complaint') ? ['They reported it as spam.'] : []),
    ...(reactions.length > 0
      ? [
          `Within ${terms.fast_signal_hours} hours they ${reactions
            .map((reaction) => REACTIONS[reaction])
            .join(', then ')}.`,
        ]
      : []),
  ].join(' ');
}

const SEALED = 'It cannot be opened with the keys we have.';

/** The words of an email as text to show; null when it has none of its own. */
export const wordsOf = (words: { text: string } | 'sealed' | null): string | null =>
  words === null ? null : words === 'sealed' ? SEALED : words.text || 'The email has no text.';

/** What to know about a reply beside its words. */
export function replyNotes({ senderCheck, words, settled, item }: HistoryReply): string[] {
  const files = words === 'sealed' ? 0 : words.attachments;
  return [
    ...(settled || item?.open ? [] : ['It is still being sorted.']),
    ...(senderCheck === 'fail'
      ? ['The address check failed: someone else may have written it.']
      : senderCheck === 'none'
        ? ['Their mail provider does not say whether they wrote it.']
        : []),
    ...(words !== 'sealed' && words.whole
      ? ['Only quoted mail was found, so all of it is here.']
      : []),
    ...(files > 0
      ? [`${files === 1 ? '1 file' : `${files} files`} came with it, which we do not keep.`]
      : []),
  ];
}
