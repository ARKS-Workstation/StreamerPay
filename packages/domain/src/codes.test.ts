import { readFileSync } from 'node:fs';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  CODE_MAX,
  CODE_PATTERN,
  codeBase,
  codeCandidates,
  codeFromName,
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

  it('spells out Latin letters that have no accent to drop', () => {
    expect(codeFromName('bjørn_plays')).toBe('BJORN_PLAYS');
    expect(codeFromName('Łukasz')).toBe('LUKASZ');
    expect(codeFromName('Đạt')).toBe('DAT');
    expect(codeFromName('Æsir_Œuvre')).toBe('AESIR_OEUVRE');
    expect(codeFromName('Þór_ðoll')).toBe('THOR_DOLL');
    expect(codeFromName('Straße')).toBe('STRASSE');
    // An accent on a spelled-out letter, and Catalan l·l written either way.
    expect(codeFromName('Ǿrsted')).toBe('ORSTED');
    expect(codeFromName('ǽther')).toBe('AETHER');
    expect(codeFromName('bjǿrn')).toBe('BJORN');
    expect(codeFromName('Paraŀlel')).toBe('PARALLEL');
    expect(codeFromName('Paral·lel')).toBe('PARALLEL');
    expect(codeFromName('ŧƶƒɨĸȷ')).toBe('TZFIKJ');
  });

  it('keeps to 3-20 characters: cut long names, lengthen short ones with the platform letter', () => {
    expect(codeFromName('a_very_long_twitch_name_25')).toBe('A_VERY_LONG_TWITCH_N');
    expect(codeFromName('abcdefghijklmnopqrs_tuv')).toBe('ABCDEFGHIJKLMNOPQRS');
    expect(codeBase('ab', 'twitch')).toBe('ABT');
    expect(codeBase('x', 'youtube')).toBe('XYY');
  });

  it('adds the platform letter, then a digit, when the name is taken', () => {
    expect(first('maya')).toEqual(['MAYA', 'MAYAT', 'MAYA2', 'MAYA3']);
    expect(first('maya', 'youtube')).toEqual(['MAYA', 'MAYAY', 'MAYA2', 'MAYA3']);
    // A 20-character name loses its end to the suffix, never the suffix itself.
    expect(first('abcdefghijklmnopqrsz', 'twitch', '00000', 3)).toEqual([
      'ABCDEFGHIJKLMNOPQRSZ',
      'ABCDEFGHIJKLMNOPQRST',
      'ABCDEFGHIJKLMNOPQRS2',
    ]);
    const all = [...codeCandidates('maya', 'twitch', '48213')];
    expect(new Set(all).size).toBe(all.length);
  });

  it('uses the name as the platform accepted it: no word is refused or changed', () => {
    // Owners' decision (2026-12-09): if Twitch or YouTube accepted the name, so do we.
    expect(first('yoshi')).toEqual(['YOSHI', 'YOSHIT', 'YOSHI2', 'YOSHI3']);
    expect(first('fuck_this', 'youtube')).toEqual([
      'FUCK_THIS',
      'FUCK_THISY',
      'FUCK_THIS2',
      'FUCK_THIS3',
    ]);
    expect(first('admin')[0]).toBe('ADMIN');
    expect(first('StreamerPay_Fan')[0]).toBe('STREAMERPAY_FAN');
    expect(first('Twitch_Support')[0]).toBe('TWITCH_SUPPORT');
    expect(first('scunthorpe_utd')[0]).toBe('SCUNTHORPE_UTD');
  });

  it('gives a neutral code when nothing of the name can be written in a code', () => {
    expect(first('日本語', 'youtube', '00042', 2)).toEqual(['Y00042', 'Y00042Y']);
    expect(first('---', 'twitch', '00007', 1)).toEqual(['T00007']);
    expect(codeBase('日本語', 'twitch')).toBeNull();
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

  it('gives any name, ordinary or awkward, more than a thousand codes the database accepts', () => {
    const syllable = fc.constantFrom('ka', 'shi', 'yo', 'sh', 'ta', 'ro', 'te', 'cun', 'twa');
    const awkward = fc
      .tuple(fc.array(syllable, { minLength: 1, maxLength: 4 }), fc.constantFrom('', '1', 's', '_'))
      .map(([parts, end]) => parts.join('') + end);
    const twitchLogin = fc.stringMatching(/^[a-z0-9_]{4,25}$/);
    const youtubeHandle = fc.stringMatching(/^[A-Za-z0-9._-]{3,30}$/);
    const anything = fc.string({ unit: 'binary', maxLength: 40 });
    fc.assert(
      fc.property(
        fc.oneof(awkward, twitchLogin, youtubeHandle, anything),
        fc.constantFrom<CodePlatform>('twitch', 'youtube'),
        fc.stringMatching(/^[0-9]{5}$/),
        (name, platform, neutral) => {
          const all = [...codeCandidates(name, platform, neutral)];
          // Enough for any sign-up: the name's variants, then a neutral code's.
          expect(all.length).toBeGreaterThan(1000);
          expect(new Set(all).size).toBe(all.length);
          for (const code of all) expect(code).toMatch(CODE_PATTERN);
          const base = codeBase(name, platform);
          if (base) {
            expect(all[0]).toBe(base);
            // The name's own variants come first, a thousand of them, before any neutral code:
            // each keeps the name's start (cut to leave room for a suffix of up to 3).
            const start = base.slice(0, CODE_MAX - 3).replace(/_+$/, '');
            for (const code of all.slice(0, 1000)) expect(code.startsWith(start)).toBe(true);
          } else {
            expect(all[0]).toBe(`${platform === 'twitch' ? 'T' : 'Y'}${neutral}`);
          }
        },
      ),
      { numRuns: 200 },
    );
  }, 120_000);
});
