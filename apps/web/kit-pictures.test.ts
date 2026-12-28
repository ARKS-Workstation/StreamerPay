import { crc32, deflateSync, inflateSync } from 'node:zlib';

import { ROUTE_LIMITS } from '@sp/config';
import { createRateLimiter, createSessionStore, migrate, type SessionStore } from '@sp/db';
import { hashSessionToken, SESSION_COOKIE_NAME } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { themeColors } from '@sp/ui/tokens';
import postgres from 'postgres';
import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { KIT_PICTURES, kitPictureFile, type KitPicture } from './lib/kit-files';

/** The pictures in a streamer's kit (plan 9.9, T41, T44; design 7.3), as they are drawn. */

type Pixel = [red: number, green: number, blue: number, alpha: number];
interface Drawing {
  width: number;
  height: number;
  at(x: number, y: number): Pixel;
}

/** The one of its three neighbours that a byte is written against (PNG, filter type 4). */
function paeth(left: number, up: number, corner: number): number {
  const guess = left + up - corner;
  const [toLeft, toUp, toCorner] = [left, up, corner].map((value) => Math.abs(guess - value)) as [
    number,
    number,
    number,
  ];
  if (toLeft <= toUp && toLeft <= toCorner) return left;
  return toUp <= toCorner ? up : corner;
}

/** Reads a PNG as the drawing writes it: eight bits a channel with alpha, not interlaced. */
function decodePng(png: Buffer): Drawing {
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  expect([...png.subarray(24, 29)]).toEqual([8, 6, 0, 0, 0]);
  const parts: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') {
      parts.push(png.subarray(at + 8, at + 8 + length));
    }
    at += length + 12;
  }
  const raw = inflateSync(Buffer.concat(parts));
  const row = width * 4;
  const out = Buffer.alloc(row * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (row + 1)] ?? 0;
    for (let i = 0; i < row; i += 1) {
      const left = i < 4 ? 0 : (out[y * row + i - 4] ?? 0);
      const up = y === 0 ? 0 : (out[(y - 1) * row + i] ?? 0);
      const corner = i < 4 || y === 0 ? 0 : (out[(y - 1) * row + i - 4] ?? 0);
      const against = [0, left, up, (left + up) >> 1, paeth(left, up, corner)][filter] ?? 0;
      out[y * row + i] = ((raw[y * (row + 1) + 1 + i] ?? 0) + against) & 0xff;
    }
  }
  return {
    width,
    height,
    at: (x, y) => [...out.subarray(y * row + x * 4, y * row + x * 4 + 4)] as Pixel,
  };
}

