import { describe, expect, it } from 'vitest';

import { gamesNamed, isStreamName, matchStream, type StreamGame } from './stream-match';

const GAMES: StreamGame[] = [
  { slug: 'horror', twitchCategoryId: '900001', streamNames: ['Night Shift: Dubai', 'NightShift'] },
  { slug: 'cozy', twitchCategoryId: null, streamNames: [] },
  { slug: 'szr', twitchCategoryId: null, streamNames: ['SZR', 'シェイクザイード'] },
];
const match = (title: string, categoryId: string | null = null, codes = ['MAYA']) =>
  matchStream({ title, categoryId }, { codes, games: GAMES });
const by = (title: string, codes?: string[]) =>
  match(title, null, codes)?.reasons.map((reason) => reason.by) ?? [];

describe('whether a stream is about one of our games (plan 10.1, 10.6)', () => {
  it('knows our categories, and nobody else’s', () => {
    expect(match('Night one, lights off', '900001')).toEqual({
      game: 'horror',
      reasons: [{ by: 'category', game: 'horror' }],
    });
    expect(match('Night one, lights off', '512953')).toBeNull();
    // A stream with no category does not match the games that have none yet.
    expect(match('Night one, lights off')).toBeNull();
    expect(match('Night one, lights off', '')).toBeNull();
  });

  it.each([
    'Cozy night | code MAYA for 10% off',
    'CODE: MAYA',
    'use my code “maya” at checkout',
    'creator-code MAYA',
    'Promocode MAYA!',
    'code -> MAYA',
    'code [MAYA]',
    'streamerpay.example/games/cozy?code=MAYA',
    'mit Rabattcode: MAYA',
    'con el código MAYA',
    'kód MAYA, sleva 10 %',
    'промокод MAYA',
    'コード「ＭＡＹＡ」で10%オフ',
    'コードMAYA',
    'MAYA kodunu kullan',
    'MAYA-koden ger 10 %',
    '코드 MAYA',
    'خصم كود MAYA',
    // The kind of code after the word for one, as these languages have it.
    'Premier soir | code promo MAYA',
    'code créateur : MAYA',
    'Code Promo - MAYA',
    'código de creador MAYA',
    'código de descuento: MAYA',
    'usa o código de criador “MAYA”',
    'codice sconto MAYA',
    'kod rabatowy MAYA',
    'kod twórcy – MAYA',
    'code 👉 MAYA',
    'code 👉🏽 MAYA',
    'code ➡️ MAYA',
    'kod promocyjny MAYA',
    'code de réduction : MAYA',
    'code - MAYA',
    'Cozy night | CODE – MAYA',
    'code 🔥🔥 MAYA',
  ])('takes a code written as one: %s', (title) => {
    expect(match(title)).toEqual({ game: null, reasons: [{ by: 'code', game: null }] });
  });

  it.each([
    // The code is their name, and these are other games' streams.
    'Maya plays Elden Ring',
    'MAYA PLAYS ELDEN RING',
    'Elden Ring with Maya | day 4',
    '!maya for socials',
    'youtube.com/c/maya',
    'Learning to code with Maya',
    'Learning to code | Maya',
    'Learning to code - Maya',
    'Learning to code 😊 Maya',
    'code promo pour tous, Maya joue',
    'code promo | MAYA',
    'le code de Maya',
    'code. MAYA',
    'Maya codes a compiler',
    'Maya Code Vein first run',
    'Cracking the code, Maya style',
    // Somebody else's code.
    'code MAYAT',
    'code MAYA_2',
    'code XMAYA',
    'codemaya',
    '',
  ])('does not take the streamer’s name for their code: %s', (title) => {
    expect(match(title)).toBeNull();
  });

  it('looks for every code the streamer has, whatever is in it', () => {
    expect(by('code MAYA_2 tonight', ['MAYA', 'MAYA_2'])).toEqual(['code']);
    expect(by('code T12345', ['T12345'])).toEqual(['code']);
    expect(by('code MAYA', [])).toEqual([]);
  });

  it('knows a game by the names the founders gave, as whole words', () => {
    const named = { game: 'szr', reasons: [{ by: 'name', game: 'szr' }] };
    expect(match('SZR ep. 3 | !game')).toEqual(named);
    expect(match('#szr — first look')).toEqual(named);
    expect(match('【SZR実況】初見プレイ')).toEqual(named);
    expect(match('シェイクザイードを走る')).toEqual(named);
    expect(match('szrx tuning')).toBeNull();
    expect(match('MSZR')).toBeNull();
    // Punctuation, accents and case are nobody's spelling to get wrong.
    for (const title of ['NIGHT SHIFT – Dubaï (part 2)', 'night-shift dubai', 'NightShift!']) {
      expect(match(title)?.game).toBe('horror');
    }
    expect(match('Night Shift at the hospital')).toBeNull();
  });

  it('never goes by a display title that is only a working one', () => {
    // The seeded titles: "Horror game", "Cozy platformer", "SZR racing".
    expect(match('My favourite horror game: Phasmophobia')).toBeNull();
    expect(match('A cozy platformer about a fox')).toBeNull();
  });

  it('gives every reason, and the category’s game before one the title names', () => {
    expect(match('SZR next, then Night Shift Dubai. Code MAYA', '900001')).toEqual({
      game: 'horror',
      reasons: [
        { by: 'category', game: 'horror' },
        { by: 'code', game: null },
        { by: 'name', game: 'szr' },
        { by: 'name', game: 'horror' },
      ],
    });
    // Another game's category, and ours in the title.
    expect(match('SZR next, then Night Shift Dubai', '512953')?.game).toBe('szr');
  });

  it('takes the word of the game that is played, before what a title says (10.3)', () => {
    const played = (title: string, categoryId: string | null, ...games: string[]) =>
      matchStream({ title, categoryId }, { codes: ['MAYA'], games: GAMES, played: games });
    expect(played('Blind run', '509658', 'cozy')).toEqual({
      game: 'cozy',
      reasons: [{ by: 'played', game: 'cozy' }],
    });
    expect(played('SZR soon, code MAYA', '509658', 'cozy', 'szr')).toEqual({
      game: 'cozy',
      reasons: [
        { by: 'played', game: 'cozy' },
        { by: 'played', game: 'szr' },
        { by: 'code', game: null },
        { by: 'name', game: 'szr' },
      ],
    });
    // A category is what the stream itself is under.
    expect(played('Blind run', '900001', 'cozy')?.game).toBe('horror');
    expect(played('Blind run', '509658')).toBeNull();
  });

  it('finds the games any text names, for a video’s description as well', () => {
    expect(gamesNamed('First NightShift,\n\nthen SZR.', GAMES)).toEqual(['horror', 'szr']);
    expect(gamesNamed('Neither of them', GAMES)).toEqual([]);
    // A name with nothing to look for finds nothing, rather than everything.
    expect(gamesNamed('anything', [{ slug: 'x', streamNames: ['!!!', ''] }])).toEqual([]);
  });

  it('takes a name to look for only with two letters or digits in it', () => {
    for (const name of ['SZR', 'x2', 'シェイクザイード', '夜 班', 'É-1']) {
      expect(isStreamName(name)).toBe(true);
    }
    for (const name of ['', ' ', 'x', '7!', '!!!', '🌙🌙', '- _ -']) {
      expect(isStreamName(name)).toBe(false);
    }
  });

  it('answers at once on hostile text', () => {
    const started = performance.now();
    match(`${'code '.repeat(20_000)}${' '.repeat(50_000)}${'code:'.repeat(20_000)}`);
    match(`${'code"'.repeat(20_000)}${'"'.repeat(100_000)}`);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
