import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import { RETENTION_DAYS } from '@sp/config';
import {
  EVENT_RETENTION_HOURS,
  migrate,
  recordVideo,
  refreshChannel,
  signInCreator,
  watchYouTubeChannel,
  type VideoFacts,
} from '@sp/db';
import { seedOrder } from '@sp/db/fixtures';
import { createLogger } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { tablesHolding } from './replay';
import { PERIODS, removeExpired, retentionJob, type Period } from './retention';

const NOW = new Date('2026-12-24T04:53:00Z');
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
const MINUTE = 1 / 1440;

/** How long things are kept (plan 10.2, 10.6, P20), as the application role with a fake clock. */
describe('the retention job', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let creatorId: string;
  let codeId: string;

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    await db.sql`UPDATE games SET stream_names = ARRAY['NightShift'] WHERE slug = 'horror'`;
    const [creator] = await db.sql<{ id: string }[]>`
      WITH u AS (
        INSERT INTO users (email, email_normalized) VALUES ('kept@example.test', 'kept@example.test')
        RETURNING id
      )
      INSERT INTO creators (user_id, handle) SELECT id, 'kept' FROM u RETURNING id
    `;
    creatorId = creator?.id ?? '';
    const [code] = await db.sql<{ id: string }[]>`
      INSERT INTO creator_codes (code, creator_id, is_primary) VALUES ('KEPT', ${creatorId}, true)
      RETURNING id
    `;
    codeId = code?.id ?? '';
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`TRUNCATE visits, visit_totals`;
  });

  const visits = (at: Date, times = 1) => sql`
    INSERT INTO visits (code_id, tracking_tag, occurred_at, ip_hmac, key_version, browser_family)
    SELECT ${codeId}, 'video-12', ${at}, repeat('5c', 32), 1, 'firefox'
    FROM generate_series(1, ${times})
  `;
  const run = async (at = NOW, options: Parameters<typeof retentionJob>[1] = {}) => {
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
    const signal = new AbortController().signal;
    const context = { log, signal } as unknown as JobContext;
    await retentionJob(sql, { clock: () => at, ...options }).handler({}, context);
    return lines.join('');
  };

  it('deletes visits after 90 days, keeps how many there were, and names nobody', async () => {
    await visits(days(-90 - MINUTE), 3);
    await visits(days(-90 + MINUTE), 2);
    const log = await run();
    expect(log).toContain('"visits":3');
    expect(log).not.toMatch(/KEPT|video-12|5c5c|firefox/);
    const left = await db.sql`SELECT occurred_at AS at FROM visits`;
    expect(left.map(({ at }) => at as Date)).toEqual([days(-90 + MINUTE), days(-90 + MINUTE)]);
    const totals = await db.sql`
      SELECT code_id, tracking_tag, game_id, day::text, visits FROM visit_totals
    `;
    expect([...totals]).toEqual([
      {
        ...{ code_id: codeId, tracking_tag: 'video-12', game_id: null },
        ...{ day: '2026-09-25', visits: 3 },
      },
    ]);
    // Nothing is left of who they were.
    await run(days(1));
    expect(await tablesHolding(db.sql, ['5c5c5c5c5c', 'firefox'])).toEqual([]);
    const [all] = await db.sql`SELECT sum(visits)::int AS n FROM visit_counts`;
    expect(all).toEqual({ n: 5 });
  });

  it('deletes crash reports 90 days after they came', async () => {
    const reported = (at: Date) => sql`
      INSERT INTO crash_reports (game_id, install_id, version, platform, signature_hash,
                                 log_object_key, created_at)
      SELECT id, 'c0ffee00-0000-4000-8000-000000000001', '1.0.0', 'windows', repeat('5c', 32),
             'horror/5c5c5c.log', ${at}
      FROM games WHERE slug = 'horror'
    `;
    await reported(days(-90 - MINUTE));
    await reported(days(-90 + MINUTE));
    const log = await run();
    expect(log).toContain('"crash reports":1');
    expect(log).not.toMatch(/c0ffee|5c5c/);
    const left = await db.sql`SELECT created_at AS at FROM crash_reports`;
    expect(left.map(({ at }) => at as Date)).toEqual([days(-90 + MINUTE)]);
    await run(days(1));
    expect(await tablesHolding(db.sql, ['c0ffee00-', '5c5c5c'])).toEqual([]);
  });

  it('keeps nothing of a channel that YouTube has not told us of within 30 days', async () => {
    const channelId = 'UCretentionJ0b7Q4w9ZxTmL';
    const words = [channelId, 'Mossy and the Rooks', 'yt3.ggpht.com/mossy', 'k3ptTooLong'];
    await sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via, verified_at)
      VALUES (${creatorId}, 'youtube', ${channelId}, 'description_code', ${days(-60)})
    `;
    await sql.begin((tx) => watchYouTubeChannel(tx, { creatorId, channelId, now: days(-60) }));
    const face = { displayName: 'Mossy and the Rooks', avatarUrl: 'https://yt3.ggpht.com/mossy' };
    await refreshChannel(sql, { channelId, ...face }, days(-28 + MINUTE));
    const video: VideoFacts = {
      ...{ id: 'k3ptTooLong', channelId, title: 'NightShift', description: '', tags: [] },
      ...{ publishedAt: days(-61), durationSeconds: null, isPublic: true },
      ...{ broadcast: 'live', scheduledStartAt: null, startedAt: days(-40), endedAt: null },
    };
    await recordVideo(sql, video, days(-28 + MINUTE));
    expect(await tablesHolding(db.sql, words)).toHaveLength(4);

    // The next run is a day away, and may fail: it goes two days early.
    const log = await run();
    expect(log).toContain('"YouTube channels":0,"YouTube videos":0');
    const after = await run(days(1));
    expect(after).toContain('"YouTube channels":1');
    expect(after).not.toMatch(/UCret|Mossy|k3pt/);
    // All that is left is the request to the hub to stop, which goes with the hub's answer.
    expect(await tablesHolding(db.sql, words)).toEqual(['public.websub_subscriptions']);
    const [kept] = await db.sql`SELECT wanted FROM websub_subscriptions`;
    expect(kept).toEqual({ wanted: false });
    const [account] = await db.sql`
      SELECT c.status, cc.code FROM creators c JOIN creator_codes cc ON cc.creator_id = c.id
    `;
    expect(account).toEqual({ status: 'active', code: 'KEPT' });
  });

  it('leaves nothing of somebody who came and went, once their periods are over', async () => {
    const email = 'came.and.went@mail.test';
    const twitchId = '707070';
    const by = { email, email_normalized: email };
    // They came through the form, got our emails and wrote back.
    const [lead] = await db.sql<{ id: string }[]>`
      INSERT INTO leads ${db.sql({
        ...{ ...by, name: 'Wander Vale', mx_ok: true, import_batch_id: randomUUID() },
        ...{ status: 'engaged', created_at: days(-500) },
      })} RETURNING id
    `;
    const leadId = lead?.id ?? '';
    const mail = (more: Record<string, unknown>) => db.sql`
      INSERT INTO messages ${db.sql({
        ...{ recipient: email, template_id: 'note', idempotency_key: `test:${randomUUID()}` },
        ...{ created_at: days(-499), ...more },
      })}
    `;
    await mail({
      ...{ lead_id: leadId, kind: 'sequence', sequence_step: 1, sent_at: days(-499) },
      ...{ provider_id: 'mail-came' },
    });
    await db.sql`INSERT INTO email_harm VALUES ('mail-came', 'bounce', ${days(-1)})`;
    await db.sql`
      INSERT INTO inbound_replies ${db.sql({
        ...{ sender: email, lead_id: leadId, provider_message_id: '<came@mail.test>' },
        ...{ body_encrypted: Buffer.alloc(40, 3), body_key_version: 1 },
        ...{ received_at: days(-400), settled_at: days(-400) },
      })}
    `;
    // They signed in and stopped before "I agree".
    const channel = { platform: 'twitch' as const, platformChannelId: twitchId, name: 'wanderv' };
    const { creatorId: stopped } = await signInCreator(sql, {
      ...{ provider: 'twitch', subject: twitchId, email, scopes: [], lead: null, inviterId: null },
      ...{ channel: { ...channel, displayName: 'WanderV' }, signupsOpen: true, now: days(-100) },
    });
    await db.sql`UPDATE creators SET created_at = ${days(-100)} WHERE id = ${stopped}`;
    await mail({ creator_id: stopped, kind: 'service', sent_at: days(-100) });
    // They asked to be told when a game is out, and were.
    await db.sql`UPDATE games SET status = 'on_sale' WHERE slug = 'cozy'`;
    const [signup] = await db.sql<{ id: string }[]>`
      INSERT INTO notify_signups ${db.sql({
        ...{ ...by, consent_version: 1, confirm_token_hash: 'c1'.repeat(32) },
        ...{ game_id: (await db.sql`SELECT id FROM games WHERE slug = 'cozy'`)[0]?.id as string },
        ...{ created_at: days(-300), confirmed_at: days(-300) },
        ...{ ip_hmac: 'c2'.repeat(32), ip_key_version: 1 },
      })} RETURNING id
    `;
    await mail({ notify_signup_id: signup?.id ?? '', kind: 'launch', sent_at: days(-91) });
    // They asked us to stop, which we remember for as long as we write to anybody.
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source) VALUES (${email}, 'unsubscribe', 'x')
    `;

    const words = [email, twitchId, 'Wander Vale', 'WanderV', 'c1c1c1c1', 'mail-came'];
    const log = await run();
    expect(log).toContain(
      '"notify-me sign-ups":1,"networks of notify-me sign-ups":0,"unfinished sign-ups":1',
    );
    expect(log).toContain('"leads":1,"leads who left":0,"replies":1');
    expect(log).not.toMatch(/came|707070|wander/i);
    // Twitch is told next, and then forgets with us.
    expect(await tablesHolding(db.sql, words)).toEqual([
      ...['public.eventsub_subscriptions', 'public.suppressions'],
    ]);
    // That somebody from the form joined still counts, under a number that is nobody's any more.
    expect(await tablesHolding(db.sql, [leadId])).toEqual(['public.funnel_events']);
    const again = await run();
    expect(again).toContain('"unfinished sign-ups":0');
    expect(again).toContain('"leads":0,"leads who left":0,"replies":0');
  });

  it('keeps of an old order what the books need, and of the game how long it was played', async () => {
    const [device, network] = ['d1'.repeat(32), 'e2'.repeat(32)] as const;
    const [session, install] = [randomUUID(), randomUUID()];
    const order = await seedOrder(db.sql, {
      ...{ at: days(-400), deviceHash: device, cardFingerprint: 'fpOfTheirCard' },
      ip: [{ hash: network, keyVersion: 1 }],
    });
    const { orderId, entitlementId, buyerUserId } = order;
    await db.sql`UPDATE orders SET ip_country = 'SE' WHERE id = ${orderId}`;
    await db.sql.begin(async (tx) => {
      // Its sale was posted, so nothing more comes of the payment.
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO ledger_entry_groups (idempotency_key, kind, order_id)
        VALUES (${`sale:${orderId}`}, 'sale', ${orderId})
      `;
    });
    await db.sql`
      INSERT INTO stripe_events (event_id, type, payload, received_at, processed_at)
      VALUES ('evt_theirs', 'checkout.session.completed', '{"name":"Maya Lind"}', ${days(-400)}, ${days(-400)})
    `;
    await db.sql`
      INSERT INTO play_sessions
        (session_id, entitlement_id, install_id, version, platform, started_at, ended_at, covered)
      VALUES (${session}, ${entitlementId}, ${install}, '1.0.0', 'windows', ${days(-399)}, ${days(-399)},
              '{[29000000,29000045)}')
    `;
    const words = [device, network, 'fpOfTheirCard', 'evt_theirs', 'Maya Lind', session, install];
    expect(await tablesHolding(db.sql, words)).toHaveLength(3);
    const log = await run();
    for (const gone of [
      ...['"networks of orders":1', '"devices, countries and cards of orders":1'],
      ...['"messages from Stripe":1', '"play sessions":1', '"games that are gone":0'],
    ]) {
      expect(log).toContain(gone);
    }
    expect(log).not.toMatch(/d1d1|e2e2|fpOf|evt_|Maya/);
    expect(await tablesHolding(db.sql, words)).toEqual([]);
    const [kept] = await db.sql`
      SELECT o.total_cents IS NOT NULL AS paid, o.buyer_user_id AS buyer, e.earlier_minutes AS minutes
      FROM orders o JOIN entitlements e ON e.order_id = o.id WHERE o.id = ${orderId}
    `;
    expect(kept).toEqual({ paid: true, buyer: buyerUserId, minutes: 45 });

    // Once the game is gone, that goes too, a month later.
    const gone = (at: Date) => db.sql`
      UPDATE entitlements SET status = 'revoked', revoked_at = ${at} WHERE id = ${entitlementId}
    `;
    await gone(days(-30 + MINUTE));
    expect(await run()).toContain('"games that are gone":0');
    await gone(days(-30 - MINUTE));
    expect(await run()).toContain('"games that are gone":1');
  });

  it('forgets what the assistant’s answers cost, once no limit counts them', async () => {
    for (const at of [days(-2 - MINUTE), days(-1)]) {
      await db.sql`
        INSERT INTO assistant_costs (question_id, asked_at, cost_microcents)
        VALUES (${randomUUID()}, ${at}, 1)
      `;
    }
    expect(await run()).toContain('"costs of the assistant":1');
    const left = await db.sql`SELECT asked_at AS at FROM assistant_costs`;
    expect([...left]).toEqual([{ at: days(-1) }]);
  });

  it('has nothing to add for what Twitch and YouTube tell us about other games', () => {
    // Those notices go by themselves (`pruneEvents`), long before the policy says that they do.
    for (const hours of Object.values(EVENT_RETENTION_HOURS)) {
      expect(hours / 24).toBeLessThan(RETENTION_DAYS.notices);
    }
  });

  it('works through a great deal of one thing without keeping the others waiting', async () => {
    const turns: string[] = [];
    /** A period with this much to delete. */
    const holding = (what: string, amount: number): Period => {
      let left = amount;
      return {
        ...{ what, days: 10 },
        remove: async (_sql, { before, now, limit }) => {
          expect([before, now]).toEqual([days(-10), NOW]);
          const count = Math.min(left, limit);
          left -= count;
          turns.push(`${what} ${count}`);
          return Promise.resolve(count);
        },
      };
    };
    const periods = [holding('a', 25), holding('b', 5), holding('c', 10)];
    expect(await removeExpired(sql, { periods, clock: () => NOW, batch: 10 })).toEqual({
      ...{ removed: { a: 25, b: 5, c: 10 }, failures: [] },
    });
    expect(turns).toEqual(['a 10', 'b 5', 'c 10', 'a 10', 'c 0', 'a 5']);

    // With no time left, or when the worker stops, nothing more is begun.
    const late = [holding('d', 5)];
    const stopped = AbortSignal.abort();
    for (const stop of [{ budgetMs: 0 }, { signal: stopped }]) {
      expect((await removeExpired(sql, { periods: late, ...stop })).removed).toEqual({ d: 0 });
    }
    expect(turns).toHaveLength(6);
  });

  it('goes on when one of them fails, and says at the end what was kept too long', async () => {
    await visits(days(-100));
    const broken: Period = {
      ...{ what: 'old hats', days: 7 },
      remove: () => Promise.reject(new Error('no such table')),
    };
    const failed = await run(NOW, { periods: [broken, ...PERIODS] }).catch(
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(AggregateError);
    const [error] = (failed as AggregateError).errors as Error[];
    expect(error?.message).toBe('old hats are kept for longer than 7 days');
    expect((error?.cause as Error).message).toBe('no such table');
    const [row] = await db.sql`SELECT count(*)::int AS n FROM visits`;
    expect(row).toEqual({ n: 0 });
  });
});
