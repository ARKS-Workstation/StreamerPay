import { describe, expect, it } from 'vitest';

import { creatorPagePath, gamePath, gamePreviewPath } from './game-links';
import { isLinkOf, readStreamerLink } from './streamer-link';

const read = (path: string) => readStreamerLink(new URL(path, 'https://streamerpay.example'));

describe('a streamer’s link (T10, 9.9)', () => {
  it('is a game’s page with a code, and a tag', () => {
    expect(read(gamePath('horror', { code: 'MAYA' }))).toEqual({
      ...{ gameSlug: 'horror', code: 'MAYA', handle: null, tag: null },
    });
    expect(read(gamePath('szr', { code: 'MAYA_99', tag: 'video-12' }))).toEqual({
      ...{ gameSlug: 'szr', code: 'MAYA_99', handle: null, tag: 'video-12' },
    });
    // As people write it by hand.
    expect(read('/games/Horror/?s=panel&code=%20maya+#buy')).toEqual({
      ...{ gameSlug: 'horror', code: 'MAYA', handle: null, tag: 'panel' },
    });
  });

  it('is their own page, whatever code is put after it', () => {
    const maya = { gameSlug: null, code: null, handle: 'maya', tag: null };
    expect(read(creatorPagePath('maya'))).toEqual(maya);
    expect(read(creatorPagePath('maya', 'profile'))).toEqual({ ...maya, tag: 'profile' });
    expect(read('/c/Maya/?code=ALEX')).toEqual(maya);
  });

  it.each([
    '/',
    '/?code=MAYA',
    '/games?code=MAYA',
    '/games/horror',
    '/games/horror?code=',
    '/games/horror?code=ab',
    '/games/horror?code=ma-ya',
    '/games/horror?code=%C3%9F99',
    '/games/horror?code=MAYA&code=ALEX',
    '/games/horror?Code=MAYA',
    '/games/horror#code=MAYA',
    `${gamePreviewPath('horror')}?code=MAYA`,
    '/c',
    '/c/ab',
    '/c/maya/preview',
  ])('is not %s', (path) => {
    expect(read(path)).toBeNull();
  });

  it('leaves out a tag that could not be ours, or that is there twice', () => {
    expect(read('/games/horror?code=MAYA&s=a%20b')).toMatchObject({ code: 'MAYA', tag: null });
    expect(read('/c/maya?s=a&s=b')).toMatchObject({ handle: 'maya', tag: null });
  });

  it('sells for the streamer whose code or page it is, and only for a game there is', () => {
    const maya = { codes: ['MAYA', 'MAYAPLAYS'], handle: 'maya' };
    const sells = (path: string) => {
      const link = read(path);
      return link !== null && isLinkOf(link, maya, ['horror', 'szr']);
    };
    expect(sells('/games/horror?code=maya')).toBe(true);
    expect(sells('/games/szr?code=MAYAPLAYS&s=video-12')).toBe(true);
    expect(sells('/c/maya?s=video-12')).toBe(true);
    expect(sells('/games/horror?code=ALEX')).toBe(false);
    expect(sells('/games/horor?code=MAYA')).toBe(false);
    expect(sells('/c/alex')).toBe(false);
    expect(sells('/c/mayaplays')).toBe(false);
  });
});
