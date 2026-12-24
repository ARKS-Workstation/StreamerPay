import { describe, expect, it } from 'vitest';

import {
  FIXTURE_YOUTUBE_CHANNEL as CHANNEL,
  WEBSUB_FIXTURE_SECRET as SECRET,
  YOUTUBE_NOTICE,
} from './fixtures/youtube-websub';
import { readStoredNotice, readYouTubeNotice, youTubeNoticeKey } from './youtube-notice';
import { webSubSignature } from './youtube-websub';

const OTHER = 'UCs0me0nesE1sesChanne1_b';
const read = (body: string, channelId: string = CHANNEL.id) =>
  readYouTubeNotice(Buffer.from(body), channelId);

describe('what a notice of YouTube’s names (plan 10.2)', () => {
  it('is the video that was published or changed, whatever its title holds', () => {
    const title = 'Lights off & <yt:videoId>another1234</yt:videoId> — part “2”';
    expect(read(YOUTUBE_NOTICE.changed({ id: 'k3Vq9ZtLw2M', title }))).toEqual([
      { videoId: 'k3Vq9ZtLw2M', gone: false },
    ]);
  });

  it('is the video that was deleted or made private', () => {
    const body = YOUTUBE_NOTICE.deleted({ id: '-_Vq9ZtLw2M' });
    expect(read(body)).toEqual([{ videoId: '-_Vq9ZtLw2M', gone: true }]);
    // Some deletions do not say whose it was. Which subscription it came for, we know.
    const unsigned = body.replace(/<at:by>[^]*<\/at:by>/, '');
    expect(unsigned).not.toContain(CHANNEL.id);
    expect(read(unsigned)).toEqual([{ videoId: '-_Vq9ZtLw2M', gone: true }]);
  });

  it('is each video once, and none of another channel’s', () => {
    const [one, two] = [{ id: 'aaaaaaaaaa1' }, { id: 'aaaaaaaaaa2' }];
    const mixed = YOUTUBE_NOTICE.changed(one, two, one, {
      id: 'aaaaaaaaaa3',
      channelId: OTHER,
    });
    expect(read(mixed)).toEqual([
      { videoId: 'aaaaaaaaaa1', gone: false },
      { videoId: 'aaaaaaaaaa2', gone: false },
    ]);
    expect(read(YOUTUBE_NOTICE.deleted({ id: 'aaaaaaaaaa3', channelId: OTHER }))).toEqual([]);
    expect(read(YOUTUBE_NOTICE.changed({ id: 'not,a,video' }))).toEqual([]);
    // Both at once: it is looked up.
    const [entry = ''] =
      /<at:deleted-entry[^]*<\/at:deleted-entry>/.exec(YOUTUBE_NOTICE.deleted(one)) ?? [];
    const tombstone = entry.replace(
      ' ref=',
      ' xmlns:at="http://purl.org/atompub/tombstones/1.0" ref=',
    );
    const both = YOUTUBE_NOTICE.changed(one);
    expect(read(both.replace('</feed>', `${tombstone}</feed>`))).toEqual([
      { videoId: 'aaaaaaaaaa1', gone: false },
    ]);
    expect(read(both.replace('<entry>', `${tombstone}<entry>`))).toEqual([
      { videoId: 'aaaaaaaaaa1', gone: false },
    ]);
  });

  it('knows its elements by their namespace, not by the prefix a feed happens to use', () => {
    const body = YOUTUBE_NOTICE.changed({ id: 'k3Vq9ZtLw2M' })
      .replaceAll('yt:videoId', 'tube:videoId')
      .replaceAll('yt:channelId', 'tube:channelId')
      .replace('xmlns:yt=', 'xmlns:tube=');
    expect(read(body)).toEqual([{ videoId: 'k3Vq9ZtLw2M', gone: false }]);
    const foreign = YOUTUBE_NOTICE.changed({ id: 'k3Vq9ZtLw2M' }).replace(
      'http://www.youtube.com/xml/schemas/2015',
      'http://elsewhere.example/schema',
    );
    expect(read(foreign)).toEqual([]);
  });

  it('is nothing we could read when it is no feed', () => {
    const feed = YOUTUBE_NOTICE.changed({ id: 'k3Vq9ZtLw2M' });
    for (const body of [
      '',
      'hello',
      '{"videoId":"k3Vq9ZtLw2M"}',
      feed.slice(0, -20),
      feed.replace('</yt:videoId>', ''),
      '<html><body>Moved</body></html>',
      feed.replace(' xmlns="http://www.w3.org/2005/Atom"', ''),
    ]) {
      expect(read(body)).toBeNull();
    }
    expect(read(YOUTUBE_NOTICE.changed().replace(/<entry>[^]*<\/entry>/, ''))).toEqual([]);
  });

  it('expands no entity but XML’s own', () => {
    const lol = Array.from({ length: 30 }, (_, i) => `<!ENTITY l${i + 1} "&l${i};&l${i};">`);
    const bomb = `<?xml version="1.0"?><!DOCTYPE feed [<!ENTITY l0 "ha">${lol.join('')}
      <!ENTITY file SYSTEM "file:///etc/passwd">]>`;
    const feed = YOUTUBE_NOTICE.changed({ id: 'k3Vq9ZtLw2M' }).replace(/^<\?xml[^>]*\?>/, '');
    for (const entity of ['&l30;', '&file;']) {
      const body = `${bomb}${feed.replace('Night one', entity)}`;
      const before = performance.now();
      expect(read(body)).toBeNull();
      expect(performance.now() - before).toBeLessThan(1000);
    }
  });

  it('is stored under an ID that tells neither the video nor its signature', () => {
    const body = Buffer.from(YOUTUBE_NOTICE.changed({ id: 'k3Vq9ZtLw2M' }));
    const key = youTubeNoticeKey(SECRET, body);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(youTubeNoticeKey(SECRET, Buffer.from(body))).toBe(key);
    const later = { id: 'k3Vq9ZtLw2M', updated: '2026-12-24T18:09:00+00:00' };
    expect(youTubeNoticeKey(SECRET, Buffer.from(YOUTUBE_NOTICE.changed(later)))).not.toBe(key);
    expect(youTubeNoticeKey(`${SECRET}x`, body)).not.toBe(key);
    expect(webSubSignature(SECRET, body, 'sha256')).not.toContain(key);
  });

  it('is read back as it was stored, and as nothing once it has been emptied', () => {
    const notice = {
      channelId: CHANNEL.id,
      videos: [
        { videoId: 'k3Vq9ZtLw2M', gone: false },
        { videoId: '-_Vq9ZtLw2M', gone: true },
      ],
    };
    expect(readStoredNotice(JSON.parse(JSON.stringify(notice)))).toEqual(notice);
    expect(readStoredNotice({})).toBeNull();
    expect(readStoredNotice(null)).toBeNull();
    expect(readStoredNotice({ channelId: CHANNEL.id, videos: [null, { videoId: 7 }] })).toEqual({
      channelId: CHANNEL.id,
      videos: [],
    });
  });
});
