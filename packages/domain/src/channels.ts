/**
 * A streamer's channel and videos as our public pages show them (plan 9.9, Creator Terms 24.2):
 * their names, and the addresses of their own pages on their platform.
 */

/** A Twitch login: the channel's name as its address writes it. */
const TWITCH_LOGIN = /^[a-z0-9_]{1,25}$/;

/** `name` as a Twitch login, or null when it cannot be one: then nothing links to it. */
export function readTwitchLogin(name: string): string | null {
  const login = name.toLowerCase();
  return TWITCH_LOGIN.test(login) ? login : null;
}

export interface ChannelAddress {
  platform: 'twitch' | 'youtube';
  platformChannelId: string;
  /** Twitch only: its addresses have the login, never the ID. */
  login: string | null;
}

/** A channel's own page on its platform; null for a Twitch channel whose login we don't know. */
export function channelPageUrl({
  platform,
  platformChannelId,
  login,
}: ChannelAddress): string | null {
  if (platform === 'youtube') {
    return `https://www.youtube.com/channel/${encodeURIComponent(platformChannelId)}`;
  }
  return login && `https://www.twitch.tv/${login}`;
}

/**
 * Characters nobody sees: controls, the marks that turn the words after them the other way, and
 * the fillers that pass for letters. Not the joiners (U+200C, U+200D), which some scripts and
 * emoji are written with.
 */
const UNSEEN =
  /[\p{Cc}\p{Co}\p{Cs}\u{AD}\u{061C}\u{115F}\u{1160}\u{200B}\u{200E}\u{200F}\u{2028}-\u{202E}\u{2060}-\u{206F}\u{2800}\u{3164}\u{FEFF}\u{FFA0}]/gu;

/** Marks piled on one letter until they cover the lines around it; no writing needs five. */
const PILED_MARKS = /(\p{M}{4})\p{M}+/gu;

/**
 * A channel's name as we write it in a sentence. The platforms let a name hold nearly anything, so
 * what could hide or turn around the words beside it goes. Null when nothing is left to read.
 */
export function shownChannelName(raw: string | null): string | null {
  const name = (raw ?? '')
    .replace(/\s+/gu, ' ')
    .replace(UNSEEN, '')
    .replace(/ {2,}/gu, ' ')
    .normalize('NFC')
    .replace(PILED_MARKS, '$1')
    .trim();
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(name) ? name : null;
}

/**
 * What we call a streamer: the name of the first channel they proved, or of the next one whose name
 * can be read, or their handle.
 */
export const streamerName = (
  channels: readonly { displayName: string | null }[],
  handle: string,
): string =>
  channels.map(({ displayName }) => shownChannelName(displayName)).find((name) => name !== null) ??
  handle;

/** A video's title, which its platform checks no more than a channel's name. */
export const shownVideoTitle = shownChannelName;

/** A video's own page on YouTube. */
export const videoPageUrl = (videoId: string): string =>
  `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
