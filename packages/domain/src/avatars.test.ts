import { describe, expect, it } from 'vitest';

import { channelAvatarUrl, videoPictureUrl } from './avatars';

describe('channel pictures', () => {
  it.each([
    'https://yt3.ggpht.com/ytc/abc=s240-c-k-c0x00ffffff-no-rj',
    'https://yt3.googleusercontent.com/abc=s240',
    'https://static-cdn.jtvnw.net/jtv_user_pictures/maya-profile_image-300x300.png',
  ])('are taken from the platform: %s', (url) => {
    expect(channelAvatarUrl(url)).toBe(url);
  });

  it('reads an address without its scheme as https', () => {
    expect(channelAvatarUrl('//yt3.ggpht.com/a')).toBe('https://yt3.ggpht.com/a');
  });

  it.each([
    null,
    '',
    'not an address',
    'http://yt3.ggpht.com/a',
    'https://yt3.ggpht.com:8443/a',
    'https://yt3.ggpht.com.evil.example/a',
    'https://evil.example/yt3.ggpht.com/a',
    'https://user@yt3.ggpht.com/a',
    'http://169.254.169.254/latest/meta-data',
    'http://localhost:3152/avatar.png',
    'data:image/png;base64,AAAA',
    `https://yt3.ggpht.com/${'a'.repeat(3000)}`,
  ])('are refused from anywhere else: %j', (url) => {
    expect(channelAvatarUrl(url)).toBeNull();
  });

  it('come from a stand-in only when the checks name it', () => {
    const url = 'http://localhost:3152/avatar.png';
    expect(channelAvatarUrl(url, ['http://localhost:3152'])).toBe(url);
    expect(channelAvatarUrl(url, ['http://localhost:3153'])).toBeNull();
  });
});

describe('a video’s picture', () => {
  it('is YouTube’s own, for every video, and a stand-in’s only when the checks name it', () => {
    expect(videoPictureUrl('dQw4w9WgXcQ')).toBe('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
    expect(videoPictureUrl('dQw4w9WgXcQ', 'http://localhost:3152')).toBe(
      'http://localhost:3152/vi/dQw4w9WgXcQ/hqdefault.jpg',
    );
    const odd = new URL(videoPictureUrl('../../evil?x=#y'));
    expect(odd.origin).toBe('https://i.ytimg.com');
    expect(odd.pathname).toMatch(/^\/vi\/[^/]+\/hqdefault\.jpg$/);
  });
});
