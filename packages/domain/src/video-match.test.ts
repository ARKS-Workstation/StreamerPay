import { describe, expect, it } from 'vitest';

import { matchVideo, type VideoWords } from './video-match';

const GAMES = [
  { slug: 'horror', streamNames: ['Night Shift: Dubai', 'NightShift'] },
  { slug: 'cozy', streamNames: [] },
  { slug: 'szr', streamNames: ['SZR', 'シェイクザイード'] },
];
const match = (words: Partial<VideoWords>) =>
  matchVideo({ title: 'Lights off', description: '', tags: [], ...words }, GAMES);

describe('whether a video is about one of our games (plan 10.2, 10.6)', () => {
  it('is when its title, description or tags name one', () => {
    expect(match({ title: 'I finished NIGHT SHIFT DUBAI (all endings)' })).toEqual({
      game: 'horror',
      reasons: [{ by: 'title', game: 'horror' }],
    });
    expect(
      match({ description: 'Tonight:\n\nNight Shift: Dubai, part 2.\nSocials below' }),
    ).toEqual({
      game: 'horror',
      reasons: [{ by: 'description', game: 'horror' }],
    });
    expect(match({ tags: ['horror', 'let’s play', 'nightshift'] })).toEqual({
      game: 'horror',
      reasons: [{ by: 'tags', game: 'horror' }],
    });
    expect(match({ title: 'シェイクザイード実況' })?.game).toBe('szr');
  });

  it('is not when nothing names one', () => {
    expect(match({})).toBeNull();
    expect(
      match({
        title: 'My night shifts in Dubai',
        description: 'Get it with code MAYA\nCozy horror game, szrx mod',
        tags: ['dubai', 'night', 'shift'],
      }),
    ).toBeNull();
    // Where one line or tag ends and the next begins is no name.
    expect(match({ description: 'All night\nShift: Dubai at dawn' })).toBeNull();
    expect(match({ tags: ['night shift', 'dubai'] })).toBeNull();
    expect(match({ title: '', description: '\r\n\r\n', tags: [''] })).toBeNull();
  });

  it('gives each place and game once, and takes the game from the title first', () => {
    expect(
      match({
        title: 'SZR, a first look',
        description: 'After NightShift\nNight Shift: Dubai was great\nSZR next, then SZR again',
        tags: ['szr', 'SZR', 'nightshift'],
      }),
    ).toEqual({
      game: 'szr',
      reasons: [
        { by: 'title', game: 'szr' },
        { by: 'description', game: 'horror' },
        { by: 'description', game: 'szr' },
        { by: 'tags', game: 'szr' },
        { by: 'tags', game: 'horror' },
      ],
    });
    expect(match({ description: 'NightShift', tags: ['szr'] })?.game).toBe('horror');
  });
});
