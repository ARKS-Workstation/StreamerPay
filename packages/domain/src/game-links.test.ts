import { describe, expect, it } from 'vitest';

import { gamePath, gamePreviewPath, gameSlugOf, readGameSlug } from './game-links';

describe('game page addresses (T10, P13)', () => {
  it('puts a game at /games/<slug>', () => {
    expect(gamePath('horror')).toBe('/games/horror');
  });

  it('adds a streamer’s code, and the tag of the place the link stands in', () => {
    expect(gamePath('horror', { code: 'MAYA' })).toBe('/games/horror?code=MAYA');
    expect(gamePath('szr', { code: 'MAYA', tag: 'video-12' })).toBe(
      '/games/szr?code=MAYA&s=video-12',
    );
    expect(gamePath('szr', { code: 'MAYA', tag: null })).toBe('/games/szr?code=MAYA');
  });

  it('reads a slug in either case, and nothing that could not be one', () => {
    expect(readGameSlug('szr')).toBe('szr');
    expect(readGameSlug('Horror')).toBe('horror');
    for (const bad of ['', 'a', '-horror', '1st', 'hor ror', 'horror/', 'spök', 'x'.repeat(41)]) {
      expect(readGameSlug(bad), bad).toBeNull();
    }
  });

  it('knows a game’s page from every other path', () => {
    expect(gameSlugOf('/games/horror')).toBe('horror');
    expect(gameSlugOf('/games/horror/')).toBe('horror');
    for (const other of ['/', '/games', '/games/', gamePreviewPath('horror'), '/c/horror']) {
      expect(gameSlugOf(other), other).toBeNull();
    }
  });
});
