import { once } from 'node:events';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { Writable } from 'node:stream';

import { dueBroadcasts, migrate, recordVideo, watchYouTubeChannel } from '@sp/db';
import { seedPlay } from '@sp/db/fixtures';
import { createLogger } from '@sp/domain';
import { linkChecker, youTubeApi, type LinkCheck, type LinkChecker } from '@sp/integrations';
import { YouTubeStandIn, type HostedVideo } from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { checkVideoLinks, linkCheckJob, type LinkCheckDeps } from './youtube-links';
import { checkBroadcasts } from './youtube-live';

const NOW = new Date('2026-12-24T18:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const DAY = 1440;
const CHANNEL = 'UCm0ssyR00kPlaysH0rr0r_a';
const VIDEO = 'n1ghtSh1ftA';
const videoId = (n: number) => `v${String(n).padStart(10, '0')}`;

const OUR_HOSTS = ['streamerpay.example'];
const SITE = 'https://streamerpay.example';
/** What the streamer copies from their dashboard. */
const OWN = `${SITE}/games/horror?code=MOSSY`;
/** Under every video: links of the streamer's that have nothing to do with us. */
const OTHERS = 'Discord: https://discord.example/mossy\nMerch: https://shop.example/mossyrook';
const NOTHING = { working: 0, missing: 0, shorts: 0, undecided: 0, gone: 0 };

describe('the links under our videos (plan 10.2, 10.4, 10.5)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let creatorId: string;
  let youTube: YouTubeStandIn;
  let now: Date;
  /** Where the links to other sites come out, elsewhere unless it says so here. */
  const ends = new Map<string, LinkCheck | Error>();
  const followed: string[] = [];
  /** The videos whose page as a Short opens or leads away; of any other YouTube does not say. */
  const shortsPages = new Map<string, boolean>();
  const lines: string[] = [];
  const log = createLogger(
    { level: 'debug' },
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    }),
  );

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    await db.sql`UPDATE games SET stream_names = ARRAY['NightShift'] WHERE slug = 'horror'`;
    const [creator] = await db.sql<{ id: string }[]>`
      WITH u AS (
        INSERT INTO users (email, email_normalized)
        VALUES ('mossyrook@example.test', 'mossyrook@example.test') RETURNING id
      )
      INSERT INTO creators (user_id, handle) SELECT id, 'mossyrook' FROM u RETURNING id
    `;
    creatorId = creator?.id ?? '';
    await db.sql`
      INSERT INTO creator_codes (creator_id, code, is_primary)
      VALUES (${creatorId}, 'MOSSY', true), (${creatorId}, 'ROOK77', false)
    `;
    const watched = { creatorId, channelId: CHANNEL, now: NOW };
    await sql.begin((tx) => watchYouTubeChannel(tx, watched));
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM videos`;
    youTube = new YouTubeStandIn();
    now = NOW;
    for (const world of [ends, shortsPages]) world.clear();
    for (const record of [followed, lines]) record.length = 0;
  });

  const follow: LinkChecker = (link) => {
    followed.push(link);
    const end = ends.get(link) ?? { outcome: 'elsewhere', status: 200 };
    return end instanceof Error ? Promise.reject(end) : Promise.resolve(end);
  };
  const deps = (): LinkCheckDeps => ({
    ...{ sql, youTube: youTubeApi(youTube.settings), follow, ourHosts: OUR_HOSTS, origin: SITE },
    // An email about a missing link is tested in `link-fix.test.ts`.
    queue: { send: () => Promise.reject(new Error('no wording is approved')) },
    opensAsShort: (id) => Promise.resolve(shortsPages.get(id) ?? null),
    clock: () => now,
  });
  /** Changes what YouTube shows of a video of ours. */
  const host = (video: Partial<HostedVideo>, id = VIDEO) =>
    youTube.videos.set(id, {
      ...{ channelId: CHANNEL, title: 'NightShift, part 1', description: OTHERS },
      ...youTube.videos.get(id),
      ...video,
    });
  /** What a notice, or the daily look at the uploads, puts on record at this minute. */
  const found = async (minute = 0, { edited = false } = {}) => {
    const ids = [...youTube.videos.keys()];
    for (let from = 0; from < ids.length; from += 50) {
      for (const video of await youTubeApi(youTube.settings).videos(ids.slice(from, from + 50))) {
        expect(await recordVideo(sql, video, minutes(minute), { edited })).toBe('ours');
      }
    }
    youTube.calls.length = 0;
  };
  /** Runs the check at this minute. */
  const check = (minute = 0, given: Partial<LinkCheckDeps> = {}) => {
    now = minutes(minute);
    return checkVideoLinks({ ...deps(), ...given }, 'req_links');
  };
  /** Runs the job at this minute, as it does at every other one. */
  const run = async (minute = 0, given: Partial<LinkCheckDeps> = {}) => {
    now = minutes(minute);
    await linkCheckJob({ ...deps(), ...given }).handler({}, { log } as unknown as JobContext);
  };
  const rowOf = async (id = VIDEO) => {
    const [row] = await db.sql`
      SELECT link_status AS status, is_short AS short, code_in_text AS code, links_looks AS looks,
             links_due_at AS due
      FROM videos WHERE platform_video_id = ${id}
    `;
    return row;
  };

  it.each([
    ['a game’s page with their code', OWN],
    ['one with their second code, in small letters', `${SITE}/games/szr/?code=rook77&s=video-7`],
    ['their own page', `${SITE}/c/mossyrook?s=video-7`],
    ['a page on a subdomain of ours', 'http://www.streamerpay.example/games/horror?code=mossy'],
  ])('works when it leads to %s, and nobody has to follow it', async (_which, link) => {
    host({ description: `${OTHERS}\n\nGet it here: ${link}` });
    await found();
    expect(await check()).toEqual({ ...NOTHING, working: 1 });
    expect(await rowOf()).toMatchObject({ status: 'ok', short: false, code: null, looks: 0 });
    expect(followed).toEqual([]);
  });

  it.each([
    ['another streamer’s code', `${SITE}/games/horror?code=RIVAL`],
    ['another streamer’s page', `${SITE}/c/rivalrook`],
    ['no code', `${SITE}/games/horror`],
    ['a code where it is not read', `${SITE}/?code=MOSSY`],
    ['a game that is not ours', `${SITE}/games/malenia?code=MOSSY`],
    ['a site that only looks like ours', 'https://streamerpay.example.shop.example/c/mossyrook'],
    ['ours, but not as a link', 'streamerpay.example/c/mossyrook'],
  ])('is missing when there is only one with %s', async (_which, link) => {
    host({ description: `Get it here: ${link}\n${OTHERS}` });
    await found();
    expect(await check()).toEqual({ ...NOTHING, missing: 1 });
    expect(await rowOf()).toMatchObject({ status: 'missing', looks: 1, due: minutes(5) });
    // The links to other sites were followed: one of them might have led to us.
    expect(followed).toEqual(
      expect.arrayContaining(['https://discord.example/mossy', 'https://shop.example/mossyrook']),
    );
    expect(followed.some((one) => one.startsWith(`${SITE}/`))).toBe(false);
  });

  it('works when a short link leads there, as the real checker follows it', async () => {
    const asked: string[] = [];
    const web = http.createServer((request, response) => {
      asked.push(`${request.headers.host}${request.url}`);
      const to = request.url === '/m0ssy' ? 'http://hop.example/2' : OWN;
      response.writeHead(302, { Location: to }).end();
    });
    await once(web.listen(0, '127.0.0.1'), 'listening');
    const { port } = web.address() as AddressInfo;
    try {
      const real = linkChecker({
        ourHosts: OUR_HOSTS,
        resolve: () => Promise.resolve(['93.184.215.14']),
        connect: () => net.connect({ host: '127.0.0.1', port }),
      });
      host({ description: 'Get it: http://short.example/m0ssy' });
      await found();
      expect(await check(0, { follow: real })).toEqual({ ...NOTHING, working: 1 });
      expect(asked).toEqual(['short.example/m0ssy', 'hop.example/2']);
      // The same link under a video of someone who has another code.
      await db.sql`UPDATE creator_codes SET code = 'MOSSY2' WHERE code = 'MOSSY'`;
      await found(1, { edited: true });
      expect(await check(1, { follow: real })).toEqual({ ...NOTHING, missing: 1 });
    } finally {
      await db.sql`UPDATE creator_codes SET code = 'MOSSY' WHERE code = 'MOSSY2'`;
      web.close();
    }
  });

  it('follows a few links at once, no more than fifty, and none once one works', async () => {
    const links = Array.from({ length: 60 }, (_, n) => `https://site-${n}.example/`);
    host({ description: links.join('\n') });
    await found();
    let open = 0;
    let most = 0;
    const slowly: LinkChecker = async (link) => {
      open += 1;
      most = Math.max(most, open);
      await new Promise((resolve) => setTimeout(resolve, 1));
      open -= 1;
      return follow(link);
    };
    await check(0, { follow: slowly });
    expect(most).toBe(5);
    expect(followed).toEqual(links.slice(0, 50));
    expect(await rowOf()).toMatchObject({ status: 'missing' });

    followed.length = 0;
    const link = { gameSlug: 'horror', code: 'ROOK77', handle: null, tag: null };
    const stopped: string[] = [];
    // The seventh leads to us. Whatever is still open then is let go.
    const untilStopped: LinkChecker = (one, { signal } = {}) => {
      if (one === links[6]) return Promise.resolve({ outcome: 'ours', url: OWN, link });
      if (links.indexOf(one) < 3) return follow(one);
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          stopped.push(one);
          reject(signal.reason as Error);
        });
      });
    };
    expect(await check(5, { follow: untilStopped })).toEqual({ ...NOTHING, working: 1 });
    expect(followed).toEqual(links.slice(0, 3));
    expect(stopped).toEqual([...links.slice(3, 6), ...links.slice(7, 8)]);
    expect(await rowOf()).toMatchObject({ status: 'fixed' });
  });

  it('is not missing before a link that gives no answer had an hour, or two days if it worked', async () => {
    const own = 'https://short.example/mossy';
    const link = { gameSlug: null, code: null, handle: 'mossyrook', tag: null };
    const works: LinkCheck = { outcome: 'ours', url: `${SITE}/c/mossyrook`, link };
    const silent: LinkCheck = { outcome: 'unreachable', why: 'timeout' };
    host({ description: `${own}\n${OTHERS}` });
    ends.set(own, silent);
    await found();
    const looks: unknown[] = [];
    for (let minute = 0; minute <= 60; minute += 1) {
      const looked = await check(minute);
      if (looked) looks.push([minute, (await rowOf())?.status]);
    }
    expect(looks).toEqual([
      [0, 'unknown'],
      [5, 'unknown'],
      [15, 'unknown'],
      [35, 'missing'],
    ]);
    ends.set(own, works);
    expect(await check(35 + DAY)).toEqual({ ...NOTHING, working: 1 });
    expect(await rowOf()).toMatchObject({ status: 'fixed', due: minutes(35 + 21 * DAY) });
    // Twenty days later it says nothing again.
    ends.set(own, silent);
    const later = 35 + 21 * DAY;
    for (const minute of [0, 5, 15, 35]) {
      expect(await check(later + minute)).toEqual({ ...NOTHING, undecided: 1 });
    }
    expect(await check(later + 35 + DAY)).toEqual({ ...NOTHING, undecided: 1 });
    expect(await check(later + 35 + 2 * DAY)).toEqual({ ...NOTHING, missing: 1 });
    expect(await rowOf()).toMatchObject({ status: 'missing' });
  });

  it('is fixed within minutes of the edit that puts it there', async () => {
    host({});
    await found();
    for (const minute of [0, 5, 15, 35]) await check(minute);
    expect(await rowOf()).toMatchObject({ status: 'missing', due: minutes(35 + DAY) });
    host({ description: `${OWN}\n${OTHERS}` });
    // Nobody told us: the next day's look finds out by itself.
    expect(await check(50)).toBeNull();
    await found(60, { edited: true });
    expect(await check(61)).toEqual({ ...NOTHING, working: 1 });
    expect(await rowOf()).toMatchObject({ status: 'fixed', looks: 0 });
    // And taken away again.
    host({ description: OTHERS });
    await found(70, { edited: true });
    await check(70);
    expect(await rowOf()).toMatchObject({ status: 'missing', looks: 1 });
  });

  describe('under a Short', () => {
    const short = { duration: 'PT45S', shape: [1080, 1920] } as const;

    it('are not looked at: its text gives the code or not, and nothing is missing', async () => {
      host({ ...short, description: OWN });
      host({ ...short, title: 'NightShift with code "mossy"!' }, videoId(1));
      host({ ...short, description: `${OTHERS} ${SITE}/c/mossyrook` }, videoId(2));
      for (const id of [VIDEO, videoId(1), videoId(2)]) shortsPages.set(id, true);
      await found();
      expect(await check()).toEqual({ ...NOTHING, shorts: 3 });
      expect(followed).toEqual([]);
      const row = { status: 'unknown', short: true, looks: 0, due: minutes(20 * DAY) };
      expect(await rowOf()).toEqual({ ...row, code: true });
      expect(await rowOf(videoId(1))).toEqual({ ...row, code: true });
      // Only their page, which nobody can press, and no code to type.
      expect(await rowOf(videoId(2))).toEqual({ ...row, code: false });
      // Whatever it is asked again, it never comes to be missing.
      for (let day = 1; day <= 60; day += 1) await check(day * DAY);
      const [missing] = await db.sql`
        SELECT count(*)::int AS n FROM videos WHERE link_status <> 'unknown'
      `;
      expect(missing).toEqual({ n: 0 });
    });

    it('means three minutes at most and a page that opens as one; else its shape decides', async () => {
      const cases: [string, Partial<HostedVideo>, boolean | null, boolean | null][] = [
        // What it is, how it is on YouTube, whether its page as a Short opens, a Short or not.
        ['a Short', short, true, true],
        ['three minutes, rounded up', { ...short, duration: 'PT3M1S' }, true, true],
        ['longer than three minutes', { ...short, duration: 'PT3M2S' }, true, false],
        ['short, and wide', { duration: 'PT45S' }, false, false],
        ['upright, and no Short all the same', short, false, false],
        ['upright, and its page does not say', short, null, true],
        ['square, and its page does not say', { ...short, shape: [1080, 1080] }, null, true],
        ['wide, and its page does not say', { duration: 'PT45S' }, null, false],
        ['of no known shape', { duration: 'PT45S', shape: null }, null, null],
        ['of no known length', { ...short, duration: 'P0D' }, true, null],
        ['wide, of no known length', { duration: 'P0D' }, null, false],
        [
          'an upright stream that is on',
          { ...short, duration: 'P0D', broadcast: 'live', startedAt: minutes(-5) },
          ...([true, false] as const),
        ],
      ];
      for (const [n, [, video, opens]] of cases.entries()) {
        host(video, videoId(n));
        if (opens !== null) shortsPages.set(videoId(n), opens);
      }
      await found();
      await check();
      const seen = [];
      for (const [n, [which]] of cases.entries()) {
        const row = await rowOf(videoId(n));
        // Its links were looked at, and one was found to be missing; or nobody knows yet.
        const is = row?.short ? true : row?.status === 'missing' ? false : null;
        seen.push([which, is]);
      }
      expect(seen).toEqual(cases.map(([which, , , is]) => [which, is]));
      expect(await rowOf(videoId(8))).toMatchObject({ status: 'unknown', due: minutes(5) });
    });

    it('are its own once the stream is over that it was cut from', async () => {
      // While it was on it was a stream like any other, with a link missing.
      host({ ...short, duration: 'P0D', broadcast: 'live', startedAt: minutes(-2) });
      shortsPages.set(VIDEO, true);
      await found();
      await check();
      expect(await rowOf()).toMatchObject({ status: 'missing', short: false });
      host({ duration: 'PT2M', broadcast: 'none', endedAt: minutes(1) });
      await found(2);
      expect(await check(2)).toEqual({ ...NOTHING, shorts: 1 });
      expect(await rowOf()).toMatchObject({ status: 'unknown', short: true, code: false });
    });
  });

  it('are asked about fifty at a time, the longest due first, and not at all when none is due', async () => {
    for (let n = 0; n < 70; n += 1) host({ description: OWN }, videoId(n));
    await found();
    await db.sql`
      UPDATE videos SET links_due_at = ${minutes(-30)}
      WHERE platform_video_id >= ${videoId(20)}
    `;
    expect(await check()).toEqual({ ...NOTHING, working: 50 });
    expect(youTube.calls).toHaveLength(1);
    expect(await rowOf(videoId(19))).toMatchObject({ status: 'unknown' });
    expect(await check(2)).toEqual({ ...NOTHING, working: 20 });
    expect(await check(4)).toBeNull();
    expect(youTube.calls).toHaveLength(2);
  });

  it('go with the video: one that is no longer ours, or that YouTube does not show for long', async () => {
    host({});
    host({ title: 'NightShift, part 2' }, videoId(2));
    await found();
    await check();
    // Renamed, which no notice told us of.
    host({ title: 'Malenia, attempt 41' });
    youTube.videos.delete(videoId(2));
    expect(await check(5)).toEqual({ ...NOTHING, gone: 1, missing: 1 });
    expect(await rowOf()).toBeUndefined();
    // It may only be slow to show it, so that what is known stays as it is.
    expect(await check(15)).toEqual({ ...NOTHING, missing: 1 });
    expect(await rowOf(videoId(2))).toMatchObject({ status: 'missing', looks: 3 });
    expect(await check(35)).toEqual({ ...NOTHING, gone: 1 });
    expect(await rowOf(videoId(2))).toBeUndefined();
  });

  it('are looked at once under a live video that shows nothing of ours', async () => {
    // Two days ago they played our game on their own copy, which speaks for every video of theirs.
    await seedPlay(db.sql, { creatorId, from: minutes(-2 * DAY), minutes: 30 });
    host({ title: 'Malenia, attempt 41', broadcast: 'live', startedAt: NOW });
    await found(0, { edited: true });
    const looks: [number, unknown, number][] = [];
    for (let minute = 2; minute <= 60; minute += 1) {
      now = minutes(minute);
      const due = await dueBroadcasts(sql, { now, limit: 50 });
      await checkBroadcasts(deps(), due);
      const checks = minute % 2 === 0 ? await check(minute) : null;
      const rows = await db.sql`SELECT FROM videos`;
      if (checks || rows.count > 0) looks.push([minute, checks, rows.count]);
    }
    expect(looks).toEqual([[2, { ...NOTHING, missing: 1 }, 0]]);
    // It was asked about all the same, every five minutes: its streamer is live.
    expect(youTube.calls.length).toBeGreaterThan(11);
  });

  it('stay due while YouTube does not answer, and that fails nothing', async () => {
    host({ description: OWN });
    await found();
    for (const how of ['quotaExceeded', 503, new TypeError('fetch failed')]) {
      youTube.fail(how, 3);
      await run(2);
      youTube.recover();
    }
    expect(await rowOf()).toMatchObject({ status: 'unknown', looks: 0, due: NOW });
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(JSON.parse(line)).toMatchObject({ level: 40 });
    await run(4);
    expect(await rowOf()).toMatchObject({ status: 'ok' });
  });

  it('are looked at though something breaks at another video, which waits its turn again', async () => {
    host({ description: 'https://breaks.example/' });
    host({ description: OWN }, videoId(1));
    ends.set('https://breaks.example/', new Error('a mistake of ours'));
    await found();
    await expect(run()).rejects.toThrow('a mistake of ours');
    expect(await rowOf(videoId(1))).toMatchObject({ status: 'ok' });
    expect(await rowOf()).toMatchObject({ status: 'unknown', looks: 1, due: minutes(5) });
    expect(await check(2)).toBeNull();
  });

  it('take no more than their time, and stop when the job is stopped', async () => {
    for (let n = 0; n < 12; n += 1) host({}, videoId(n));
    await found();
    const slow: LinkChecker = async (link) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return follow(link);
    };
    expect(await check(0, { follow: slow, budgetMs: 20 })).toEqual({ ...NOTHING, missing: 5 });

    now = minutes(2);
    const stop = new AbortController();
    const stopping: LinkChecker = () => {
      stop.abort(new Error('the worker shuts down'));
      return Promise.reject(stop.signal.reason as Error);
    };
    await checkVideoLinks({ ...deps(), follow: stopping }, 'req_links', stop.signal);
    // Nothing is held against the videos that were not looked at to the end.
    const [left] = await db.sql`
      SELECT count(*)::int AS n FROM videos WHERE links_looks = 0 AND links_due_at = ${NOW}
    `;
    expect(left).toEqual({ n: 7 });
  });

  it('are named in no table and no line of the log', async () => {
    host({ description: `${OWN}\n${OTHERS}` });
    host({ duration: 'PT30S', shape: [9, 16], description: 'use code MOSSY' }, videoId(1));
    await found();
    lines.length = 0;
    await run();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ working: 1, shorts: 1, missing: 0 });
    for (const word of [VIDEO, videoId(1), CHANNEL, 'MOSSY', 'example/', 'NightShift']) {
      expect(lines.join('')).not.toContain(word);
    }
    const [kept] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM videos v WHERE v::text ~* 'https?:|use code|discord'
    `;
    expect(kept?.n).toBe(0);
  });
});
