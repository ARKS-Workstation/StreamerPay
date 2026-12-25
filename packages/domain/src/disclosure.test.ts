import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { BADGE_DISCLOSURE, disclosureLine, disclosureLines, SHORT_DISCLOSURE } from './disclosure';

const lines = (code = 'MAYA') =>
  disclosureLines({
    code,
    link: `https://streamerpay.example/c/${code.toLowerCase()}`,
    shares: { commission: '30%', referral: '5%' },
  });

describe('how a streamer says what they earn (plan 9.9, 12.8)', () => {
  it('has a line for each thing there is to say, and for each place to write it', () => {
    expect(lines()).toEqual({
      commission: 'I earn a commission when you buy with my code.',
      free: 'I earn a commission when you buy with my code, and I got this game for free.',
      invite:
        'If you join with my link and people buy with your code, StreamerPay pays me 5% of each sale after sales tax and card fees. ' +
        'That does not reduce what you get, which is 30% of each sale after sales tax and card fees.',
      title: 'code MAYA (I earn a commission)',
      panel:
        'Use code MAYA for these games. I earn a commission when you buy with my code.\n' +
        'https://streamerpay.example/c/maya',
      chat: 'Use code MAYA for these games: streamerpay.example/c/maya (I earn a commission)',
      description:
        'Use code MAYA for this game. I earn a commission when you buy with my code.\n' +
        'https://streamerpay.example/c/maya',
    });
  });

  it('never shows a code without saying what it earns, on the same line', () => {
    for (const [place, text] of Object.entries(lines())) {
      const withCode = text.split('\n').filter((line) => line.includes('MAYA'));
      if (['commission', 'free', 'invite'].includes(place)) expect(withCode, place).toEqual([]);
      else {
        expect(withCode, place).toHaveLength(1);
        expect(withCode[0], place).toMatch(/I earn a commission/);
      }
    }
  });

  it('says nothing that a new price, discount or game would make untrue', () => {
    const { invite, ...texts } = lines();
    for (const text of Object.values(texts)) expect(text).not.toMatch(/%|\$|\d/);
    expect(invite.match(/\d+%/g)).toEqual(['5%', '30%']);
  });

  it('fits where it goes with the longest code', () => {
    const { title, chat } = lines('LONGEST_CHANNEL_1234');
    // Twitch takes 140 characters in a title, YouTube 100: there is room for the title itself.
    expect(title.length).toBeLessThan(50);
    expect(chat.length).toBeLessThan(200);
    expect(disclosureLine(false).toLowerCase()).toContain(
      SHORT_DISCLOSURE.slice(1, -1).toLowerCase(),
    );
  });

  it('puts the tag on the badge that the terms and the game licence name', () => {
    const text = (name: string) =>
      readFileSync(join(import.meta.dirname, '..', '..', '..', 'content/legal', name), 'utf8');
    expect(text('eula.md')).toContain(`a small "${BADGE_DISCLOSURE}" tag`);
    expect(text('creator.md')).toContain(`The "${BADGE_DISCLOSURE.toLowerCase()}" tag is part of`);
  });
});
