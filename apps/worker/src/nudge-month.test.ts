import {
  approveVariant,
  LINK_FIX_TEMPLATE_ID,
  migrate,
  NO_SALE_TEMPLATE_ID,
  recipientState,
  recordVisit,
  saveVariantDraft,
  STALL_TEMPLATE_ID,
  streamEnded,
  streamListed,
  twitchLiveStatus,
  watchTwitchChannel,
  watchYouTubeChannel,
  type Alert,
  type Alerter,
  type TransactionalQueue,
} from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { seedSale } from '@sp/db/money-fixtures';
import { createLogger, generateKeyEntry, parseKeyring } from '@sp/domain';
import { LINK_FIX_DRAFTS, NO_SALE_DRAFTS, STALL_NEXT_DRAFT, STALL_SOLD_DRAFT } from '@sp/emails';
import { createMailer, memoryTransport, youTubeApi } from '@sp/integrations';
import { YouTubeStandIn } from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { activationCheckJob } from './activation';
import type { JobContext } from './jobs';
import { sendQueuedMessage, type SendDeps } from './messages';
import { offerTriggeredNudges } from './nudge-triggers';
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

const MINUTE = 60_000;
const HOUR = 60;
const DAY = 24 * HOUR;
/** The jobs look every ten minutes, and the month is 45 days long, for three nudges at most. */
const TICK = 10;
const MONTH = 45 * DAY;
const STREAMERS = 24;

/** The same month at every run. */
function dice(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const between = (from: number, to: number) => Math.floor(from + next() * (to - from));
  return { chance: (share: number) => next() < share, between };
}

/**
 * A month and a half of streamers who stream, post, sell and fall silent (plan 15, M4 exit), by the
 * handlers and jobs that run in production, with a clock of its own. Who is on is known from the plan
 * of the month, and not from the tables that the gate reads.
 */