/** A small PNG in one colour, which stands for a game's art. */
function plainPng(color: readonly [number, number, number]): string {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const row = Buffer.from([0, ...color, ...color, ...color]);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.from([0, 0, 0, 3, 0, 0, 0, 4, 8, 2, 0, 0, 0])),
    chunk('IDAT', deflateSync(Buffer.concat([row, row, row, row]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

const colors = themeColors('dark');
const rgb = (hex: string) =>
  [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];
const near = ([r, g, b]: Pixel, [red, green, blue]: [number, number, number], by: number) =>
  Math.abs(r - red) + Math.abs(g - green) + Math.abs(b - blue) <= by;

/** The smallest box that holds every pixel for which `is` holds, from `top` down. */
function box(drawing: Drawing, is: (pixel: Pixel) => boolean, top = 0) {
  const found = { left: Infinity, right: -1, top: Infinity, bottom: -1 };
  for (let y = top; y < drawing.height; y += 1) {
    for (let x = 0; x < drawing.width; x += 1) {
      if (!is(drawing.at(x, y))) continue;
      found.left = Math.min(found.left, x);
      found.right = Math.max(found.right, x);
      found.top = Math.min(found.top, y);
      found.bottom = Math.max(found.bottom, y);
    }
  }
  return found;
}

const LONGEST = 'WMWM_WMWM_WMWM_WM_27';

describe('what the pictures show', () => {
  const real = fetch;
  /** Whoever outside was asked for something. The drawing has a file of its own as a `data:` one. */
  const outside = vi.fn((_url: string) => Promise.reject<Response>(new TypeError('fetch failed')));
  beforeEach(() => {
    // The drawing finds its fonts from the folder the server runs in, and would ask another
    // company's server for letters that they lack.
    vi.resetModules();
    vi.spyOn(process, 'cwd').mockReturnValue(import.meta.dirname);
    outside.mockClear();
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith('data:') ? real(input, init) : outside(url);
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    expect(outside).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  const art = async (
    picture: KitPicture,
    {
      code = 'MAYA',
      title = 'Horror game',
      freeCopy = true,
      capsule = null,
    }: { code?: string; title?: string; freeCopy?: boolean; capsule?: string | null } = {},
  ): Promise<{ png: Buffer; drawing: Drawing }> => {
    const { CodeCard, PanelArt } = await import('./dashboard-ui/kit-art');
    const { drawPicture } = await import('./lib/preview');
    const element =
      picture === 'panel'
        ? createElement(PanelArt, { game: { slug: 'horror', title }, code, freeCopy, capsule })
        : createElement(CodeCard, { code, freeCopy });
    const png = Buffer.from(await drawPicture(element, KIT_PICTURES[picture]));
    return { png, drawing: decodePng(png) };
  };
  const accent = (pixel: Pixel) => pixel[3] > 200 && near(pixel, rgb(colors.accent), 60);

  it.each([
    ['MAYA', 'Horror game'],
    ['ABC', 'SZR'],
    [LONGEST, 'The Cozy Mountain Winter Tales of 1987'],
  ])('is a panel of 320 pixels that holds %s and %s', async (code, title) => {
    const { drawing } = await art('panel', { code, title });
    expect([drawing.width, drawing.height]).toEqual([320, 400]);
    // Solid everywhere: Twitch puts it on dark and on light.
    expect(box(drawing, (pixel) => pixel[3] < 255).right).toBe(-1);
    // Under the capsule, every word stands inside the margins.
    const words = box(drawing, (pixel) => !near(pixel, rgb(colors.bg), 24), 190);
    expect(words.left).toBeGreaterThanOrEqual(15);
    expect(words.right).toBeLessThanOrEqual(304);
    expect(words.bottom).toBeLessThanOrEqual(388);
    // The code is as wide as it can be, and its letters are never too small to read.
    const letters = box(drawing, accent, 190);
    expect(letters.bottom - letters.top + 1).toBeGreaterThanOrEqual(15);
    if (code === LONGEST) expect(letters.right - letters.left).toBeGreaterThan(250);
  });

  it.each(['MAYA', 'ABC', LONGEST])('is a card for a Short that holds %s', async (code) => {
    const { drawing } = await art('card', { code });
    expect([drawing.width, drawing.height]).toEqual([900, 240]);
    // A panel at 92% with round corners, and the video around them.
    for (const [x, y] of [
      [0, 0],
      [899, 0],
      [0, 239],
      [899, 239],
    ] as const) {
      expect(drawing.at(x, y)[3]).toBe(0);
    }
    expect(drawing.at(20, 120)[3]).toBe(Math.round(0.92 * 255));
    const words = box(drawing, (pixel) => pixel[3] > 245);
    expect(words.left).toBeGreaterThanOrEqual(38);
    expect(words.right).toBeLessThanOrEqual(862);
    expect(words.top).toBeGreaterThanOrEqual(16);
    expect(words.bottom).toBeLessThanOrEqual(224);
    // On a phone the card is a little over a third as wide as here.
    const letters = box(drawing, accent);
    expect(letters.bottom - letters.top + 1).toBeGreaterThanOrEqual(38);
  });

  it('shows the capsule once there is one, in place of the wash', async () => {
    const plain = await art('panel');
    const { drawing } = await art('panel', { capsule: plainPng([255, 0, 0]) });
    const isRed = (pixel: Pixel) => near(pixel, [255, 0, 0], 12);
    expect(box(plain.drawing, isRed).right).toBe(-1);
    expect(box(drawing, isRed)).toEqual({ left: 0, right: 319, top: 0, bottom: 175 });
    // The words under it are the same.
    for (const y of [200, 260, 300, 380]) {
      for (const x of [16, 60, 200]) expect(drawing.at(x, y)).toEqual(plain.drawing.at(x, y));
    }
  });

  it('says that a copy was free only when it was (Creator Terms 19.4)', async () => {
    for (const picture of ['panel', 'card'] as const) {
      const free = await art(picture, { freeCopy: true });
      const bought = await art(picture, { freeCopy: false });
      expect(free.png.equals(bought.png)).toBe(false);
    }
  });

  it('has the game’s ID for a title that our letters lack, and asks nobody for them', async () => {
    const { drawing } = await art('panel', { title: '恐怖ゲーム' });
    expect(drawing.width).toBe(320);
  });
});

describe('the route', () => {
  const db = useTestDatabase();
  const NOW = new Date('2027-03-01T10:00:00Z');
  let app: postgres.Sql;
  let sessions: SessionStore;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app, { clock: () => NOW });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => app.end({ timeout: 5 }));
  afterEach(() => {
    vi.restoreAllMocks();
  });

  type Asked = {
    game?: string;
    picture?: string;
    /** Finds what is in the bucket. */
    read?: (file: string) => Promise<string | null>;
  };
  /** Asks the route as the server has it. */
  const ask = async (cookie: string | null, asked: Asked = {}) => {
    const { game = 'horror', picture = 'panel', read = () => Promise.resolve(null) } = asked;
    vi.resetModules();
    vi.spyOn(process, 'cwd').mockReturnValue(import.meta.dirname);
    const { kitPictureRoute } = await import('./lib/kit-pictures');
    const route = kitPictureRoute(() => ({
      ...{ sql: app, sessions, read },
      limiter: createRateLimiter(app, (scope, value) => hashSessionToken(`${scope}:${value}`)),
    }));
    return route(
      new Request('https://streamerpay.example/dashboard/tools/kit', {
        ...(cookie ? { headers: { cookie } } : {}),
      }),
      { params: Promise.resolve({ game, picture }) },
    );
  };
  let made = 0;
  async function someone({ agreed = true } = {}) {
    const name = `kit_${(made += 1)}`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized)
      VALUES (${`${name}@example.com`}, ${`${name}@example.com`}) RETURNING id
    `;
    const userId = user?.id ?? '';
    await db.sql`
      WITH c AS (INSERT INTO creators (user_id, handle) VALUES (${userId}, ${name}) RETURNING id)
      INSERT INTO creator_codes (creator_id, code, is_primary)
      SELECT id, ${name.toUpperCase()}, true FROM c
    `;
    if (agreed) {
      await db.sql`
        INSERT INTO terms_acceptances (user_id, document, version)
        VALUES (${userId}, 'creator', '1.0')
      `;
    }
    const { token } = await sessions.signIn({ userId, method: 'twitch', presentedToken: null });
    return { code: name.toUpperCase(), cookie: `${SESSION_COOKIE_NAME}=${token}` };
  }

  it('gives a creator their own pictures, as files with a name', async () => {
    const maya = await someone();
    for (const picture of ['panel', 'card'] as const) {
      const answer = await ask(maya.cookie, { picture });
      expect(answer.status).toBe(200);
      const { path, file } = kitPictureFile(picture, 'horror', maya.code, false);
      expect(file).toBe(`streamerpay-horror-${picture}-${maya.code}.png`);
      expect(path).toBe(`/dashboard/tools/kit/horror/${picture}?code=${maya.code}`);
      expect(Object.fromEntries(answer.headers)).toMatchObject({
        'content-type': 'image/png',
        'content-disposition': `attachment; filename="${file}"`,
        'cache-control': 'private, max-age=3600',
      });
      const { width, height } = decodePng(Buffer.from(await answer.arrayBuffer()));
      expect({ width, height }).toEqual(KIT_PICTURES[picture]);
    }
  });

  it('has another address once they got the game for free, and says so by itself', async () => {
    const maya = await someone();
    const [bought, free] = [false, true].map((freeCopy) =>
      kitPictureFile('card', 'horror', maya.code, freeCopy),
    );
    // A browser keeps a picture for an hour, by its address, and saves it under the same name.
    expect(free?.path).not.toBe(bought?.path);
    expect(free?.file).toBe(bought?.file);
    const drawn = async () =>
      Buffer.from(await (await ask(maya.cookie, { picture: 'card' })).arrayBuffer());
    const before = await drawn();
    expect((await drawn()).equals(before)).toBe(true);
    await db.sql`
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT k.user_id, g.id, 'creator'
      FROM games g, creators k JOIN creator_codes c ON c.creator_id = k.id
      WHERE g.slug = 'horror' AND c.code = ${maya.code}
    `;
    // Whatever the address says, what it shows goes by what they have.
    expect((await drawn()).equals(before)).toBe(false);
  });

  it('is for a signed-in creator with a dashboard, and for pictures that there are', async () => {
    const joining = await someone({ agreed: false });
    for (const cookie of [null, joining.cookie]) expect((await ask(cookie)).status).toBe(401);
    const maya = await someone();
    for (const odd of [
      ...[{ game: 'nothing' }, { game: '../horror' }],
      ...[{ picture: 'banner' }, { picture: 'toString' }],
    ]) {
      expect((await ask(maya.cookie, odd)).status, JSON.stringify(odd)).toBe(404);
    }
  });

  it('is asked for again soon when the capsule did not load', async () => {
    const maya = await someone();
    await db.sql`
      INSERT INTO game_media (game_id, kind, position, file, alt)
      SELECT id, 'capsule', 1, 'games/horror/capsule.jpg', 'A wood at night' FROM games
      WHERE slug = 'horror'
    `;
    try {
      const read = vi.fn(() => Promise.resolve(null));
      const answer = await ask(maya.cookie, { read });
      expect(answer.headers.get('cache-control')).toBe('private, max-age=60');
      expect(read).toHaveBeenCalledWith('games/horror/capsule.jpg');
      // The card has no art in it, and does not ask for any.
      read.mockClear();
      const card = await ask(maya.cookie, { picture: 'card', read });
      expect(card.headers.get('cache-control')).toBe('private, max-age=3600');
      expect(read).not.toHaveBeenCalled();
    } finally {
      await db.sql`DELETE FROM game_media WHERE kind = 'capsule'`;
    }
  });

  it('draws no more of them for one creator than anybody needs (3.10)', async () => {
    const maya = await someone();
    expect((await ask(maya.cookie, { picture: 'card' })).status).toBe(200);
    const { limit } = ROUTE_LIMITS['kit.picture'].account;
    await db.sql`UPDATE rate_limit_hits SET count = ${limit}`;
    expect((await ask(maya.cookie, { picture: 'card' })).status).toBe(429);
  });
});
