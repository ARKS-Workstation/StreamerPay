import type { Keyring } from './keys';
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
