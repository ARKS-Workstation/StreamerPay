import type { Keyring } from './keys';
import { channelUrlHint, channelUrlsInText } from './lead-import';
import { FOUNDER_REASONS, type Confidence, type FounderReason } from './model-answers';
import { readUnsubscribeToken } from './unsubscribe';

/**
 * The rules for replies to our emails (plan 11.3).
 */

/**
 * Whether the server that received a reply stands by its `From` address (its DMARC check): anyone
 * can write any address there. `none` is common for small domains, which publish no policy.
 */
export const SENDER_CHECKS = ['pass', 'fail', 'none'] as const;
export type SenderCheck = (typeof SENDER_CHECKS)[number];

/** Why a program, not a person, sent a message, by its headers. */
export type AutomaticMail = 'bounce' | 'auto_reply' | 'list';

/** The token of a link of ours (`?t=<version>.<sealed claims>`), also as mail filters rewrite it. */
const LINK_TOKEN = /((?:[?&]|%3F|%26)t(?:=|%3D))(\d{1,4}\.[A-Za-z0-9_-]{40,400})/gi;

/**
 * The text without the tokens in links of ours that came back in a quote: a reply is read by a
 * model and by people, and neither needs a link that acts for the lead.
 */
export const withoutLinkTokens = (text: string): string => text.replace(LINK_TOKEN, '$1…');

/** The most links of ours that are read in one message. */
const LINKS_READ = 20;

/**
 * Whom our emails quoted in a message were sent to, by the unsubscribe links in them. Someone who
 * answers from another address than the one we wrote to still means that one, and whoever holds
 * the link may use it.
 */
export function quotedRecipients(keyring: Keyring, message: string): string[] {
  const recipients = new Set<string>();
  let read = 0;
  for (const [, , token] of message.matchAll(LINK_TOKEN)) {
    if ((read += 1) > LINKS_READ) break;
    const recipient = readUnsubscribeToken(keyring, token);
    if (recipient !== null) recipients.add(recipient);
  }
  return [...recipients];
}

/** What a reply can be (11.3 step 4): the model picks one, and a founder can correct it. */
export const REPLY_CATEGORIES = [
  'interested',
  'question',
  'sent_channel_link',
  'not_a_streamer',
  'unsubscribe',
  'hostile',
  'auto_reply',
  'other',
] as const;
export type ReplyCategory = (typeof REPLY_CATEGORIES)[number];

/**
 * What a reply can be about, whatever it is. The first four are for a founder (11.3 step 5, and a
 * request about someone's own data, which the law gives a deadline); the others sort questions for
 * the answer bank.
 */
export const REPLY_TOPICS = [
  'money_dispute',
  'legal',
  'press',
  'privacy',
  'earnings',
  'payouts',
  'joining',
  'games',
  'code_and_links',
  'referrals',
  'account',
  'company',
] as const;
export type ReplyTopic = (typeof REPLY_TOPICS)[number];

/**
 * What the answer bank has answers about (11.3): everything but a dispute about money, a legal
 * matter and the press, which a founder answers without one.
 */
export const ANSWER_TOPICS = [
  'earnings',
  'payouts',
  'joining',
  'games',
  'code_and_links',
  'referrals',
  'account',
  'company',
  'privacy',
] as const satisfies readonly ReplyTopic[];
export type AnswerTopic = (typeof ANSWER_TOPICS)[number];

/** Where the person who wrote stands with us: all that the model is told about them (step 3). */
export const REPLY_STAGES = ['invited', 'engaged', 'signed_up', 'closed', 'stranger'] as const;
export type ReplyStage = (typeof REPLY_STAGES)[number];

/** What the classifier found, by the names `inbound_replies.classification` holds it under. */
export interface ReplyClassification {
  category: ReplyCategory;
  channel_urls: readonly string[];
  question_topics: readonly ReplyTopic[];
  needs_human: boolean;
  confidence: Confidence;
  summary: string;
}

/** The most channel links kept from one reply. */
const CHANNELS_KEPT = 5;
/** The longest summary the table takes. */
const SUMMARY_MAX = 200;

/** A channel link without its scheme and `www.`, in one case: the same channel, however written. */
const channelKey = (url: string) => url.replace(/^https:\/\/(?:www\.|m\.)?/, '').toLowerCase();

/** An email address, or a link with or without its scheme: mail programs make both clickable. */
const ADDRESS_OR_LINK =
  /[^\s<>]+@[^\s<>]+|(?:https?:\/\/|www\.)\S+|(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}(?:\/\S*)?/giu;

