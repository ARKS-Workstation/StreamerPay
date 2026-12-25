import { randomInt } from 'node:crypto';

/**
 * The YouTube channel check (plan 9.1, T35, design 7.3): a creator pastes their channel's link,
 * and a short code they put in the channel's description proves it is theirs. Here is what needs
 * no network: reading the link, making the code, and finding it in a description.
 */

/** What a pasted link names, in the form YouTube's `channels.list` looks it up by. */
export type YouTubeChannelRef =
  | { by: 'id'; id: string }
  /** A handle (`@maya`), or a name YouTube may know as a handle or as an old username. */
  | { by: 'name'; name: string; first: 'handle' | 'username' };

const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;

/** YouTube's own pages at the first path segment: none of them is a channel's name. */
const NOT_CHANNELS = new Set([
  'about',
  'account',
  'clip',
  'embed',
  'feed',
  'gaming',
  'hashtag',
  'live',
  'playlist',
  'post',
  'premium',
  'redirect',
  'results',
  'shorts',
  't',
  'v',
  'watch',
]);

/** Handles and custom names: letters and digits of any script, and `_ - . ·` inside them. */
const NAME = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}_.·-]{1,98}[\p{L}\p{M}\p{N}_-]$/u;

function named(raw: string, first: 'handle' | 'username'): YouTubeChannelRef | null {
  try {
    const name = decodeURIComponent(raw).normalize('NFC');
    return NAME.test(name) ? { by: 'name', name, first } : null;
  } catch {
    // A stray `%`: no channel's address has one.
    return null;
  }
}

/**
 * The channel a pasted link names (design 7.3): `youtube.com/@handle`, `/channel/UC…`, a custom
 * URL (`/c/Name` or `/Name`) or an old `/user/Name`, from any page of the channel, with or without
 * `https://`, `www.` or `m.`; or just the handle or the channel ID. Null for anything else, a
 * video's link included. Nothing here is fetched.
 */
export function readChannelLink(pasted: string): YouTubeChannelRef | null {
  const text = pasted.trim();
  if (text === '' || text.length > 500 || /\s/.test(text)) return null;
  if (CHANNEL_ID.test(text)) return { by: 'id', id: text };
  if (text.startsWith('@')) return named(text.slice(1), 'handle');
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!/^(?:(?:www|m)\.)?youtube\.com$/.test(url.hostname)) return null;
  const [head = '', next = ''] = url.pathname.split('/').filter(Boolean);
  if (head.startsWith('@')) return named(head.slice(1), 'handle');
  if (/^%40/i.test(head)) return named(head.slice(3), 'handle');
  switch (head.toLowerCase()) {
    case 'channel':
      return CHANNEL_ID.test(next) ? { by: 'id', id: next } : null;
    case 'c':
      return named(next, 'handle');
    case 'user':
      return named(next, 'username');
  }
  return NOT_CHANNELS.has(head.toLowerCase()) ? null : named(head, 'handle');
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** What stands before a video's ID in the path of its address: `/shorts/<id>`. */
const BEFORE_VIDEO = new Set(['shorts', 'live', 'embed', 'v']);

/**
 * The ID of the video a pasted link names (plan 10.2): its page, its short link, a Short, a live
 * stream or its page in YouTube Studio, with or without `https://`; or just the ID. Null for
 * anything else, a channel's link included. Nothing here is fetched.
 */
export function readVideoLink(pasted: string): string | null {
  const text = pasted.trim();
  if (text === '' || text.length > 500 || /\s/.test(text)) return null;
  if (VIDEO_ID.test(text)) return text;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const [head = '', next = ''] = url.pathname.split('/').filter(Boolean);
  const named = (): string | null => {
    if (url.hostname === 'youtu.be') return head;
    if (url.hostname === 'studio.youtube.com') return head === 'video' ? next : null;
    if (!/^(?:(?:www|m|music)\.)?youtube\.com$/.test(url.hostname)) return null;
    if (head === 'watch') return url.searchParams.get('v');
    return BEFORE_VIDEO.has(head) ? next : null;
  };
  const id = named();
  return id !== null && VIDEO_ID.test(id) ? id : null;
}

/** Letters and digits nobody confuses on a screen: no I, L, O, U, 0 or 1. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';

/** A description code such as `SP-7K2Q` (plan 9.1). Public once pasted, so it is no secret. */
export function newDescriptionCode(pick: (below: number) => number = randomInt): string {
  let code = '';
  for (let i = 0; i < 4; i += 1) code += CODE_ALPHABET[pick(CODE_ALPHABET.length)] ?? 'A';
  return `SP-${code}`;
}

/** The form of a description code, as the database checks it too. */
export const DESCRIPTION_CODE_PATTERN = /^SP-[ABCDEFGHJKMNPQRSTVWXYZ2-9]{4}$/;

/**
 * Whether a channel's description carries the code, anywhere, in any case, with whatever dash the
 * phone's keyboard made of the hyphen, or none; but not as part of a longer word.
 */
export function descriptionHasCode(description: string, code: string): boolean {
  if (!DESCRIPTION_CODE_PATTERN.test(code)) return false;
  const text = description
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, '');
  const letters = code.slice(3);
  return new RegExp(`(?<![A-Z0-9])SP[\\p{Pd}\\s]?${letters}(?![A-Z0-9])`, 'u').test(text);
}
