import { readFileSync } from 'node:fs';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  CODE_PATTERN,
  codeBase,
  codeCandidates,
  codeFromName,
  codeRefusal,
  neutralDigits,
  type CodePlatform,
} from './codes';

/** The first `count` codes a channel would try. */
function take(name: string, platform: CodePlatform, neutral: string, count: number): string[] {
  const codes: string[] = [];
  for (const code of codeCandidates(name, platform, neutral)) {
    codes.push(code);
    if (codes.length === count) break;
  }
  return codes;
}

const first = (name: string, platform: CodePlatform = 'twitch', neutral = '48213', count = 4) =>
  take(name, platform, neutral, count);

describe('creator codes (plan 9.1 P13, T8)', () => {
  it('is the channel name in capitals: letters, digits and underscore', () => {
    expect(codeFromName('maya_plays')).toBe('MAYA_PLAYS');
    expect(codeFromName('@Maya.Plays-Games')).toBe('MAYA_PLAYS_GAMES');
    expect(codeFromName('Åsa spelar')).toBe('ASA_SPELAR');
    expect(codeFromName('__ninja__')).toBe('NINJA');
    expect(codeFromName('a..b')).toBe('A_B');
    expect(codeFromName('日本語')).toBe('');
  });

  it('keeps to 3-20 characters: cut long names, lengthen short ones with the platform letter', () => {
    expect(codeFromName('a_very_long_twitch_name_25')).toBe('A_VERY_LONG_TWITCH_N');
    expect(codeFromName('abcdefghijklmnopqrs_tuv')).toBe('ABCDEFGHIJKLMNOPQRS');
    expect(codeBase('ab', 'twitch')).toBe('ABT');
    expect(codeBase('x', 'youtube')).toBe('XYY');
  });

  it('adds the platform letter, then a digit, when the name is taken', () => {
    expect(first('maya')).toEqual(['MAYA', 'MAYAT', 'MAYAT2', 'MAYAT3']);
    expect(first('maya', 'youtube')).toEqual(['MAYA', 'MAYAY', 'MAYAY2', 'MAYAY3']);
    // A 20-character name loses its end to the suffix, never the suffix itself.
    expect(first('abcdefghijklmnopqrsz', 'twitch', '00000', 3)).toEqual([
      'ABCDEFGHIJKLMNOPQRSZ',
      'ABCDEFGHIJKLMNOPQRST',
      'ABCDEFGHIJKLMNOPQRT2',
    ]);
    // A name already ending in the letter still gets it added: no try is ever repeated.
    expect(first('mayat', 'twitch', '00000', 3)).toEqual(['MAYAT', 'MAYATT', 'MAYATT2']);
    // No two tries alike, up to a thousand of them.
    const all = [...codeCandidates('maya', 'twitch', '48213')];
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBeGreaterThan(900);
  });

  it('refuses reserved names: ours anywhere, the platforms’ and the staff words as the code', () => {
    for (const name of ['admin', 'Admin_2', 'SUPPORT247', 'official', 'twitch', 'YouTube']) {
      expect(codeRefusal(codeFromName(name))).toBe('reserved');
      expect(first(name)[0]).toBe('T48213');
    }
    expect(codeRefusal('STREAMERPAY_FAN')).toBe('reserved');
    expect(codeRefusal('THESTREAMER_PAYGUY')).toBe('reserved');
    // A word that only begins like a reserved one is a name like any other.
    expect(codeRefusal('ADMINPLAYS')).toBeNull();
    expect(codeRefusal('TESTER')).toBeNull();
    expect(codeRefusal('HELPFUL_HANNAH')).toBeNull();
  });

  it('refuses profanity, in look-alike spellings too, but not words that only contain it', () => {
    for (const name of [
      'fuckthis',
      'Sh1t_Happens',
      'dick_gamer',
      'f4g',
      'xxx_pro',
      'NAZI_hunter',
      // A long word is refused wherever it is, even in a town's name: a neutral code instead.
      'scunthorpe_utd',
    ]) {
      expect(codeRefusal(codeFromName(name))).toBe('profane');
      expect(first(name, 'youtube')[0]).toBe('Y48213');
    }
    for (const name of [
      'classic_gamer',
      'peacock',
      'grapefruit',
      'analytics',
      'sussex',
      'cocktail',
    ]) {
      expect(codeRefusal(codeFromName(name))).toBeNull();
    }
  });

  it('gives a neutral code when nothing of the name is left', () => {
    expect(first('日本語', 'youtube', '00042', 2)).toEqual(['Y00042', 'Y00042Y']);
    expect(neutralDigits(() => 0.48213)).toBe('48213');
    expect(neutralDigits(() => 0)).toBe('00000');
  });

  it('checks the same pattern as the database (migration 0001)', () => {
    const sql = readFileSync(
      new URL('../../db/migrations/0001_people.sql', import.meta.url),
      'utf8',
    );
    const check = /code text NOT NULL CHECK \(code ~ '([^']+)'\)/.exec(sql)?.[1];
    expect(check).toBe(CODE_PATTERN.source);
  });

  it('only ever offers codes the database accepts and the lists allow, for any name', () => {
    const twitchLogin = fc.stringMatching(/^[a-z0-9_]{4,25}$/);
    const youtubeHandle = fc.stringMatching(/^[A-Za-z0-9._-]{3,30}$/);
    const anything = fc.string({ unit: 'binary', maxLength: 40 });
    fc.assert(
      fc.property(
        fc.oneof(twitchLogin, youtubeHandle, anything),
        fc.constantFrom<CodePlatform>('twitch', 'youtube'),
        fc.stringMatching(/^[0-9]{5}$/),
        (name, platform, neutral) => {
          const tries = take(name, platform, neutral, 50);
          expect(tries.length).toBe(50);
          for (const code of tries) {
            expect(code).toMatch(CODE_PATTERN);
            expect(codeRefusal(code)).toBeNull();
          }
          expect(new Set(tries).size).toBe(tries.length);
          // The same name always asks for the same codes, starting from its own.
          expect(take(name, platform, neutral, 50)).toEqual(tries);
          const base = codeBase(name, platform);
          if (base) expect(tries[0]).toBe(base);
        },
      ),
      { numRuns: 500 },
    );
  }, 60_000);
});
