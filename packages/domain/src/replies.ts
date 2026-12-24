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

/**
 * The tokens in links of ours that came back in a quote (`?t=<version>.<sealed claims>`, also as
 * mail filters rewrite them) taken out: a reply is read by a model and by people, and neither
 * needs a link that acts for the lead.
 */
export const withoutLinkTokens = (text: string): string =>
  text.replace(/((?:[?&]|%3F|%26)t(?:=|%3D))\d{1,4}\.[A-Za-z0-9_-]{40,}/gi, '$1…');