/** One short line, without addresses, links or anything that is not text. */
function summaryLine(summary: string): string {
  const line = summary
    .slice(0, 1_000)
    .replace(ADDRESS_OR_LINK, '…')
    .replace(/[\p{Cf}\p{Cs}]/gu, '')
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim();
  if (line.length <= SUMMARY_MAX) return line;
  return `${line.slice(0, SUMMARY_MAX - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

/**
 * What may be kept of what the model said about a reply. Its links are kept only when they are a
 * channel's and the person wrote them, as they wrote them, so it can neither make one up nor
 * change one. Its summary reads as our own words, so it may not pass on a link or an address that
 * the writer put there.
 */
export function keptClassification(said: ReplyClassification, text: string): ReplyClassification {
  const written = new Map(channelUrlsInText(text).map((url) => [channelKey(url), url]));
  const channels = said.channel_urls.flatMap((link) => {
    const url = channelUrlHint(link);
    return (url === null ? undefined : written.get(channelKey(url))) ?? [];
  });
  return {
    category: said.category,
    channel_urls: [...new Set(channels)].slice(0, CHANNELS_KEPT),
    question_topics: [...new Set(said.question_topics)],
    needs_human: said.needs_human,
    confidence: said.confidence,
    summary: summaryLine(said.summary),
  };
}

/** Who wrote a reply, as far as we know: a lead, a streamer who signed up, or nobody we know. */
export type ReplySender = 'lead' | 'creator' | 'unknown';

/** A reply that was sorted, as far as it decides what happens next. */
export interface SortedReply {
  category: ReplyCategory;
  topics: readonly ReplyTopic[];
  /** Why the answer alone settles nothing (P23), or null when code may act on it. */
  doubt: FounderReason | null;
  from: ReplySender;
  senderCheck: SenderCheck;
  /** It quotes an email of ours, which says whom we wrote to. */
  quotesUs: boolean;
  /**
   * Its subject names a conversation with support that it did not get into, since it comes from
   * another address or fails its check (14.1).
   */
  namesSupport: boolean;
  /**
   * Their account is closed, and we have kept this address while something is on its way to them:
   * their last payout, or a refund (policy 23.1).
   */
  waits: boolean;
}

/** What code does about a reply. */
export interface ReplyActions {
  /** Stop writing to them. */
  stop: boolean;
  /** A person wrote to us: a fast signal (T34), which ends a lead's sequence (11.7). */
  engaged: boolean;
  /** Keep the channel they sent with the lead. */
  channel: boolean;
  /** Answer with the sign-in button. */
  invite: boolean;
  /** Close the lead: they do not stream. */
  close: boolean;
  /** Why a founder must see it, in the words the queue shows; null when nothing is left to do. */
  founder: string | null;
}

/** What only a founder deals with, whatever else the reply says; the most pressing first. */
const FOUNDER_TOPICS = [
  ['legal', 'It is about a legal matter'],
  ['press', 'It is from the press'],
  ['privacy', 'They ask about their personal data'],
  ['money_dispute', 'They dispute what we paid or charged them'],
] as const satisfies readonly (readonly [ReplyTopic, string])[];

/** Why the category itself leaves a reply to a founder; null where code does all there is to do. */
function leftToFounder(reply: SortedReply): string | null {
  const { category, from, senderCheck, quotesUs, namesSupport, waits } = reply;
  // It may well be what we asked them for to send the money again, whatever it looks like.
  if (waits) return 'They closed their account, and something is still on its way to them';
  // Nobody we know, in no answer to us.
  const stranger = from === 'unknown' && !quotesUs;
  switch (category) {
    case 'auto_reply':
      return null;
    case 'unsubscribe':
      // The address they wrote from is stopped, and it is not the one that gets our emails.
      return stranger
        ? 'They want no more mail, and we do not know which address we write to'
        : null;
    case 'question':
      return 'They ask a question';
    case 'hostile':
      return 'They are angry with us';
    case 'other':
      if (from === 'unknown' && namesSupport) {
        return 'It names a conversation with support, but does not come from its address';
      }
      // What is left of a stranger's mail once every other category is taken out is advertising.
      return stranger ? null : 'It fits no category';
    case 'interested':
    case 'sent_channel_link':
    case 'not_a_streamer':
      if (from === 'creator') return 'A streamer who has signed up wrote back';
      if (from === 'unknown') return 'Someone we do not know wrote to us';
      return senderCheck === 'fail' ? 'Their address could not be verified' : null;
  }
}

/**
 * What a sorted reply leads to (plan 11.3 step 5): the table there, applied by code. The model
 * only sorts, so nothing it writes can ask for more than this. Every reply a person wrote ends in
 * something done for them here, or before a founder.
 *
 * A request to stop is followed whatever the doubt: a wrong stop costs an email, a missed one a
 * promise. Everything else waits for a founder when the answer is in doubt (P23), and nothing is
 * changed for a lead on the word of a sender whose address fails its check, since anyone can write
 * any address there. We only email people who signed up or left us their address (T29), so a
 * stranger is never answered from here.
 */
export function replyActions(reply: SortedReply): ReplyActions {
  const { category, doubt, from, senderCheck, topics } = reply;
  const topic = FOUNDER_TOPICS.find(([name]) => topics.includes(name));
  const founder = topic?.[1] ?? (doubt ? FOUNDER_REASONS[doubt] : leftToFounder(reply));
  // A guess at the category is also a guess at whether a person wrote it.
  const engaged = category !== 'auto_reply' && doubt !== 'low_confidence' && senderCheck !== 'fail';
  const lead = engaged && from === 'lead';
  const wantsIn = category === 'interested' || category === 'sent_channel_link';
  return {
    stop: category === 'unsubscribe',
    engaged,
    channel: lead && (wantsIn || category === 'question'),
    invite: lead && wantsIn && founder === null,
    close: lead && category === 'not_a_streamer' && founder === null,
    founder,
  };
}

/**
 * Whether the model drafts an answer to a reply, from the answer bank, for a founder to send (P22):
 * to a question from someone we may write to. One about money in dispute, a legal matter or the
 * press gets none, unless the founder who read it says that it is a question.
 */
export function wantsDraft(reply: {
  /** The model's category and topics; null when it sorted nothing. */
  sorted: Pick<ReplyClassification, 'category' | 'question_topics'> | null;
  /** A founder's category, which replaces the model's. */
  label: ReplyCategory | null;
  from: ReplySender;
}): boolean {
  const { sorted, label, from } = reply;
  if (from === 'unknown') return false;
  if (label) return label === 'question';
  const answerable: ReadonlySet<ReplyTopic> = new Set(ANSWER_TOPICS);
  return (
    sorted?.category === 'question' &&
    sorted.question_topics.every((topic) => answerable.has(topic))
  );
}
