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

const refusal = (name: string) => codeRefusal(codeFromName(name));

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

  it('skips a variant the lists refuse, and never runs out', () => {
    // YOSHIT, JOSH1T and TEST read otherwise: these names go straight to a digit.
    expect(first('yoshi')).toEqual(['YOSHI', 'YOSHI2', 'YOSHI3', 'YOSHI4']);
    expect(first('josh1')).toEqual(['JOSH1', 'JOSH12', 'JOSH13', 'JOSH14']);
    expect(first('tes')).toEqual(['TES', 'TES2', 'TES3', 'TES4']);
    for (const name of ['yoshi', 'sushi', 'satoshi', 'takeshi', 'kenshi', 'ash1', 'roo']) {
      expect([...codeCandidates(name, 'twitch', '48213')].length).toBeGreaterThan(1000);
    }
  });

  it('refuses our name in any spelling, and codes that would pass for staff or a platform', () => {
    for (const name of [
      'StreamerPay_Fan',
      'STR3AMERPAY',
      '5treamerpay',
      'streamer_p4y',
      'streamers_pay',
      'streampay',
      'admin',
      'Admin_2',
      'SUPPORT247',
      'official',
      'twitch',
      'YouTube',
      'ADM1N',
      'supp0rt',
      '0fficial',
      'tw1tch',
      'y0utube',
      'ad_min',
      'admin_team',
      'support_team',
      'the_mod',
      'Twitch_Support',
      'TwitchSupport',
      'YouTube_Official',
      'Official_Staff',
      'SteamSupport',
      'TwitchStaff',
      'ADMINPLAYS',
      'MOD_SQUAD_FAN',
    ]) {
      expect({ name, refused: refusal(name) }).toEqual({ name, refused: 'reserved' });
    }
    expect(first('admin')[0]).toBe('T48213');
    // A reserved word inside a longer word is a name like any other.
    for (const name of ['tester', 'helpful_hannah', 'twitchy', 'steampunk', 'modern_gamer']) {
      expect({ name, refused: refusal(name) }).toEqual({ name, refused: null });
    }
  });

  it('refuses profanity, slurs and hate codes, in plurals, compounds and look-alike spellings', () => {
    for (const name of [
      'fuckthis',
      'Sh1t_Happens',
      'bullshit',
      'shitgamer',
      'dick_gamer',
      'DICKS',
      'f4g',
      'xxx_pro',
      'grammar_nazi',
      'pedobear',
      'wanker',
      'twatface',
      'KKK',
      '1488',
      '14_88',
      'gamer1488',
      'SIEGHEIL',
      'WHITEPOWER',
      'COON',
      'GOOK',
      'DYKE',
      'PAKI',
      'BEANER',
      'WETBACK',
      'NIGA',
      'FAGS',
      'FAGOT',
      'KILLYOURSELF',
      'KILL_YOURSELF',
      'COCKSUCKER',
      'BIGCOCK',
      'BIGDICK',
      'COCKS',
      'DICKHEAD',
      'BLOWJOB',
      'CUMSHOT',
      'ANALSEX',
      'TITTIES',
      'BOOBIES',
      'MILF',
      'THOT',
      'SKANK',
      'RAPED',
      'RAPIST',
      'DUMBASS',
      'N166ER',
      'N199A',
      'F466OT',
      'S1UT',
      'FVCK',
      'PHUCK',
      'FUUCK',
      'D_I_C_K',
      // A long word is refused wherever it is: rare names that hold one get a neutral code.
      'scunthorpe_utd',
      'snigger',
      'pedometer',
    ]) {
      expect({ name, refused: refusal(name) }).toEqual({ name, refused: 'profane' });
    }
    expect(first('fuckthis', 'youtube')[0]).toBe('Y48213');
  });

  it('lets ordinary names through that only hold such letters', () => {
    for (const name of [
      'yamashita',
      'kinoshita',
      'matsushita',
      'yoshito',
      'ishita_plays',
      'nightwatch',
      'smartwatch',
      'saltwater',
      'cat_watcher',
      'torpedo_tv',
      'escape_dog',
      'swanky_gamer',
      'swank_gaming',
      'sushi_time',
      'push_it_real',
      'fish_it',
      'kashi_tv',
      'banana_zip',
      'nazia_plays',
      'who_reads',
      'fire_tardis',
      'therapist',
      'josh17',
      'dash17',
      'ash17',
      'naz123',
      'naz_1',
      'open15',
      'classic_gamer',
      'peacock',
      'grapefruit',
      'analytics',
      'sussex',
      'cocktail',
      'pakistan_gamer',
      'cunningham',
      'maya_plays',
    ]) {
      expect({ name, refused: refusal(name) }).toEqual({ name, refused: null });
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
          for (const code of all.slice(0, 20)) {
            expect(code).toMatch(CODE_PATTERN);
            expect(code.length).toBeLessThanOrEqual(20);
          }
          const base = codeBase(name, platform);
          if (base) expect(all[0]).toBe(base);
          else expect(all[0]).toBe(`${platform === 'twitch' ? 'T' : 'Y'}${neutral}`);
        },
      ),
      { numRuns: 200 },
    );
  }, 120_000);
});
