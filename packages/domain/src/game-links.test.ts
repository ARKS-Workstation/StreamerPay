import { describe, expect, it } from 'vitest';

import {
  checkoutPath,
  checkoutSlugOf,
  creatorAvatarPath,
  creatorHandleOf,
  creatorPagePath,
  creatorPreviewPath,
  creatorVideoPicturePath,
  gamePath,
  gamePreviewPath,
  gameSlugOf,
  invitePath,
  readCreatorHandle,
  readGameSlug,
} from './game-links';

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

  it('puts a streamer at /c/<handle>, with a tag, and reads it in either case (T10)', () => {
    expect(creatorPagePath('maya')).toBe('/c/maya');
    expect(creatorPagePath('maya', 'profile')).toBe('/c/maya?s=profile');
    expect(creatorHandleOf('/c/maya')).toBe('maya');
    expect(creatorHandleOf('/c/Maya_99/')).toBe('maya_99');
    for (const other of ['/', '/c', '/c/', '/c/ab', '/c/maya/card', '/c/ma%20ya', '/games/maya']) {
      expect(creatorHandleOf(other), other).toBeNull();
    }
  });

  it('keeps a streamer’s pictures under their page, and applies no code there', () => {
    for (const picture of [
      creatorAvatarPath('maya'),
      creatorPreviewPath('maya'),
      creatorVideoPicturePath('maya', 'dQw4w9WgXcQ'),
    ]) {
      expect(picture).toMatch(/^\/c\/maya\/[a-z]+(?:\/dQw4w9WgXcQ)?$/);
      expect(creatorHandleOf(picture)).toBeNull();
    }
    expect(creatorVideoPicturePath('maya', '../avatar')).toBe('/c/maya/videos/..%2Favatar');
  });

  it('reads a handle in either case, and nothing that could not be one', () => {
    expect(readCreatorHandle('Maya_99')).toBe('maya_99');
    for (const bad of ['', 'ab', 'ma ya', 'maya/', 'måya', 'x'.repeat(21)]) {
      expect(readCreatorHandle(bad), bad).toBeNull();
    }
  });

  it('puts buying a game at /checkout/<slug>, and knows it from every other path', () => {
    expect(checkoutPath('horror')).toBe('/checkout/horror');
    expect(checkoutSlugOf('/checkout/horror')).toBe('horror');
    expect(checkoutSlugOf('/checkout/Horror/')).toBe('horror');
    for (const other of ['/checkout', '/checkout/', '/checkout/horror/pay', '/games/horror', '/']) {
      expect(checkoutSlugOf(other), other).toBeNull();
    }
    expect(gameSlugOf(checkoutPath('horror'))).toBeNull();
  });

  it('invites another streamer by the one’s code, at the page every sign-up starts on (P26)', () => {
    expect(invitePath('MAYA_99')).toBe('/join?ref=MAYA_99');
  });

  it('knows a game’s page from every other path', () => {
    expect(gameSlugOf('/games/horror')).toBe('horror');
    expect(gameSlugOf('/games/horror/')).toBe('horror');
    for (const other of ['/', '/games', '/games/', gamePreviewPath('horror'), '/c/horror']) {
      expect(gameSlugOf(other), other).toBeNull();
    }
  });
});
