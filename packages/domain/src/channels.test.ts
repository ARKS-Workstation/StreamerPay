import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  channelPageUrl,
  readTwitchLogin,
  shownChannelName,
  shownVideoTitle,
  streamerName,
  videoPageUrl,
} from './channels';

describe('a channel’s own address (plan 9.9)', () => {
  it('is the login on Twitch, and the ID on YouTube', () => {
    expect(
      channelPageUrl({ platform: 'twitch', platformChannelId: '4242', login: 'maya_plays' }),
    ).toBe('https://www.twitch.tv/maya_plays');
    expect(
      channelPageUrl({
        platform: 'youtube',
        platformChannelId: 'UC_x5XG1OV2P6uZZ5FSM9Ttw',
        login: null,
      }),
    ).toBe('https://www.youtube.com/channel/UC_x5XG1OV2P6uZZ5FSM9Ttw');
  });

  it('is none for a Twitch channel whose login we don’t know, and never leaves the platform', () => {
    expect(channelPageUrl({ platform: 'twitch', platformChannelId: '4242', login: null })).toBe(
      null,
    );
    const odd = channelPageUrl({
      platform: 'youtube',
      platformChannelId: '../redirect?q=https://evil.example/#',
      login: null,
    });
    expect(new URL(odd ?? '').origin).toBe('https://www.youtube.com');
    expect(new URL(odd ?? '').pathname).toMatch(/^\/channel\/[^/]+$/);
  });

  it('takes a login as Twitch writes them, and nothing else', () => {
    expect(readTwitchLogin('maya_plays')).toBe('maya_plays');
    expect(readTwitchLogin('Maya_Plays')).toBe('maya_plays');
    expect(readTwitchLogin('m'.repeat(25))).toBe('m'.repeat(25));
    for (const other of ['', 'maya plays', 'maya/videos', 'マヤ', 'maya\n', 'm'.repeat(26)]) {
      expect(readTwitchLogin(other), other).toBeNull();
    }
  });
});

describe('a channel’s name as we write it', () => {
  it('stays as its owner wrote it, in any writing, emoji too', () => {
    for (const name of [
      'Maya',
      'Maya on Tuesdays',
      'Şeyda & Øystein',
      'マヤの部屋',
      'مايا تلعب',
      'नमस्ते',
      'Family 👩‍👩‍👧 plays',
      '★ M.A.Y.A ★',
      'क्‍ष',
    ]) {
      expect(shownChannelName(name)).toBe(name.normalize('NFC'));
    }
  });

  it('loses what could hide or turn around the words beside it', () => {
    expect(shownChannelName('Maya\u202E nrae')).toBe('Maya nrae');
    expect(shownChannelName('\u2066Maya\u2069\u200F')).toBe('Maya');
    expect(shownChannelName('Ma\u200Bya\u0007')).toBe('Maya');
    expect(shownChannelName('  Maya \n\t plays  ')).toBe('Maya plays');
    // Marks piled up over the lines above and below.
    const piled = shownChannelName(`M${'\u0300\u0316'.repeat(20)}aya`) ?? '';
    expect([...piled].filter((c) => /\p{M}/u.test(c)).length).toBeLessThanOrEqual(4);
  });

  it('is none when nothing is left to read', () => {
    for (const blank of [null, '', '   ', '\u200B\u200B', '\u3164', '\u2800 \u2800', '\u0301']) {
      expect(shownChannelName(blank), JSON.stringify(blank)).toBeNull();
    }
  });

  it('never keeps a mark that turns text around, whatever the name', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 40 }), (raw) => {
        const name = shownChannelName(raw);
        expect(name ?? 'x').not.toMatch(/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u);
        expect(name).not.toBe('');
        // Read again it stays the same.
        expect(shownChannelName(name)).toBe(name);
      }),
      { numRuns: 2000, seed: 32 },
    );
  });
});

describe('what we call a streamer', () => {
  const named = (...names: (string | null)[]) =>
    streamerName(
      names.map((displayName) => ({ displayName })),
      'maya_plays',
    );

  it('is their first channel’s name, or the next one that can be read', () => {
    expect(named('Maya', 'Maya on YouTube')).toBe('Maya');
    expect(named(null, '\u200B', ' Maya  on YouTube ')).toBe('Maya on YouTube');
  });

  it('is their handle when no channel has a name', () => {
    expect(named()).toBe('maya_plays');
    expect(named(null, '\u202E')).toBe('maya_plays');
  });
});

describe('a video as we show it (plan 9.9)', () => {
  it('has its own page on YouTube, and never leaves it', () => {
    expect(videoPageUrl('dQw4w9WgXcQ')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    const odd = new URL(videoPageUrl('x&list=evil#/../..//evil.example'));
    expect(odd.origin).toBe('https://www.youtube.com');
    expect(odd.pathname).toBe('/watch');
    expect([...odd.searchParams.keys()]).toEqual(['v']);
  });

  it('has a title that hides and turns nothing around, as a channel’s name', () => {
    expect(shownVideoTitle('Night 3 \u202E gnihton 🕯️')).toBe('Night 3 gnihton 🕯️');
    expect(shownVideoTitle('\u200B')).toBeNull();
  });
});
