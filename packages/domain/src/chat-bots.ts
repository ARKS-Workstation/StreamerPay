import type { ChatCommand } from './chat-replies';

/** The two chat bots that streamers can add our commands to (plan 9.8, design 7.2). */

/** Where a bot asks for the reply to a command: `/chat/MAYA/game`. */
export const chatPath = (code: string, command: ChatCommand): string =>
  `/chat/${encodeURIComponent(code)}/${command}`;

/** What a streamer types in their own chat to have the bot answer `!command` with what `url` says. */
export const CHAT_BOTS = {
  nightbot: {
    name: 'Nightbot',
    line: (command: ChatCommand, url: string) => `!commands add !${command} $(urlfetch ${url})`,
  },
  streamelements: {
    name: 'StreamElements',
    line: (command: ChatCommand, url: string) => `!command add !${command} \${customapi.${url}}`,
  },
} as const;

export type ChatBot = keyof typeof CHAT_BOTS;

/** A channel, by the ID its platform knows it by. */
export interface PlatformChannel {
  platform: 'twitch' | 'youtube';
  platformChannelId: string;
}

/**
 * The channel that Nightbot asks from, out of its `Nightbot-Channel` header, which is written like
 * the end of an address: `name=maya&displayName=Maya&provider=twitch&providerId=7001`. Null when
 * the header is not there, or does not say which channel. Nightbot does not sign it.
 */
export function readNightbotChannel(header: string | undefined): PlatformChannel | null {
  if (!header || header.length > 1000) return null;
  const said = new URLSearchParams(header);
  // Written twice, it says nothing.
  const only = (name: string) => {
    const values = said.getAll(name);
    return values.length === 1 ? values[0] : undefined;
  };
  const platform = only('provider');
  const platformChannelId = only('providerId');
  if ((platform !== 'twitch' && platform !== 'youtube') || !platformChannelId) return null;
  return { platform, platformChannelId };
}
