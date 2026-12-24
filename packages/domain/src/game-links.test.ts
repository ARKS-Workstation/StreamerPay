import { describe, expect, it } from 'vitest';

import { gamePath, gamePreviewPath, gameSlugOf, readGameSlug } from './game-links';

describe('game page addresses (T10, P13)', () => {
  it('puts a game at /games/<slug>', () => {
    expect(gamePath('horror')).toBe('/games/horror');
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
