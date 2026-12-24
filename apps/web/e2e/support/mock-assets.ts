import { readFile } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';

import { serve, type MockServer } from './mock-http';

/**
 * A stand-in for the public `assets` bucket (plan 3.1), serving the test pictures and the
 * two-second clip in `assets/`, with the CORS header the real bucket needs for a trailer's
 * captions. Only the horror game has any: the other two show what a page looks like before its
 * art arrives. It plays the platforms' picture hosts as well, with a streamer's channel picture.
 */
const FILES = join(import.meta.dirname, 'assets');

const TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webm': 'video/webm',
  '.vtt': 'text/vtt; charset=utf-8',
};

export function startMockAssets(port: number): Promise<MockServer> {
  return serve(port, async (_request, response, url) => {
    const file = join(FILES, decodeURIComponent(url.pathname));
    const type = TYPES[extname(file)];
    if (!type || !file.startsWith(`${FILES}${sep}`)) return;
    const body = await readFile(file).catch(() => null);
    if (!body) return;
    response.writeHead(200, {
      'Content-Type': type,
      'Content-Length': body.length,
      'Access-Control-Allow-Origin': '*',
    });
    response.end(body);
  });
}

/** The horror game's `game_media` rows, for the files above. */
export const HORROR_MEDIA = [
  {
    kind: 'key_art',
    position: 1,
    file: 'games/horror/key-art.jpg',
    alt: 'Horror game: a pale light between the trees of a dark wood',
  },
  {
    kind: 'trailer',
    position: 1,
    file: 'games/horror/trailer.webm',
    alt: 'A small light deep in the wood',
    poster: 'games/horror/trailer.jpg',
    captions: 'games/horror/trailer.en.vtt',
  },
  ...[1, 2, 3, 4].map((position) => ({
    kind: 'screenshot',
    position,
    file: `games/horror/screenshot-${position}.jpg`,
    alt: `The wood at night, picture ${position}`,
  })),
] as const;
