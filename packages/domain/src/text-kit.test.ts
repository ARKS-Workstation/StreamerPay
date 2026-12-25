import { describe, expect, it } from 'vitest';

import { readCreatorCode, readTrackingTag } from './applied-code';
import { isLinkTag } from './link-tags';
import { matchStream } from './stream-match';
import {
  COMMENT_TAG,
  DESCRIPTION_TAG,
  inviteMessage,
  offerText,
  PANEL_TAG,
  textKit,
} from './text-kit';

const maya = {
  game: { slug: 'horror', title: 'Horror game' },
  code: 'MAYA',
  origin: 'https://streamerpay.example',
  preLaunch: false,
  cheaper: true,
  freeCopy: false,
};

describe('the text kit (plan 9.9, Creator Terms 19)', () => {
  it('writes each text for a game on sale', () => {
    expect(textKit(maya)).toEqual({
      title: 'Horror game ep. 1 | code MAYA (I earn a commission)',
      description:
        'Get Horror game for less with code MAYA. I earn a commission when you buy with my code.\n' +
        'https://streamerpay.example/games/horror?code=MAYA&s=youtube',
      comment:
        'Want to play it too? Get Horror game for less with code MAYA. I earn a commission when you buy with my code.\n' +
        'https://streamerpay.example/games/horror?code=MAYA&s=pinned',
      disclosure: 'I earn a commission when you buy with my code.',
      panel:
        'Use code MAYA for Horror game. I earn a commission when you buy with my code.\n' +
        'https://streamerpay.example/games/horror?code=MAYA&s=panel',
      panelLink: 'https://streamerpay.example/games/horror?code=MAYA&s=panel',
    });
  });

  it('asks for a sign-up before launch', () => {
    const { description, comment } = textKit({ ...maya, preLaunch: true });
    for (const text of [description, comment]) {
      expect(text).toContain('Get an email when Horror game is out, and use code MAYA. I earn');
      expect(text).not.toContain('for less');
    }
  });

  it('has a panel that stays true through a launch, and that Twitch takes', () => {
    const { panel } = textKit(maya);
    expect(textKit({ ...maya, preLaunch: true, cheaper: false }).panel).toBe(panel);
    const longest = textKit({
      ...{ ...maya, code: 'LONGEST_CHANNEL_1234', freeCopy: true },
      game: { slug: 'horror', title: 'G'.repeat(30) },
    });
    // The most characters that Twitch takes under a panel's picture.
    expect(longest.panel.length).toBeLessThanOrEqual(300);
  });

  it('promises a lower price only while a code gives one, and never says how much', () => {
    expect(textKit({ ...maya, cheaper: false }).description).toMatch(
      /^Get Horror game with code MAYA\./,
    );
    for (const text of Object.values(textKit(maya))) expect(text).not.toMatch(/%|\$|\d+ ?off/i);
  });

  it('says that a copy was free, in every text people read next to the code', () => {
    const { description, comment, panel, disclosure } = textKit({ ...maya, freeCopy: true });
    expect(disclosure).toBe(
      'I earn a commission when you buy with my code, and I got this game for free.',
    );
    for (const text of [description, comment, panel]) expect(text).toContain(disclosure);
  });

  it('puts the disclosure before the link, on the first line', () => {
    for (const preLaunch of [true, false]) {
      const { description, comment, panel, disclosure } = textKit({ ...maya, preLaunch });
      for (const text of [description, comment, panel]) {
        const [first, second, ...rest] = text.split('\n');
        expect(first?.endsWith(disclosure)).toBe(true);
        expect(second).toMatch(/^https:\/\/\S+$/);
        expect(rest).toEqual([]);
      }
    }
  });

  it('gives each place a tag the link maker would take', () => {
    const tags = [DESCRIPTION_TAG, COMMENT_TAG, PANEL_TAG];
    expect(new Set(tags).size).toBe(tags.length);
    for (const tag of tags) expect(isLinkTag(tag)).toBe(true);
  });

  it('writes the same for one stream or video, with its ID in the link', () => {
    // As YouTube and Twitch give them: the case of an ID says which video it is.
    for (const id of ['n1ghtSh1ftA', '-_dQw4w9WgX', '9173518261']) {
      expect(readTrackingTag(id)).toBe(id);
      expect(offerText(maya, id)).toBe(
        'Get Horror game for less with code MAYA. I earn a commission when you buy with my code.\n' +
          `https://streamerpay.example/games/horror?code=MAYA&s=${id}`,
      );
    }
  });

  it('has a title we recognise the stream by, that YouTube takes at the longest names', () => {
    const code = 'LONGEST_CHANNEL_1234';
    expect(readCreatorCode(code)).toBe(code);
    const { title } = textKit({ ...maya, code, game: { slug: 'szr', title: 'G'.repeat(30) } });
    expect(title.length).toBeLessThanOrEqual(100);
    expect(matchStream({ title, categoryId: null }, { codes: [code], games: [] })?.reasons).toEqual(
      [{ by: 'code', game: null }],
    );
  });
});

describe('a message to invite another streamer with (plan 12.7, Creator Terms 36)', () => {
  const link = 'https://streamerpay.example/join?ref=MAYA';
  const message = inviteMessage({ link, shares: { commission: '30%', referral: '5%' } });

  it('has the link on a line of its own, and then what both of them get', () => {
    expect(message).toBe(
      'Hey, do you know StreamerPay? You play their games, and when a viewer buys one with your code you earn a commission. Joining is free, and this is my invite link:\n' +
        `${link}\n\n` +
        'If you join with my link and people buy with your code, StreamerPay pays me 5% of each sale after sales tax and card fees. That does not reduce what you get, which is 30% of each sale after sales tax and card fees.',
    );
  });

  it('says nothing of how much anybody will earn, and none of the words to avoid (T52)', () => {
    expect(message.match(/\d+/g)).toEqual(['5', '30']);
    expect(message).not.toMatch(
      /\$|earn up to|guarantee|passive|team|downline|upline|rank|level|network|recruit/i,
    );
  });
});
