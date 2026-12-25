import {
  approveVariant,
  LINK_FIX_TEMPLATE_ID,
  linkEmailKey,
  linksForRecap,
  MESSAGE_SEND_JOB,
  migrate,
  missingLinks,
  offerNudge,
  pauseCreatorMail,
  recipientState,
  recordVisit,
  retireVariant,
  saveVariantDraft,
  streamEnded,
  streamListed,
  twitchLiveStatus,
  watchTwitchChannel,
  watchYouTubeChannel,
  type Alert,
  type Alerter,
  type TransactionalQueue,
} from '@sp/db';
import { createLogger, generateKeyEntry, parseKeyring } from '@sp/domain';
import { LINK_FIX_DRAFTS, type LinkFixPlatform, type VariantText } from '@sp/emails';
import { createMailer, memoryTransport, youTubeApi, type MemoryTransport } from '@sp/integrations';
import { YouTubeStandIn, type HostedVideo } from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { activationCheckJob } from './activation';
import type { JobContext } from './jobs';
import { sendQueuedMessage, type SendDeps } from './messages';
import { MESSAGE_TEMPLATES } from './templates';
import { checkVideoLinks } from './youtube-links';
import { handleNotice } from './youtube-notices';

const ORIGIN = 'https://streamerpay.example';
const OUR_HOSTS = ['streamerpay.example'];
const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};
const senders = {
  transactional: 'StreamerPay <hello@mail.streamerpay.example>',
  lead: 'StreamerPay <hello@news.streamerpay.example>',
};
const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
const HOUR = 60;
const DAY = 24 * HOUR;

/**
 * The email about a missing link (plan 10.4, steps 3 to 5), from the look that finds it missing to
 * the email, by the jobs that do it and on a real database as the app's role. When a look tells of
 * one is tested in @sp/db, and what the gate has against a nudge in `nudges.test.ts`.
 */
