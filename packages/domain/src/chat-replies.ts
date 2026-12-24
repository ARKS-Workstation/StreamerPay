import { CHAT_REPLY_LIMIT, formatShare, type Terms } from '@sp/config';

import { shownChannelName } from './channels';
import { plainLetters } from './codes';
import { chatDisclosure, chatInviteDisclosure } from './disclosure';
import { creatorPagePath, gamePath } from './game-links';
import { invitePath } from './invites';
import { JOIN_PATH } from './lead-token';

/**
 * What a streamer's chat bot answers to `!game`, `!code` and `!earn` (plan 9.8, design 8.5): one
 * line of plain ASCII, because some bots mangle anything else, under 200 characters, with the
 * answer first and what the streamer earns last. Where the longest names make a line too long, a
 * shorter form of it takes its place, and never without the disclosure or "after sales tax and
 * card fees".
 */

/** The commands we answer (`command_hits.command`). */
export const CHAT_COMMANDS = ['game', 'code', 'earn'] as const;
export type ChatCommand = (typeof CHAT_COMMANDS)[number];

/** The streamer whose code a command asks about. */
export interface ChatStreamer {
  /** As `chatName` gives it. */
  name: string;
  /** Their primary code. */
  code: string;
  handle: string;
  /** Whether anybody can open their own page. */
  hasPage: boolean;
}

/** The game a streamer shows, or showed last. */
export interface ChatGame {
  slug: string;
  title: string;
  /** Whether it is on their stream now. */
  live: boolean;
  /** Nobody can buy it yet. */
  preLaunch: boolean;
}

/** The longest name a reply writes: as long as a name on Twitch can be. */
const NAME_MAX = 25;

/**
 * Words in plain ASCII; null when they have letters of another script, which would leave a gap,
 * or nothing to read at all. Emoji and other signs just go.
 */
function plainWords(text: string): string | null {
  const plain = plainLetters(text.replace(/[\u00a9\u00ae\u2122]/g, ''))
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-');
  if (/[\p{L}\p{N}]/u.test(plain.replace(/[ -~]/g, ''))) return null;
  const words = plain
    .replace(/[^ -~]/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  return /[A-Za-z0-9]/.test(words) ? words : null;
}

/** Cut to `max` characters, at the end of a word when that keeps at least half of it. */
function cut(words: string, max: number): string {
  if (words.length <= max) return words;
  const end = words.lastIndexOf(' ', max);
  return words.slice(0, end >= max / 2 ? end : max).replace(/[^A-Za-z0-9]+$/, '');
}

/** A streamer's channel, as far as a reply writes its name. */
export interface ChatChannel {
  displayName: string | null;
  /** Twitch only. */
  login: string | null;
}

/**
 * What a reply calls the streamer: the name of their first channel in plain ASCII, or its Twitch
 * login when it can't be written like that, and so on through their channels; at last their
 * handle. A name never starts with a sign, which could make the bot's line a command of its own.
 */
export function chatName(channels: readonly ChatChannel[], handle: string): string {
  for (const { displayName, login } of channels) {
    const words = plainWords(shownChannelName(displayName) ?? '')?.replace(/^[^A-Za-z0-9_("]+/, '');
    const name = (words && cut(words, NAME_MAX)) || login;
    if (name) return name;
  }
  return handle;
}

/** The first of `replies` that is short enough, or else `last`. */
const fitting = (replies: readonly string[], last: string): string =>
  replies.find((reply) => reply.length < CHAT_REPLY_LIMIT) ?? last;

/** The replies on this site, with the terms in force. */
export function chatReplies(
  origin: string,
  { creator_bps, code_discount_bps }: Pick<Terms, 'creator_bps' | 'code_discount_bps'>,
) {
  const { host } = new URL(origin);
  const share = `${formatShare(creator_bps)} of each sale after sales tax and card fees`;
  const off = `${formatShare(code_discount_bps)} off`;

  /** `!code`: what the code does, and the page that has it applied. */
  const code = (streamer: ChatStreamer, preLaunch: boolean): string => {
    const { name, handle, hasPage } = streamer;
    const games = `any of our games${preLaunch ? " once they're out" : ''}`;
    const link = `${host}${hasPage ? creatorPagePath(handle) : ''}`;
    return `Use code ${streamer.code} for ${off} ${games}: ${link} ${chatDisclosure(name)}`;
  };

  return {
    code,

    /**
     * `!game`: the game on their stream, or the one they showed last, through their link; their
     * page when there is none. `preLaunch` is whether no game at all can be bought yet.
     */
    game: (streamer: ChatStreamer, game: ChatGame | null, preLaunch: boolean): string => {
      const { name, handle, hasPage } = streamer;
      const earns = chatDisclosure(name);
      const page = hasPage
        ? `${name}'s games, code applied: ${host}${creatorPagePath(handle)} ${earns}`
        : code(streamer, preLaunch);
      const title = game && plainWords(game.title);
      if (!title) return page;
      const says = `${name} ${game.live ? 'is playing' : 'last played'} ${title}`;
      const offer = `Code ${streamer.code} gets you ${off}${game.preLaunch ? " once it's out" : ''}`;
      const link = `${host}${gamePath(game.slug, { code: streamer.code })}`;
      const stop = /[.!?]$/.test(title) ? '' : '.';
      return fitting(
        [`${says}${stop} ${offer}: ${link} ${earns}`, `${says}: ${link} ${earns}`],
        page,
      );
    },

    /**
     * `!earn`: how to join, through the invite link of a streamer who has one that works. For
     * anybody else it is the plain sign-up page, from which nobody earns.
     */
    earn: (inviter: Pick<ChatStreamer, 'name' | 'code'> | null): string => {
      if (!inviter) return `Stream our games, get ${share}. Free to join: ${host}${JOIN_PATH}`;
      const link = `${host}${invitePath(inviter.code)}`;
      const earns = chatInviteDisclosure(inviter.name);
      return fitting(
        [`Stream our games, get ${share}. Join via ${inviter.name}: ${link} ${earns}`],
        `Get ${share} on our games. Join: ${link} ${earns}`,
      );
    },

    /** To `!game` and `!code` with a code that nobody can use, whatever the reason is. */
    noCode: `This code does not work right now. Our games: ${host}`,
  };
}

export type ChatReplies = ReturnType<typeof chatReplies>;
