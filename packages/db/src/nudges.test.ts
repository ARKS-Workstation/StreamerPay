import { randomBytes, randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { pauseCreatorMail } from './creator-mail';
import {
  markMessageSending,
  MESSAGE_SEND_JOB,
  recordSendAttempt,
  withdrawSendAttempt,
  type TransactionalQueue,
} from './messages';
import { cancelQueuedNudge, nudgeFacts, offerNudge, type NudgeOffer } from './nudges';
import { atOnce, seedCreator, useMigratedDatabase } from './test-helpers';

/** What the message gate reads about a creator, and the way into its queue, as the app's role. */
describe('nudges (plan 11.4; T32, T33)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const NOW = new Date();
  const minutes = (count: number) => new Date(NOW.getTime() + count * 60_000);
  let n = 0;
  let creatorId = '';
  let userId = '';
  let recipient = '';
  const jobs: unknown[] = [];
  const queue: TransactionalQueue = {
    send: async (name, { payload }) => {
      jobs.push([name, payload]);
      return 'job';
    },
  };

  beforeAll(() => {
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    n += 1;
    ({ creatorId, userId } = await seedCreator(db.sql, `nudged_${n}`));
    recipient = `nudged_${n}@example.com`;
    jobs.length = 0;
  });

  const offer = (over: Partial<Parameters<typeof offerNudge>[2]> = {}): Promise<NudgeOffer> =>
    app.begin((tx) =>
      offerNudge(tx, queue, {
        kind: 'nudge',
        creatorId,
        templateId: 'nudge.test',
        idempotencyKey: `nudge:${randomUUID()}`,
        requestId: 'req_nudge',
        now: NOW,
        ...over,
      }),
    );
  const facts = (now = NOW) =>
    app.begin((tx) => nudgeFacts(tx, { kind: 'nudge', creatorId, recipient, queuedAt: NOW }, now));
  const message = async (id: string) =>
    (await db.sql`SELECT * FROM messages WHERE id = ${id}`)[0] as Record<string, unknown>;
  const queued = async (over?: Partial<Parameters<typeof offerNudge>[2]>) => {
    const offered = await offer(over);
    if (offered.status !== 'queued') throw new Error(`not queued: ${JSON.stringify(offered)}`);
    return offered.id;
  };
  const cancel = (now = NOW) => app.begin((tx) => cancelQueuedNudge(tx, creatorId, now));
  const setLive = (platform: string, live: boolean, maybeUntil: Date | null = null) => db.sql`
    INSERT INTO live_status (creator_id, platform, is_live, since, maybe_live_until)
    VALUES (${creatorId}, ${platform}, ${live}, ${NOW}, ${maybeUntil})
    ON CONFLICT (creator_id, platform) DO UPDATE SET is_live = excluded.is_live
  `;

  it('queues a nudge to the creator’s own address, with its job, once per key', async () => {
    const key = `nudge:${randomUUID()}`;
    const id = await queued({ idempotencyKey: key });
    expect(await message(id)).toMatchObject({
      kind: 'nudge',
      recipient,
      creator_id: creatorId,
      template_id: 'nudge.test',
      created_at: NOW,
      sent_at: null,
    });
    expect(jobs).toEqual([[MESSAGE_SEND_JOB, { messageId: id }]]);
    expect(await offer({ idempotencyKey: key })).toEqual({ status: 'repeated', id });
    expect(jobs).toHaveLength(1);
    // Also once it is over.
    await cancel();
    expect(await offer({ idempotencyKey: key })).toEqual({ status: 'repeated', id });
  });

  it('lets one wait at a time, also when two are offered at once', async () => {
    const offers = await atOnce(
      db.sql,
      (tx) => tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`,
      [offer, offer],
    );
    expect(offers.map(({ status }) => status).sort()).toEqual(['blocked', 'queued']);
    expect(offers).toContainEqual({ status: 'blocked', reason: 'nudge_waiting' });
    expect(jobs).toHaveLength(1);
    // Whoever goes past this function is stopped by the database.
    await expect(
      app`
        INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key)
        VALUES (${recipient}, ${creatorId}, 'nudge', 'nudge.test', 'nudge:second')
      `,
    ).rejects.toMatchObject({ constraint_name: 'messages_one_waiting_nudge' });
  });

  it('refuses at once what the gate would never let through, and says why', async () => {
    const blocked = (reason: string) => ({ status: 'blocked', reason });
    await pauseCreatorMail(app, creatorId, true, NOW);
    // The pause itself is an action, but of before.
    expect(await offer()).toEqual(blocked('paused'));
    await pauseCreatorMail(app, creatorId, false, NOW);

    await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`;
    expect(await offer()).toEqual(blocked('account_not_open'));
    await db.sql`UPDATE creators SET status = 'active' WHERE id = ${creatorId}`;
    // One that was closed, whose address has gone with it.
    const { creatorId: gone, userId } = await seedCreator(db.sql, `gone_${creatorId.slice(-8)}`);
    await db.sql`
      UPDATE users SET deleted_at = ${NOW}, email = NULL, email_normalized = NULL
      WHERE id = ${userId}
    `;
    expect(await offer({ creatorId: gone })).toEqual(blocked('account_not_open'));

    await db.sql`ALTER TABLE runtime_switches DISABLE TRIGGER USER`;
    await db.sql`UPDATE runtime_switches SET is_on = false WHERE name = 'agent_nudges'`;
    expect(await offer()).toEqual(blocked('switched_off'));
    await db.sql`UPDATE runtime_switches SET is_on = true WHERE name = 'agent_nudges'`;
    await db.sql`ALTER TABLE runtime_switches ENABLE TRIGGER USER`;
    expect(jobs).toEqual([]);

    const id = await queued();
    await app.begin((tx) => markMessageSending(tx, id, NOW));
    expect(await offer({ now: minutes(14 * 24 * 60 - 1) })).toEqual(blocked('nudge_gap'));
    expect(await offer({ now: minutes(14 * 24 * 60) })).toMatchObject({ status: 'queued' });
  });

  it('is out of date when they did something since what it is about came up', async () => {
    const seen = (at: Date) => db.sql`
      INSERT INTO funnel_events (subject_id, event, source, occurred_at)
      VALUES (${creatorId}, 'creator.link_live', 'test', ${at})
    `;
    await seen(minutes(-30));
    // It came up half an hour ago, and they did nothing after that.
    expect(await offer({ since: minutes(-30) })).toMatchObject({ status: 'queued' });
    await cancel();
    expect(await offer({ since: minutes(-31) })).toEqual({
      status: 'blocked',
      reason: 'streamer_action',
    });
    // Without a time of its own it came up now.
    expect(await offer()).toMatchObject({ status: 'queued' });
  });

  it('queues one for somebody who is live, which waits for their stream to end', async () => {
    await setLive('twitch', true);
    expect((await facts()).live).toBe(true);
    expect(await offer()).toMatchObject({ status: 'queued' });
    await setLive('twitch', false);
    expect((await facts()).live).toBe(false);
    await setLive('youtube', false, minutes(90));
    expect((await facts()).live).toBe(true);
    expect((await facts(minutes(90))).live).toBe(false);
  });

  it('counts whatever they did as an action, and nothing else', async () => {
    const lastAction = async () => (await facts()).lastActionAt?.toISOString() ?? null;
    const did = async (at: Date, act: postgres.PendingQuery<postgres.Row[]>) => {
      await act;
      expect(await lastAction()).toBe(at.toISOString());
    };
    expect(await lastAction()).toBeNull();
    await did(
      minutes(-60),
      db.sql`INSERT INTO funnel_events (subject_id, event, occurred_at, source)
             VALUES (${creatorId}, 'creator.first_sale', ${minutes(-60)}, 'test')`,
    );
    const token = randomBytes(32).toString('hex');
    await did(
      minutes(-50),
      db.sql`INSERT INTO sessions (token_hash, user_id, method, created_at, last_seen_at,
                                   idle_expires_at, absolute_expires_at)
             VALUES (${token}, ${userId}, 'twitch', ${minutes(-50)}, ${minutes(-50)},
                     ${minutes(600)}, ${minutes(600)})`,
    );
    // Back in the dashboard without signing in again.
    await did(minutes(-40), db.sql`UPDATE sessions SET last_seen_at = ${minutes(-40)}`);
    await did(
      minutes(-30),
      db.sql`INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id,
                                  started_at, evidence)
             VALUES (${creatorId}, 'twitch', '1', ${`s${n}`}, ${minutes(-30)}, '{}')`,
    );
    const video = (id: string, at: Date) => db.sql`
      INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id,
                          published_at, evidence)
      VALUES (${creatorId}, 'youtube', 'UC0123456789abcdefghijkl', ${id}, ${at}, '{}')
    `;
    await did(minutes(-20), video(`v${n}`, minutes(-20)));
    const reply = (at: Date, category: string | null) => db.sql`
      INSERT INTO inbound_replies (sender, creator_id, provider_message_id, body_encrypted,
                                   body_key_version, received_at, classification, model)
      VALUES (${recipient}, ${creatorId}, ${randomUUID()}, ${randomBytes(40)}, 1, ${at},
              ${category ? db.sql.json({ category }) : null}, ${category ? 'headers' : null})
    `;
    await did(minutes(-10), reply(minutes(-10), null));

    // Neither an answer of their mail program, nor a video that is not out yet, nor anyone else's.
    await reply(minutes(-5), 'auto_reply');
    await video(`w${n}`, minutes(5));
    const other = await seedCreator(db.sql, `other_${n}`);
    await db.sql`
      INSERT INTO funnel_events (subject_id, event, occurred_at, source)
      VALUES (${other.creatorId}, 'creator.first_sale', ${NOW}, 'test')
    `;
    expect(await lastAction()).toBe(minutes(-10).toISOString());
  });

  it('takes back the nudge that waits, but not one that is on its way', async () => {
    expect(await cancel()).toBe(false);
    const id = await queued();
    await app.begin(async (tx) => {
      await tx`SELECT 1 FROM messages WHERE id = ${id} FOR UPDATE`;
      expect(await cancel()).toBe(false);
    });
    expect(await cancel(minutes(1))).toBe(true);
    expect(await message(id)).toMatchObject({
      sent_at: null,
      cancelled_at: minutes(1),
      cancel_reason: 'streamer_action',
    });
    expect((await facts()).lastNudgeAt).toBeNull();
    // Another may be offered at once.
    expect(await offer()).toMatchObject({ status: 'queued' });
  });

  it('counts one that was stopped, but may have arrived, as one they got', async () => {
    const first = await queued();
    await recordSendAttempt(app, first, NOW);
    await cancel(minutes(1));
    expect(await message(first)).toMatchObject({ cancel_reason: 'maybe_sent' });
    expect((await facts()).lastNudgeAt).toEqual(minutes(1));
    expect(await offer({ now: minutes(2) })).toEqual({ status: 'blocked', reason: 'nudge_gap' });

    // A try that Resend certainly did not take leaves nothing behind.
    n += 1;
    ({ creatorId, userId } = await seedCreator(db.sql, `nudged_${n}`));
    const second = await queued();
    await withdrawSendAttempt(app, await recordSendAttempt(app, second, NOW));
    await cancel(minutes(1));
    expect(await message(second)).toMatchObject({ cancel_reason: 'streamer_action' });
  });
});
