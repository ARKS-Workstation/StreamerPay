import { createHmac } from 'node:crypto';

import { SaxesParser, type SaxesTagNS } from 'saxes';

import { fields } from './twitch-app';

/**
 * What YouTube's hub posts to our callback (plan 10.2): an Atom feed naming a video that was
 * published, or whose title or description was changed (nothing says which), or one that was deleted
 * or made private. It is taken for a hint and no more. What the video is now, we ask YouTube
 * itself, so it does not matter that notices come late, twice or out of order.
 */

export interface NoticedVideo {
  videoId: string;
  /** Its owner deleted it, or made it private. */
  gone: boolean;
}

/** What is kept of a notice until it has been handled: which videos to look up, and no title. */
export interface YouTubeNotice {
  channelId: string;
  videos: NoticedVideo[];
}

const ATOM = 'http://www.w3.org/2005/Atom';
const YOUTUBE = 'http://www.youtube.com/xml/schemas/2015';
const TOMBSTONES = 'http://purl.org/atompub/tombstones/1.0';

const VIDEO_ID = /^[A-Za-z0-9_-]{6,32}$/;

/**
 * The videos of this channel that a notice names, each once; null when it is no feed. The parser
 * is a strict one that knows no entities but XML's own, so nothing in a notice can make it read or
 * grow anything.
 */
export function readYouTubeNotice(body: Buffer, channelId: string): NoticedVideo[] | null {
  const noticed = new Map<string, boolean>();
  let root: string | null = null;
  let entry: { videoId: string; channelId: string | null; gone: boolean } | null = null;
  let words = '';
  const is = (tag: SaxesTagNS, space: string, name: string) =>
    tag.uri === space && tag.local === name;

  const parser = new SaxesParser({ xmlns: true, position: false });
  parser.on('opentag', (tag) => {
    root ??= `${tag.uri} ${tag.local}`;
    words = '';
    if (is(tag, ATOM, 'entry')) entry = { videoId: '', channelId: null, gone: false };
    if (is(tag, TOMBSTONES, 'deleted-entry')) {
      const videoId = (tag.attributes.ref?.value ?? '').replace(/^yt:video:/, '');
      entry = { videoId, channelId: null, gone: true };
    }
  });
  parser.on('text', (text) => {
    words += text;
  });
  parser.on('closetag', (tag) => {
    if (!entry) return;
    const text = words.trim();
    words = '';
    if (is(tag, YOUTUBE, 'videoId')) entry.videoId = text;
    if (is(tag, YOUTUBE, 'channelId')) entry.channelId = text;
    // A deletion names its channel only by its page, and not always.
    if (entry.gone && is(tag, ATOM, 'uri')) entry.channelId = text.split('/').at(-1) ?? null;
    if (!is(tag, ATOM, 'entry') && !is(tag, TOMBSTONES, 'deleted-entry')) return;
    const { videoId, gone } = entry;
    const ours = entry.channelId === channelId || (gone && entry.channelId === null);
    // Named as changed and as gone, it is looked up as one that changed.
    if (ours && VIDEO_ID.test(videoId))
      noticed.set(videoId, gone && noticed.get(videoId) !== false);
    entry = null;
  });
  try {
    parser.write(body.toString('utf8')).close();
  } catch {
    return null;
  }
  if (root !== `${ATOM} feed`) return null;
  return [...noticed].map(([videoId, gone]) => ({ videoId, gone }));
}

/**
 * The ID a notice is stored under. The hub gives it none, and sends the same bytes again when our
 * answer did not reach it. It is keyed, so that it tells nobody which video the notice was about.
 */
export const youTubeNoticeKey = (secret: string, body: Buffer): string =>
  createHmac('sha256', secret).update('notice:').update(body).digest('hex');

/** Reads a stored notice back; null when there is nothing in it, as once it has been handled. */
export function readStoredNotice(payload: unknown): YouTubeNotice | null {
  const { channelId, videos } = fields(payload);
  if (typeof channelId !== 'string' || !Array.isArray(videos)) return null;
  return {
    channelId,
    videos: videos.flatMap((one) => {
      const { videoId, gone } = fields(one);
      return typeof videoId === 'string' ? [{ videoId, gone: gone === true }] : [];
    }),
  };
}
