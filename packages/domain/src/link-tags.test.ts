import { describe, expect, it } from 'vitest';

import { isLinkTag, LINK_TAG_MAX, writeLinkTag } from './link-tags';

describe('a streamer’s link tags (plan 9.3, design 7.2)', () => {
  it('takes small letters, digits, - and _, up to 32 of them', () => {
    for (const tag of ['panel', 'ep-12', 'twitch_panel', '7', 'a'.repeat(LINK_TAG_MAX)]) {
      expect(isLinkTag(tag), tag).toBe(true);
    }
    for (const tag of ['', 'my video', 'Panel', 'ep.12', 'é', 'a&b', 'a\n', 'a'.repeat(33)]) {
      expect(isLinkTag(tag), JSON.stringify(tag)).toBe(false);
    }
  });

  it('turns capitals small as they are typed, and leaves the rest for the person to fix', () => {
    expect(writeLinkTag('Ep-12_PART')).toBe('ep-12_part');
    expect(writeLinkTag('My Video!')).toBe('my video!');
  });
});