describe('a month of nudges (plan 11.4, AT-46)', () => {
  const db = useTestDatabase();
  const START = new Date();
  let minute = 0;
  const at = (minutes: number) => new Date(START.getTime() + minutes * MINUTE);
  const clock = () => at(minute);
  let sql: postgres.Sql;

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it(
    'AT-46 gives nobody a second within 14 days, and none while they are live or maybe live',
    { timeout: 240_000 },
    async () => {
      const { chance, between } = dice(46);
      const youTube = new YouTubeStandIn();
      const transport = memoryTransport();
      const alerts: Alert[] = [];
      const queued: string[] = [];
      const queue: TransactionalQueue = {
        send: (_name, envelope) => {
          queued.push((envelope as { payload: { messageId: string } }).payload.messageId);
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
      const context = {
        requestId: 'req_month',
        log: createLogger({ level: 'silent' }),
      } as unknown as JobContext;

      // Every wording is approved.
      const [founder] = await db.sql<{ id: string }[]>`
        WITH u AS (
          INSERT INTO users (email, email_normalized) VALUES ('alex@example.test', 'alex@example.test')
          RETURNING id
        )
        INSERT INTO founders (user_id) SELECT id FROM u RETURNING user_id AS id
      `;
      const by = { founderId: founder?.id ?? '', reason: 'For the month', now: at(-60 * DAY) };
      for (const draft of [
        ...[LINK_FIX_DRAFTS.twitch, LINK_FIX_DRAFTS.youtube, STALL_NEXT_DRAFT, STALL_SOLD_DRAFT],
        ...NO_SALE_DRAFTS,
      ]) {
        const saved = await saveVariantDraft(db.sql, draft, by);
        await approveVariant(db.sql, saved.id, saved, { ...by, signature: 'Alex' });
      }
      await db.sql`
        UPDATE games SET status = 'on_sale', notify_closed_at = ${at(-90 * DAY)},
          stream_names = ARRAY['NightShift'] WHERE slug = 'horror'
      `;

      /** What happens to a streamer, by the minute. */
      const plan: { minute: number; what: () => Promise<unknown> }[] = [];
      /** When each of them is live, or may be: from, and until. */
      const onAir = new Map<string, [number, number][]>();
      const people: { creatorId: string; codeId: string }[] = [];
      let visits = 0;

      for (let n = 1; n <= STREAMERS; n += 1) {
        const { creatorId, code } = await seedStreamer(db.sql, `month_${n}`);
        const [own] = await db.sql<{ id: string }[]>`
          SELECT id FROM creator_codes WHERE creator_id = ${creatorId}
        `;
        const codeId = own?.id ?? '';
        const [twitchUserId, channelId] = [String(880_000 + n), `UC${String(n).padStart(22, 'm')}`];
        await db.sql`UPDATE creators SET created_at = ${at(-80 * DAY)} WHERE id = ${creatorId}`;
        await sql.begin(async (tx) => {
          await watchTwitchChannel(tx, { creatorId, twitchUserId, now: at(-80 * DAY) });
          await watchYouTubeChannel(tx, { creatorId, channelId, now: at(-80 * DAY) });
        });
        const air: [number, number][] = [];
        onAir.set(creatorId, air);
        people.push({ creatorId, codeId });

        const stream = (from: number, hours: number, someoneCame: boolean) => {
          const until = from + hours * HOUR;
          const id = `${n}00${from + 100 * DAY}`;
          air.push([from, until]);
          plan.push({
            minute: from,
            what: () =>
              streamListed(sql, {
                ...{ twitchUserId, stream: { id, startedAt: at(from) }, now: at(from) },
                seen: {
                  ...{ title: 'Night shift', at: at(from) },
                  match: { game: 'horror', reasons: [{ by: 'category', game: 'horror' }] },
                },
              }),
          });
          if (someoneCame) {
            plan.push({
              minute: from + 30,
              what: () => {
                visits += 1;
                const ip = { hash: String(visits).padStart(64, '0'), keyVersion: 1 };
                return recordVisit(
                  sql,
                  {
                    ...{ codeId, tag: null, gameSlug: 'horror', at: at(from + 30), ip },
                    ...{ deviceHash: null, browserFamily: 'chrome' },
                  },
                  { isStreamer: false, ipHashes: [ip.hash] },
                  { knownBy: null, reload: false, windowSeconds: 1800 },
                );
              },
            });
          }
          plan.push({
            minute: until,
            what: async () => {
              const known = await twitchLiveStatus(sql, twitchUserId);
              if (!known) throw new Error('the channel is not watched');
              const end = { twitchUserId, streamId: id, at: at(until), known, others: [] };
              await streamEnded(sql, end);
            },
          });
        };
        const video = (from: number, linked: boolean) =>
          plan.push({
            minute: from,
            what: () => {
              const videoId = `v${n}x${from + 100 * DAY}`.padEnd(11, 'x').slice(0, 11);
              youTube.videos.set(videoId, {
                ...{ channelId, title: 'NightShift, part 1', publishedAt: at(from) },
                description: linked ? `${ORIGIN}/games/horror?code=${code}` : 'My setup',
              });
              const videos = [{ videoId, gone: false }];
              const deps = { sql, youTube: youTubeApi(youTube.settings), clock };
              return handleNotice(deps, { channelId, videos }, at(from));
            },
          });
        // YouTube has said that something is about to begin, and for three hours it may have.
        const maybeLive = (from: number) => {
          air.push([from, from + 3 * HOUR]);
          plan.push({
            minute: from,
            what: () => db.sql`
              INSERT INTO live_status (creator_id, platform, is_live, since, maybe_live_until)
              VALUES (${creatorId}, 'youtube', false, ${at(from)}, ${at(from + 3 * HOUR)})
              ON CONFLICT (creator_id, platform)
              DO UPDATE SET maybe_live_until = excluded.maybe_live_until
            `,
          });
        };

        // Some series began before the month, some stop in it, and some links are forgotten.
        const quietAfter = chance(0.5) ? between(-10, 20) : 60;
        const every = between(2, 7);
        for (let day = -22 + between(0, 6); day < Math.min(quietAfter, 45); day += every) {
          const from = day * DAY + between(0, 23) * HOUR + between(0, 60);
          if (chance(0.25)) video(from, chance(0.5));
          else stream(from, between(1, 9), chance(0.6));
        }
        // When the daily job writes to people, some of them are on, or may be.
        for (let i = 0; i < 6; i += 1) if (chance(0.6)) maybeLive(between(0, 44 * DAY));
        if (chance(0.3)) {
          const soldOn = between(-20, 30) * DAY;
          plan.push({
            minute: soldOn,
            what: () => seedSale(db.sql, { code, game: 'horror', at: at(soldOn) }),
          });
        }
      }
      plan.sort((a, b) => a.minute - b.minute);

      const sends: SendDeps = {
        ...{ sql, templates: MESSAGE_TEMPLATES, company, origin: ORIGIN, ourHosts: OUR_HOSTS },
        ...{ sealing, alerter, clock },
        mailer: createMailer({
          ...{ transport, senders, company },
          recipient: (address) => recipientState(sql, address, clock()),
        }),
      };
      const activation = activationCheckJob({ sql, queue, origin: ORIGIN, clock });
      let held = 0;
      let blocked = 0;
      let lastEnd = Number.NEGATIVE_INFINITY;
      let next = 0;
      for (minute = -30 * DAY; minute <= MONTH; minute += TICK) {
        const now = minute;
        for (; (plan[next]?.minute ?? Infinity) <= now; next += 1) {
          minute = plan[next]?.minute ?? now;
          await plan[next]?.what();
          lastEnd = minute;
        }
        minute = now;
        // Nothing is due three hours after the last thing that happened.
        if (now - lastEnd <= 3 * HOUR) {
          await activation.handler({}, context);
          const look = {
            ...{ sql, queue, origin: ORIGIN, ourHosts: OUR_HOSTS, clock },
            youTube: youTubeApi(youTube.settings),
            opensAsShort: () => Promise.resolve(false),
            follow: () => Promise.resolve({ outcome: 'elsewhere' as const, status: 200 }),
          };
          await checkVideoLinks(look, 'req_month');
        }
        // What came before the month only sets the scene: the database lets no nudge go in its past.
        if (now < 0) {
          queued.length = 0;
          await db.sql`DELETE FROM message_send_attempts`;
          await db.sql.begin(async (tx) => {
            await tx`SET LOCAL session_replication_role = replica`;
            await tx`DELETE FROM messages`;
          });
          continue;
        }
        if (now % DAY === 0) {
          const counts = await offerTriggeredNudges({ sql, queue, origin: ORIGIN, clock }, 'req');
          expect(counts.failures).toEqual([]);
          blocked += counts.noSale.blocked + counts.stall.blocked;
        }
        for (const id of queued.splice(0)) {
          const outcome = await sendQueuedMessage(sends, id);
          if (outcome.status !== 'held') continue;
          held += 1;
          queued.push(id);
        }
      }

      const sent = await db.sql<{ creatorId: string; template: string; at: Date }[]>`
        SELECT creator_id AS "creatorId", template_id AS template, sent_at AS at FROM messages
        WHERE kind = 'nudge' AND sent_at IS NOT NULL ORDER BY sent_at
      `;
      const about = (template: string) => sent.filter((one) => one.template === template).length;
      // Every trigger fired, some of them held back by a stream and some by the one before.
      expect(about(LINK_FIX_TEMPLATE_ID)).toBeGreaterThan(3);
      expect(about(STALL_TEMPLATE_ID)).toBeGreaterThan(3);
      expect(about(NO_SALE_TEMPLATE_ID)).toBeGreaterThan(3);
      expect(held).toBeGreaterThan(0);
      expect(blocked).toBeGreaterThan(0);
      expect(transport.sent).toHaveLength(sent.length);
      expect(alerts).toEqual([]);

      let again = 0;
      for (const { creatorId } of people) {
        const theirs = sent.filter((one) => one.creatorId === creatorId).map((one) => +one.at);
        again += theirs.length > 1 ? 1 : 0;
        for (const [i, time] of theirs.slice(1).entries()) {
          expect(time - (theirs[i] ?? 0)).toBeGreaterThanOrEqual(14 * DAY * MINUTE);
        }
        for (const time of theirs) {
          const when = (time - START.getTime()) / MINUTE;
          const on = (onAir.get(creatorId) ?? []).filter(([from, to]) => from <= when && when < to);
          expect(on, `a nudge at minute ${when}`).toEqual([]);
        }
      }
      expect(again).toBeGreaterThan(0);
    },
  );
});
