import { describe, expect, it } from 'vitest';

import { CHAT_BOTS, chatPath, readNightbotChannel } from './chat-bots';

describe('the lines that add our commands to a chat bot (plan 9.8)', () => {
  const url = `https://streamerpay.example${chatPath('MAYA', 'game')}`;

  it('has each bot ask our address, in its own words', () => {
    expect(CHAT_BOTS.nightbot.line('game', url)).toBe(
      '!commands add !game $(urlfetch https://streamerpay.example/chat/MAYA/game)',
    );
    expect(CHAT_BOTS.streamelements.line('game', url)).toBe(
      '!command add !game ${customapi.https://streamerpay.example/chat/MAYA/game}',
    );
  });
});

describe('Nightbot’s channel header (plan 9.8, AT-40)', () => {
  it('names the channel by its platform’s own ID', () => {
    expect(
      readNightbotChannel('name=maya&displayName=Maya%20Plays&provider=twitch&providerId=7001'),
    ).toEqual({ platform: 'twitch', platformChannelId: '7001' });
    expect(
      readNightbotChannel(
        'name=maya&displayName=Maya&provider=youtube&providerId=UCmayamayamayamayamayama',
      ),
    ).toEqual({ platform: 'youtube', platformChannelId: 'UCmayamayamayamayamayama' });
  });

  it.each([
    ['is not there', undefined],
    ['is empty', ''],
    ['names no provider', 'name=maya&providerId=7001'],
    ['names a provider we do not know', 'provider=trovo&providerId=7001'],
    ['has no ID', 'name=maya&provider=twitch'],
    ['has an empty ID', 'provider=twitch&providerId='],
    ['has two IDs', 'provider=twitch&providerId=1&providerId=7001'],
    ['has two providers', 'provider=twitch&provider=youtube&providerId=7001'],
    ['is something else', '{"provider":"twitch","providerId":"7001"}'],
    ['goes on for ever', `provider=twitch&providerId=7001&name=${'a'.repeat(1000)}`],
  ])('says nothing when it %s', (_, header) => {
    expect(readNightbotChannel(header)).toBeNull();
  });
});
