import type { Keyring } from './keys';
import { channelUrlHint, channelUrlsInText } from './lead-import';
import type { Confidence } from './model-answers';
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
