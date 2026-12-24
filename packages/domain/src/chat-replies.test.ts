import { CHAT_REPLY_LIMIT, terms } from '@sp/config';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { chatName, chatReplies, type ChatGame, type ChatStreamer } from './chat-replies';

const ORIGIN = 'https://streamerpay.example';
const replies = chatReplies(ORIGIN, terms);

const maya: ChatStreamer = { name: 'Maya', code: 'MAYA', handle: 'maya', hasPage: true };
const horror: ChatGame = { slug: 'horror', title: 'Night Shift', live: true, preLaunch: false };

/** The longest of everything: a Twitch name, a code, and the name of a game (design 8.5). */
const longest: ChatStreamer = {
  name: 'A'.repeat(25),
  code: 'C'.repeat(20),
  handle: 'h'.repeat(20),
  hasPage: true,
};
const longestGame: ChatGame = { ...horror, title: 'G'.repeat(30) };

describe('chat command replies (plan 9.8, design 8.5)', () => {
  it('says what design 8.5 says, word for word', () => {
    const said = {
      code: replies.code(maya, false),
      game: replies.game(maya, horror, false),
      noGame: replies.game(maya, null, false),
      earn: replies.earn(maya),
      locked: replies.earn(null),
    };
    expect(said).toEqual({
      code: 'Use code MAYA for 10% off any of our games: streamerpay.example/c/maya (Maya earns a commission)',
      game: 'Maya is playing Night Shift. Code MAYA gets you 10% off: streamerpay.example/games/horror?code=MAYA (Maya earns a commission)',
      noGame: "Maya's games, code applied: streamerpay.example/c/maya (Maya earns a commission)",
      earn: 'Stream our games, get 30% of each sale after sales tax and card fees. Join via Maya: streamerpay.example/join?ref=MAYA (Maya earns a referral share, paid by us)',
      locked:
        'Stream our games, get 30% of each sale after sales tax and card fees. Free to join: streamerpay.example/join',
    });
    expect(said.code).toHaveLength(96);
    expect(said.game).toHaveLength(114 + horror.title.length);
    expect(said.noGame).toHaveLength(80);
    expect(said.earn).toHaveLength(160);
    expect(said.locked).toHaveLength(108);
  });

  it('takes the figures from the terms', () => {
    const other = chatReplies(ORIGIN, { creator_bps: 3500, code_discount_bps: 1250 });
    expect(other.code(maya, false)).toContain('for 12.5% off any of our games');
    expect(other.game(maya, horror, false)).toContain('gets you 12.5% off: ');
    expect(other.earn(maya)).toContain('get 35% of each sale after sales tax and card fees');
    expect(other.earn(null)).toContain('get 35% of each sale after sales tax and card fees');
  });

  it('promises the discount only for when a game can be bought', () => {
    expect(replies.code(maya, true)).toBe(
      "Use code MAYA for 10% off any of our games once they're out: streamerpay.example/c/maya (Maya earns a commission)",
    );
    expect(replies.game(maya, { ...horror, preLaunch: true }, true)).toBe(
      "Maya is playing Night Shift. Code MAYA gets you 10% off once it's out: streamerpay.example/games/horror?code=MAYA (Maya earns a commission)",
    );
  });

  it('says when the game is not the one on now, and ends the title only once', () => {
    expect(replies.game(maya, { ...horror, live: false }, false)).toMatch(
      /^Maya last played Night Shift\. Code MAYA gets you 10% off: /,
    );
    expect(replies.game(maya, { ...horror, title: 'Who’s There?' }, false)).toMatch(
      /^Maya is playing Who's There\? Code MAYA gets you 10% off: /,
    );
  });

  it('never links to a page that nobody can open', () => {
    const down = { ...maya, hasPage: false };
    const expected =
      'Use code MAYA for 10% off any of our games: streamerpay.example (Maya earns a commission)';
    expect(replies.code(down, false)).toBe(expected);
    expect(replies.game(down, null, false)).toBe(expected);
    expect(replies.game(down, horror, false)).toBe(replies.game(maya, horror, false));
  });

  it('leads to the page when a game’s name can’t be written in plain letters', () => {
    expect(replies.game(maya, { ...horror, title: '夜勤事件' }, false)).toBe(
      replies.game(maya, null, false),
    );
  });

  describe('at the longest names', () => {
    const lengths = (origin: string) => {
      const at = chatReplies(origin, terms);
      return {
        code: at.code(longest, true).length,
        game: at.game(longest, longestGame, false).length,
        noGame: at.game(longest, null, false).length,
        earn: at.earn(longest).length,
        locked: at.earn(null).length,
        noCode: at.noCode.length,
      };
    };

    it('drops the discount from !game first, and takes the short form of !earn', () => {
      expect(replies.game(longest, longestGame, false)).toBe(
        `${longest.name} is playing ${longestGame.title}: streamerpay.example/games/horror?code=${longest.code} (${longest.name} earns a commission)`,
      );
      expect(replies.earn(longest)).toBe(
        `Get 30% of each sale after sales tax and card fees on our games. Join: streamerpay.example/join?ref=${longest.code} (${longest.name} earns a referral share, paid by us)`,
      );
      expect(lengths(ORIGIN)).toMatchObject({ game: 174, earn: 183 });
    });

    it('keeps the discount as long as it fits', () => {
      const titled = (letters: number) =>
        replies.game(maya, { ...horror, title: 'G'.repeat(letters) }, false);
      const fits = CHAT_REPLY_LIMIT - 1 - 114;
      expect(titled(fits)).toHaveLength(CHAT_REPLY_LIMIT - 1);
      expect(titled(fits)).toContain('gets you 10% off');
      expect(titled(fits + 1)).not.toContain('10%');
    });

    it('stays under 200 on any domain of up to 35 characters (O12)', () => {
      const domain = (length: number) => `https://${'d'.repeat(length - 4)}.com`;
      for (const length of Object.values(lengths(domain(35)))) {
        expect(length).toBeLessThan(CHAT_REPLY_LIMIT);
      }
      expect(lengths(domain(36)).earn).toBe(CHAT_REPLY_LIMIT);
    });

    it('leads to the page when even a short !game would be too long', () => {
      const slug = `s${'-long'.repeat(7)}`;
      expect(replies.game(longest, { ...longestGame, slug }, false)).toBe(
        replies.game(longest, null, false),
      );
    });
  });

  it('is one line of ASCII under 200 characters with the disclosure last, whatever the names are', () => {
    const text = fc.string({ unit: 'binary', maxLength: 120 });
    const channel = fc.record({
      displayName: fc.option(text),
      login: fc.option(fc.stringMatching(/^[a-z0-9_]{1,25}$/)),
    });
    fc.assert(
      fc.property(
        fc.array(channel, { maxLength: 3 }),
        fc.stringMatching(/^[A-Z0-9_]{3,20}$/),
        fc.record({
          slug: fc.stringMatching(/^[a-z][a-z0-9-]{1,39}$/),
          title: text,
          live: fc.boolean(),
          preLaunch: fc.boolean(),
        }),
        fc.boolean(),
        fc.boolean(),
        (channels, code, game, hasPage, preLaunch) => {
          const handle = code.toLowerCase();
          const streamer = { name: chatName(channels, handle), code, handle, hasPage };
          const commission = [
            replies.code(streamer, preLaunch),
            replies.game(streamer, game, preLaunch),
            replies.game(streamer, null, preLaunch),
          ];
          for (const reply of commission) {
            expect(reply.endsWith(` (${streamer.name} earns a commission)`)).toBe(true);
            expect(reply).toContain('streamerpay.example');
          }
          const invite = replies.earn(streamer);
          expect(invite.endsWith(` (${streamer.name} earns a referral share, paid by us)`)).toBe(
            true,
          );
          expect(invite).toContain('30% of each sale after sales tax and card fees');
          expect(invite).toContain(`streamerpay.example/join?ref=${code} `);
          for (const reply of [...commission, invite]) {
            expect(reply).toMatch(/^[A-Za-z0-9_("][ -~]*$/);
            expect(reply.length).toBeLessThan(CHAT_REPLY_LIMIT);
          }
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('a streamer’s name in a chat', () => {
  const named = (displayName: string | null, login: string | null = null) =>
    chatName([{ displayName, login }], 'maya');

  it.each([
    ['Maya', 'Maya'],
    ['Zoë Ångström', 'Zoe Angstrom'],
    ['Łukasz', 'Lukasz'],
    ['𝓜𝓪𝔂𝓪', 'Maya'],
    ['Maya 🎮 plays', 'Maya plays'],
    ['Mos’s “Cozy” – Corner', 'Mos\'s "Cozy" - Corner'],
    ['Maya\u202E™\nGames', 'Maya Games'],
  ])('%s is written %s', (written, plain) => {
    expect(named(written)).toBe(plain);
  });

  it('is the login where the name has letters of another script, and else the handle', () => {
    expect(named('加藤純一', 'kato_junichi')).toBe('kato_junichi');
    expect(named('Maya 真夜', 'maya_mayo')).toBe('maya_mayo');
    expect(named('🎮', 'pad')).toBe('pad');
    expect(named('Мая')).toBe('maya');
    expect(named(null)).toBe('maya');
    expect(chatName([], 'maya')).toBe('maya');
  });

  it('is of the first channel that has one', () => {
    const channels = [
      { displayName: '加藤', login: null },
      { displayName: 'Kato Games', login: null },
    ];
    expect(chatName(channels, 't12345')).toBe('Kato Games');
  });

  it('is 25 characters at most, cut between two words when there are any', () => {
    expect(named('The Extremely Long Channel Name of Gaming')).toBe('The Extremely Long');
    expect(named('TheExtremelyLongChannelNameOfGaming')).toBe('TheExtremelyLongChannelNa');
    expect(named('A VeryLongNameThatHasNoOtherSpaces')).toBe('A VeryLongNameThatHasNoOt');
    expect(named('Maya and the Cozy Corner | Live')).toBe('Maya and the Cozy Corner');
  });

  it('never starts with a sign that could make the line a command of its own', () => {
    expect(named('/ban everyone')).toBe('ban everyone');
    expect(named('!maya')).toBe('maya');
    expect(named('.timeout')).toBe('timeout');
    expect(named('_maya_')).toBe('_maya_');
  });
});
