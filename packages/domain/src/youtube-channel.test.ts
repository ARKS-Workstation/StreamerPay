import { describe, expect, it } from 'vitest';

import {
  DESCRIPTION_CODE_PATTERN,
  descriptionHasCode,
  newDescriptionCode,
  readChannelLink,
  readVideoLink,
} from './youtube-channel';

const ID = 'UC_x5XG1OV2P6uZZ5FSM9Ttw';
const handle = (name: string) => ({ by: 'name', name, first: 'handle' });

describe('a pasted YouTube channel link (plan 9.1, design 7.3)', () => {
  it.each([
    ['https://www.youtube.com/@maya.plays', handle('maya.plays')],
    ['youtube.com/@maya-plays', handle('maya-plays')],
    ['m.youtube.com/@Maya_Plays/videos', handle('Maya_Plays')],
    ['http://youtube.com/@maya?sub_confirmation=1#top', handle('maya')],
    ['https://www.youtube.com/%40maya', handle('maya')],
    ['  @maya  ', handle('maya')],
    ['https://www.youtube.com/@%E3%83%9E%E3%83%A4', null],
    [
      'https://www.youtube.com/@%E3%83%9E%E3%83%A4%E3%81%A1%E3%82%83%E3%82%93',
      handle('マヤちゃん'),
    ],
    [`https://www.youtube.com/channel/${ID}`, { by: 'id', id: ID }],
    [`youtube.com/channel/${ID}/featured`, { by: 'id', id: ID }],
    [ID, { by: 'id', id: ID }],
    ['https://www.youtube.com/c/MayaPlays', handle('MayaPlays')],
    ['https://www.youtube.com/MayaPlays', handle('MayaPlays')],
    ['https://www.youtube.com/user/oldmaya', { by: 'name', name: 'oldmaya', first: 'username' }],
  ])('reads %s', (pasted, expected) => {
    expect(readChannelLink(pasted)).toEqual(expected);
  });

  it.each([
    '',
    'maya',
    'https://www.youtube.com/',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com/shorts/abc',
    'https://www.youtube.com/playlist?list=PL1',
    'https://youtu.be/dQw4w9WgXcQ',
    'https://studio.youtube.com/channel/UC123',
    'https://www.youtube.com/channel/UCtooshort',
    'https://www.youtube.com/@',
    'https://www.youtube.com/@%zz',
    'https://youtube.com.evil.example/@maya',
    'https://evil.example/youtube.com/@maya',
    'https://user:pass@evil.example/@maya',
    'javascript:alert(1)//youtube.com/@maya',
    'https://www.twitch.tv/maya',
    'my channel is youtube.com/@maya',
    `https://www.youtube.com/@${'a'.repeat(600)}`,
  ])('refuses %j', (pasted) => {
    expect(readChannelLink(pasted)).toBeNull();
  });
});

describe('a pasted link to a video (plan 10.2)', () => {
  const VIDEO = 'dQw4w9WgX_-';

  it.each([
    `https://www.youtube.com/watch?v=${VIDEO}`,
    `https://www.youtube.com/watch?app=desktop&v=${VIDEO}&t=42s`,
    `m.youtube.com/watch?v=${VIDEO}#comments`,
    `https://music.youtube.com/watch?v=${VIDEO}`,
    `http://youtube.com/watch/?v=${VIDEO}`,
    `https://youtu.be/${VIDEO}?si=AbCdEf`,
    `youtu.be/${VIDEO}`,
    `https://www.youtube.com/shorts/${VIDEO}?feature=share`,
    `https://youtube.com/live/${VIDEO}`,
    `https://www.youtube.com/embed/${VIDEO}`,
    `https://studio.youtube.com/video/${VIDEO}/edit`,
    `  ${VIDEO}  `,
  ])('reads %s', (pasted) => {
    expect(readVideoLink(pasted)).toBe(VIDEO);
  });

  it.each([
    '',
    'my new video',
    'https://www.youtube.com/@maya',
    'https://www.youtube.com/watch',
    'https://www.youtube.com/watch?v=tooshort',
    `https://www.youtube.com/watch?v=${VIDEO}a`,
    `https://www.youtube.com/watch?list=${VIDEO}`,
    `https://www.youtube.com/playlist/${VIDEO}`,
    `https://studio.youtube.com/channel/${VIDEO}`,
    `https://youtu.be.evil.example/${VIDEO}`,
    `https://evil.example/watch?v=${VIDEO}`,
    `https://youtube.com@evil.example/watch?v=${VIDEO}`,
    `https://youtube.com.evil.example/watch?v=${VIDEO}`,
    `https://notyoutube.com/watch?v=${VIDEO}`,
    `ftp://www.youtube.com/watch?v=${VIDEO}`,
    `javascript:alert(1)//youtu.be/${VIDEO}`,
    `see youtu.be/${VIDEO}`,
    `https://youtu.be/${VIDEO}?x=${'a'.repeat(600)}`,
  ])('refuses %j', (pasted) => {
    expect(readVideoLink(pasted)).toBeNull();
  });
});

describe('the description code', () => {
  it('looks like SP-7K2Q, with no letter or digit one could misread', () => {
    const codes = Array.from({ length: 500 }, () => newDescriptionCode());
    for (const code of codes) expect(code).toMatch(DESCRIPTION_CODE_PATTERN);
    expect(new Set(codes).size).toBeGreaterThan(490);
    expect(codes.join('')).not.toMatch(/[ILOU01]/);
    expect(newDescriptionCode(() => 0)).toBe('SP-AAAA');
  });

  it.each([
    'SP-7K2Q',
    'I play horror games. sp-7k2q',
    'Business: maya@example.com\nSP-7K2Q\nTwitch: maya',
    'verify:SP–7K2Q.',
    'SP—7K2Q',
    'SP 7K2Q',
    'SP7K2Q',
    'ＳＰ－７Ｋ２Ｑ',
    'SP-7K\u200b2Q',
  ])('is found in %j', (description) => {
    expect(descriptionHasCode(description, 'SP-7K2Q')).toBe(true);
  });

  it.each(['', 'SP-7K2', 'SP-7K2QX', 'XSP-7K2Q', '7K2Q', 'SP-7K2R', 'SP--7K2Q'])(
    'is not found in %j',
    (description) => {
      expect(descriptionHasCode(description, 'SP-7K2Q')).toBe(false);
    },
  );

  it('never treats something that is not a code as found', () => {
    expect(descriptionHasCode('anything .* at all', 'SP-.*')).toBe(false);
    expect(descriptionHasCode('SP-', 'SP-')).toBe(false);
  });
});