describe('the email about a missing link (plan 10.4)', () => {
  const db = useTestDatabase();
  // The database lets no nudge go out in its past, so these run on the real clock.
  const NOW = new Date();
  const at = (minute: number) => new Date(NOW.getTime() + minute * 60_000);
  let sql: postgres.Sql;
  let founderId = '';
  let n = 0;
  let youTube: YouTubeStandIn;
  let transport: MemoryTransport;
  let alerts: Alert[];
  /** The approved wording for each. */
  let wording: Record<LinkFixPlatform, string>;
  let seeded: object[] = [];
  const jobs: unknown[] = [];
  /** The videos whose page as a Short opens. */
  const shorts = new Set<string>();

  const queue: TransactionalQueue = {
    send: (...[name, envelope]) => {
      jobs.push([name, envelope]);
      return Promise.resolve('job');
    },
  };
  const alerter: Alerter = {
    raise: (alert) => {
      alerts.push(alert);
      return Promise.resolve({ opened: true, notified: true } as never);
    },
    clear: () => Promise.resolve(false),
    open: () => Promise.resolve([]),
  };
  const context = { requestId: 'req_look', log: createLogger({ level: 'silent' }) };

  /** Approves a wording, as a founder does in the console. */
  const approve = async (platform: LinkFixPlatform, change: Partial<VariantText> = {}) => {
    const by = { founderId, reason: 'For a test', now: at(-DAY) };
    const draft = { ...LINK_FIX_DRAFTS[platform], ...change };
    const saved = await saveVariantDraft(db.sql, draft, by);
    await approveVariant(db.sql, saved.id, saved, { ...by, signature: 'Alex' });
    return saved.id;
  };

  beforeAll(async () => {
    await migrate(db.url);
    seeded = await db.sql`
      SELECT step, slot, status, signature, subject_template AS subject,
             preheader_template AS preheader, body_template AS body
      FROM message_variants WHERE step LIKE 'missing_link%' ORDER BY step DESC
    `;
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    await db.sql`UPDATE games SET stream_names = ARRAY['NightShift'] WHERE slug = 'horror'`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('alex@example.test', 'alex@example.test')
      RETURNING id
    `;
    founderId = user?.id ?? '';
    await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM videos`;
    await db.sql`DELETE FROM streams`;
    const old = await db.sql<{ id: string }[]>`
      SELECT id FROM message_variants WHERE step LIKE 'missing_link%' AND status = 'approved'
    `;
    for (const { id } of old) await retireVariant(db.sql, id, { founderId, reason: 'Next test' });
    wording = { youtube: await approve('youtube'), twitch: await approve('twitch') };
    youTube = new YouTubeStandIn();
    transport = memoryTransport();
    alerts = [];
    jobs.length = 0;
  });

  const streamer = async () => {
    n += 1;
    const [handle, code] = [`mossy_${n}`, `MOSSY${n}`];
    const email = `${handle}@example.test`;
    const [row] = await db.sql<{ creatorId: string; codeId: string }[]>`
      WITH u AS (
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
      ), c AS (
        INSERT INTO creators (user_id, handle) SELECT id, ${handle} FROM u RETURNING id
      )
      INSERT INTO creator_codes (creator_id, code, is_primary) SELECT id, ${code}, true FROM c
      RETURNING creator_id AS "creatorId", id AS "codeId"
    `;
    const { creatorId, codeId } = row ?? { creatorId: '', codeId: '' };
    // Before the first of their videos.
    await db.sql`UPDATE creators SET created_at = '2026-01-01' WHERE id = ${creatorId}`;
    const [twitchUserId, channelId] = [String(700_000 + n), `UC${String(n).padStart(22, 'k')}`];
    await sql.begin(async (tx) => {
      await watchTwitchChannel(tx, { creatorId, twitchUserId, now: at(-DAY) });
      await watchYouTubeChannel(tx, { creatorId, channelId, now: at(-DAY) });
    });
    return { creatorId, email, code, codeId, twitchUserId, channelId };
  };
  type Streamer = Awaited<ReturnType<typeof streamer>>;

  /** They stream our game from this minute on. */
  const live = async ({ twitchUserId }: Streamer, minute: number, title = 'Night one') => {
    n += 1;
    const id = `97${n}`;
    const reasons = [{ by: 'category' as const, game: 'horror' }];
    await streamListed(sql, {
      ...{ twitchUserId, stream: { id, startedAt: at(minute) } },
      ...{ seen: { title, match: { game: 'horror', reasons }, at: at(minute) }, now: at(minute) },
    });
    return id;
  };
  const offline = async ({ twitchUserId }: Streamer, streamId: string, minute: number) => {
    const known = await twitchLiveStatus(sql, twitchUserId);
    if (!known) throw new Error('the channel is not watched');
    await streamEnded(sql, { twitchUserId, streamId, at: at(minute), known, others: [] });
  };
  /** What the job of every minute does. */
  const lookAtStreams = (minute: number) =>
    activationCheckJob({ sql, queue, origin: ORIGIN, clock: () => at(minute) }).handler(
      {},
      context as unknown as JobContext,
    );
  /** A stream whose link the look at this minute finds missing. */
  const streamMissing = async (one: Streamer, minute = 0, title?: string) => {
    const id = await live(one, minute - 90, title);
    await offline(one, id, minute - 30);
    await lookAtStreams(minute);
    return id;
  };

  const host = (id: string, video: Partial<HostedVideo> & { channelId: string }) =>
    youTube.videos.set(id, { title: 'NightShift, part 1', description: 'Discord', ...video });
  /** What a notice of YouTube's sets off. */
  const notice = ({ channelId }: Streamer, videoId: string, minute: number) =>
    handleNotice(
      { sql, youTube: youTubeApi(youTube.settings), clock: () => at(minute) },
      { channelId, videos: [{ videoId, gone: false }] },
      at(minute),
    );
  const lookAtVideos = (minute: number) =>
    checkVideoLinks(
      {
        ...{ sql, queue, origin: ORIGIN, ourHosts: OUR_HOSTS, clock: () => at(minute) },
        youTube: youTubeApi(youTube.settings),
        opensAsShort: (id) => Promise.resolve(shorts.has(id)),
        follow: () => Promise.resolve({ outcome: 'elsewhere', status: 200 }),
      },
      'req_look',
    );
  /** A video whose link is still missing at this minute, after the quick looks at it. */
  const videoMissing = async (one: Streamer, minute = 0, video: Partial<HostedVideo> = {}) => {
    n += 1;
    const id = String(n).padStart(11, 'v');
    host(id, { channelId: one.channelId, ...video });
    await notice(one, id, minute - 35);
    for (const before of [35, 30, 20, 0]) await lookAtVideos(minute - before);
    return id;
  };

  const of = ({ creatorId }: Streamer, minute: number) => ({
    ...{ creatorId, now: at(minute), limit: 10, origin: ORIGIN },
  });
  const cards = async (one: Streamer, minute = 0) =>
    (await missingLinks(sql, of(one, minute))).missing;
  const forRecap = async (one: Streamer, minute = 0) =>
    (await linksForRecap(sql, of(one, minute))).map(({ id }) => id);
  const mailTo = ({ creatorId }: Streamer) => db.sql<
    {
      id: string;
      template: string;
      variant: string | null;
      key: string;
      sentAt: Date | null;
      why: string | null;
    }[]
  >`
    SELECT id, template_id AS template, variant_id AS variant, idempotency_key AS key,
           sent_at AS "sentAt", cancel_reason AS why
    FROM messages WHERE creator_id = ${creatorId} ORDER BY created_at, id
  `;
  /** What became of the emails to them, by whether each went. */
  const fate = async (one: Streamer) =>
    (await mailTo(one)).map(({ sentAt, why }) => (sentAt ? 'sent' : (why ?? 'waits')));
  const send = (id: string, minute = 0) => {
    const now = at(minute);
    const deps: SendDeps = {
      ...{ sql, templates: MESSAGE_TEMPLATES, company, origin: ORIGIN, ourHosts: OUR_HOSTS },
      ...{ sealing, alerter, clock: () => now },
      mailer: createMailer({
        ...{ transport, senders, company },
        recipient: (address) => recipientState(sql, address, now),
      }),
    };
    return sendQueuedMessage(deps, id);
  };
  /** The send job, at this minute, for whatever waits for them. */
  const sendAll = async (one: Streamer, minute = 0) => {
    const outcomes = [];
    for (const { id, sentAt, why } of await mailTo(one)) {
      if (!sentAt && !why) outcomes.push(await send(id, minute));
    }
    return outcomes;
  };
  const viewer = ({ codeId }: Streamer, minute: number) => {
    n += 1;
    const ip = { hash: String(n).padStart(64, '0'), keyVersion: 1 };
    return recordVisit(
      sql,
      {
        ...{ codeId, tag: null, gameSlug: 'horror', at: at(minute), ip },
        ...{ deviceHash: null, browserFamily: 'chrome' },
      },
      { isStreamer: false, ipHashes: [ip.hash] },
      { knownBy: null, reload: false, windowSeconds: 1800 },
    );
  };

  it('has a first wording for a video and for a stream, which a founder has yet to approve', () => {
    expect(seeded).toEqual(
      [LINK_FIX_DRAFTS.youtube, LINK_FIX_DRAFTS.twitch].map((draft) => ({
        ...draft,
        ...{ slot: 1, status: 'draft', signature: null },
      })),
    );
  });

  it('goes out about a stream that nobody came from, with the text of its card', async () => {
    const one = await streamer();
    await streamMissing(one, 0, 'NightShift, night one');
    const [card] = await cards(one);
    const [message] = await mailTo(one);
    expect(message).toMatchObject({
      ...{ template: LINK_FIX_TEMPLATE_ID, variant: wording.twitch, sentAt: null, why: null },
      key: linkEmailKey(card?.contentId ?? ''),
    });
    const payload = { messageId: message?.id };
    expect(jobs).toEqual([[MESSAGE_SEND_JOB, { requestId: 'req_look', payload }]]);

    expect(await sendAll(one)).toMatchObject([{ status: 'sent' }]);
    const [sent] = transport.sent;
    expect(sent).toMatchObject({
      to: one.email,
      subject: 'Nobody has used your link since “NightShift, night one”',
    });
    expect(card?.text).toContain(`code=${one.code}&s=${card?.id}`);
    expect(sent?.text).toContain(card?.text);
    expect(sent?.text).toContain('Nobody has come through your link since “NightShift, night one”');
    expect(sent?.html).toContain(`href="${ORIGIN}/dashboard"`);
    expect(sent?.headers['List-Unsubscribe']).toContain(`${ORIGIN}/unsubscribe/one-click?t=`);
    expect(await fate(one)).toEqual(['sent']);
    expect(alerts).toEqual([]);
  });

  it('goes out about a video half an hour after the first look, and never at the first', async () => {
    const one = await streamer();
    n += 1;
    const id = String(n).padStart(11, 'v');
    // With a mark in it that turns the letters after it round.
    host(id, { channelId: one.channelId, title: 'NightShift & me: \u202E50% scarier' });
    await notice(one, id, -36);
    for (const minute of [-35, -30, -20]) {
      await lookAtVideos(minute);
      // Its card is up from the first look on (step 2).
      expect((await cards(one, minute)).map((card) => card.id)).toEqual([id]);
      expect(await mailTo(one)).toEqual([]);
    }
    await lookAtVideos(0);
    expect(await mailTo(one)).toMatchObject([{ variant: wording.youtube, why: null }]);
    expect(await sendAll(one)).toMatchObject([{ status: 'sent' }]);
    const [sent] = transport.sent;
    // Their own words may have figures in them; ours may not.
    expect(sent?.subject).toBe('Your link is missing on “NightShift & me: 50% scarier”');
    expect(sent?.text).toContain((await cards(one))[0]?.text);
    expect(sent?.html).toContain(`code=${one.code}&amp;s=${id}`);
    expect(alerts).toEqual([]);
  });

  it('names none that has no title we can quote', async () => {
    const [one, two] = [await streamer(), await streamer()];
    await streamMissing(one, 0, 'Giveaway at https://skins.example/free');
    await videoMissing(two, 0, { title: 'NightShift: my discord.gg/mossy' });
    for (const each of [one, two]) await sendAll(each);
    expect(transport.sent.map(({ subject }) => subject)).toEqual([
      'Nobody has used your link since your last stream',
      'Your link is missing on your video',
    ]);
    expect(JSON.stringify(transport.sent)).not.toMatch(/skins\.example|discord/);
    expect(alerts).toEqual([]);
  });

  it('is the nudge for the next 14 days: what is missing by then waits for the recap', async () => {
    const one = await streamer();
    await streamMissing(one);
    await sendAll(one);
    // The email had it, so that the recap does not say it again.
    expect(await forRecap(one)).toEqual([]);
    const video = await videoMissing(one, DAY);
    const stream = await streamMissing(one, 13 * DAY);
    expect(await fate(one)).toEqual(['sent']);
    expect(await forRecap(one, 13 * DAY)).toEqual([stream, video]);
    const other = { kind: 'nudge', creatorId: one.creatorId, templateId: 'nudge.test' } as const;
    const offer = (minute: number) =>
      sql.begin((tx) =>
        offerNudge(tx, queue, {
          ...{ ...other, idempotencyKey: 'nudge:other', requestId: 'req_other', now: at(minute) },
        }),
      );
    expect(await offer(13 * DAY)).toEqual({ status: 'blocked', reason: 'nudge_gap' });
    // Then the next stream may have one.
    await streamMissing(one, 15 * DAY, 'Night two');
    expect(await sendAll(one, 15 * DAY)).toMatchObject([{ status: 'sent' }]);
    expect(await fate(one)).toEqual(['sent', 'sent']);
  });

  it('is not offered while the gate has something against it, and the recap has the text', async () => {
    const one = await streamer();
    await pauseCreatorMail(sql, one.creatorId, true, at(-DAY));
    const paused = await streamMissing(one);
    expect(await forRecap(one)).toEqual([paused]);

    // They have been to their dashboard since the card was put up.
    const two = await streamer();
    n += 1;
    const seen = String(n).padStart(11, 'v');
    host(seen, { channelId: two.channelId });
    await notice(two, seen, -35);
    for (const minute of [-35, -30, -20]) await lookAtVideos(minute);
    await db.sql`
      INSERT INTO sessions (token_hash, user_id, method, created_at, last_seen_at, idle_expires_at,
                            absolute_expires_at)
      SELECT ${n.toString(16).padStart(64, '0')}, user_id, 'twitch', ${at(-10)}, ${at(-10)},
             ${at(DAY)}, ${at(DAY)}
      FROM creators WHERE id = ${two.creatorId}
    `;
    await lookAtVideos(0);
    expect(await forRecap(two)).toEqual([seen]);

    // One about the first of two is waiting already.
    const three = await streamer();
    const first = await videoMissing(three, -60);
    const second = await streamMissing(three);
    expect(await mailTo(three)).toHaveLength(1);
    expect(await forRecap(three)).toEqual([second]);
    expect((await cards(three)).map(({ id }) => id).sort()).toEqual([first, second].sort());

    for (const each of [one, two]) expect(await mailTo(each)).toEqual([]);
  });

  it('is not offered before a wording is approved that such an email can fill', async () => {
    const one = await streamer();
    const by = { founderId, reason: 'Not good enough' };
    await retireVariant(db.sql, wording.twitch, by);
    await approve('twitch', { subject: 'About your form of {{form_date}}' });
    // Approved for another place.
    const stream = await streamMissing(one);
    expect(await mailTo(one)).toEqual([]);
    expect(await forRecap(one)).toEqual([stream]);
    expect(alerts).toEqual([]);
  });

  it('takes the approved wordings in turn', async () => {
    const second = await approve('twitch', { subject: 'Your link after {{title}}' });
    const used = [];
    for (let i = 0; i < 4; i += 1) {
      const one = await streamer();
      await streamMissing(one, i);
      used.push((await mailTo(one))[0]?.variant);
    }
    expect(used).toEqual([wording.twitch, second, wording.twitch, second]);
  });

  it('goes out in the wording that was chosen, though a founder has retired it since', async () => {
    const one = await streamer();
    await streamMissing(one);
    await retireVariant(db.sql, wording.twitch, { founderId, reason: 'A better one is here' });
    expect(await sendAll(one)).toMatchObject([{ status: 'sent' }]);
    expect(transport.sent[0]?.subject).toBe('Nobody has used your link since “Night one”');
  });

  it('waits until they are off the air, and says what is true by then', async () => {
    const one = await streamer();
    const video = await videoMissing(one, 0, { title: 'NightShift, part 1' });
    // A later stream of theirs is an action of its own, so they are on YouTube.
    await db.sql`
      INSERT INTO live_status (creator_id, platform, is_live, since)
      VALUES (${one.creatorId}, 'youtube', true, ${at(-5)})
      ON CONFLICT (creator_id, platform) DO UPDATE SET is_live = true, since = excluded.since
    `;
    expect(await sendAll(one, 1)).toEqual([{ status: 'held', hold: 'live' }]);
    await db.sql`UPDATE videos SET title = 'NightShift, finale' WHERE platform_video_id = ${video}`;
    await db.sql`UPDATE live_status SET is_live = false WHERE creator_id = ${one.creatorId}`;
    expect(await sendAll(one, 90)).toMatchObject([{ status: 'sent' }]);
    expect(transport.sent[0]?.subject).toBe('Your link is missing on “NightShift, finale”');
  });

  it('is cancelled by an edit that puts the link there, or by the look of the next day', async () => {
    const [one, two] = [await streamer(), await streamer()];
    const edited = await videoMissing(one);
    const quiet = await videoMissing(two);
    expect([await fate(one), await fate(two)]).toEqual([['waits'], ['waits']]);
    const mended = ({ code }: Streamer) => `${ORIGIN}/games/horror?code=${code}`;
    host(edited, { channelId: one.channelId, description: mended(one) });
    host(quiet, { channelId: two.channelId, description: mended(two) });

    expect(await notice(one, edited, 5)).toMatchObject({ ours: 1 });
    await lookAtVideos(6);
    expect([await fate(one), await fate(two)]).toEqual([['streamer_action'], ['waits']]);
    expect(await missingLinks(sql, of(one, 6))).toEqual({ missing: [], fixed: [edited] });
    // Nobody told us of the other one.
    await lookAtVideos(DAY);
    expect(await fate(two)).toEqual(['streamer_action']);
    expect(await missingLinks(sql, of(two, DAY))).toEqual({ missing: [], fixed: [quiet] });
    expect(transport.sent).toEqual([]);
  });

  it('is cancelled by the first viewer who comes through their link', async () => {
    const one = await streamer();
    const stream = await streamMissing(one);
    expect(await viewer(one, 2)).toBe(true);
    expect(await fate(one)).toEqual(['streamer_action']);
    expect(await missingLinks(sql, of(one, 2))).toEqual({ missing: [], fixed: [stream] });
  });

  it('does not go when there is nothing to say any more', async () => {
    const nothing = [{ status: 'cancelled', reason: 'streamer_action' }];
    const one = await streamer();
    const video = await videoMissing(one);
    await db.sql`DELETE FROM videos WHERE platform_video_id = ${video}`;
    expect(await sendAll(one)).toEqual(nothing);

    // It is about another game after all, or about none.
    const two = await streamer();
    await videoMissing(two);
    await db.sql`UPDATE videos SET evidence = '{"seen":[{"by":"tags","game":"horror"}]}'`;
    expect(await sendAll(two)).toEqual(nothing);
    expect(transport.sent).toEqual([]);
    expect(alerts).toEqual([]);
  });

  it('goes once at most about a stream or a video, whatever became of it', async () => {
    const one = await streamer();
    const id = await videoMissing(one);
    await sendAll(one);
    // Three weeks later they change the description, and the link is still not in it.
    const later = 21 * DAY;
    await notice(one, id, later);
    for (const minute of [0, 5, 15, 35]) await lookAtVideos(later + minute);
    expect(await fate(one)).toEqual(['sent']);
  });

  it('is offered to nobody for a Short, nor when it is not sure that it is about our game', async () => {
    const one = await streamer();
    await videoMissing(one, 0, { title: 'Scary night', tags: ['NightShift'] });
    n += 1;
    const short = String(n).padStart(11, 'v');
    host(short, { channelId: one.channelId, duration: 'PT30S', shape: [9, 16] });
    shorts.add(short);
    await notice(one, short, 0);
    for (const minute of [0, 5, 15, 35, DAY]) await lookAtVideos(minute);
    expect(
      await db.sql`SELECT link_status AS status, is_short AS short FROM videos ORDER BY title`,
    ).toEqual([
      { status: 'unknown', short: true },
      { status: 'missing', short: false },
    ]);
    // A stream by its title alone.
    const id = await live(one, 40);
    await db.sql`
      UPDATE streams SET evidence = jsonb_set(evidence, '{seen,0,by}', '"title"')
      WHERE platform_stream_id = ${id}
    `;
    await offline(one, id, 100);
    await lookAtStreams(130);
    expect(await mailTo(one)).toEqual([]);
    expect(await forRecap(one, 130)).toEqual([]);
  });

  it('is refused, and the founders are told, with a wording that nobody approved for it', async () => {
    const one = await streamer();
    await streamMissing(one);
    const [message] = await mailTo(one);
    const { id: draft } = await saveVariantDraft(db.sql, LINK_FIX_DRAFTS.twitch, {
      ...{ founderId, reason: 'For a test' },
    });
    for (const [variant, contentId] of [
      [draft, null],
      [wording.youtube, null],
      [null, null],
      [wording.twitch, 'nudge:other_9'],
    ] as const) {
      const key = contentId ?? message?.key ?? '';
      await db.sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE messages SET variant_id = ${variant}, idempotency_key = ${key},
                              cancelled_at = NULL, cancel_reason = NULL
          WHERE id = ${message?.id ?? ''}
        `;
      });
      expect(await sendAll(one)).toMatchObject([{ status: 'refused' }]);
    }
    expect(transport.sent).toEqual([]);
    expect(alerts.map(({ key }) => key)).toEqual(
      Array(4).fill(`message_refused:${LINK_FIX_TEMPLATE_ID}`),
    );
  });
});
