import { randomUUID } from 'node:crypto';

import {
  approveVariant,
  gameEarnings,
  MESSAGE_SEND_JOB,
  migrate,
  offerNudge,
  pauseCreatorMail,
  recipientState,
  retireVariant,
  saveVariantDraft,
  type Alert,
  type Alerter,
  type TransactionalQueue,
} from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { seedSale, seedTakenBack } from '@sp/db/money-fixtures';
import { createLogger, generateKeyEntry, parseKeyring } from '@sp/domain';
import {
  ledgerSlotValues,
  NO_SALE_DRAFTS,
  STALL_NEXT_DRAFT,
  STALL_SOLD_DRAFT,
  type VariantText,
} from '@sp/emails';
import { createMailer, memoryTransport, type MemoryTransport } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { sendQueuedMessage, type SendDeps } from './messages';
import { nudgeTriggerJob, offerTriggeredNudges } from './nudge-triggers';
import { MESSAGE_TEMPLATES } from './templates';

const ORIGIN = 'https://streamerpay.example';
const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};
const senders = {
  transactional: 'StreamerPay <hello@mail.streamerpay.example>',
  lead: 'StreamerPay <hello@news.streamerpay.example>',
};
const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
const HOUR = 1 / 24;

/**
 * The emails about a series that came to a stop, and about three streams without a sale (plan 11.4,
 * T33, P24): from the daily look to the email, on a real database as the app's role. When a trigger
 * is due is tested in @sp/db, and what the gate has against a nudge in `nudges.test.ts`.
 */
describe('the two daily triggers (plan 11.4)', () => {
  const db = useTestDatabase();
  // The database lets no nudge go out in its past, so these run on the real clock.
  const NOW = new Date();
  const at = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
  let sql: postgres.Sql;
  let founderId = '';
  let n = 0;
  let transport: MemoryTransport;
  let alerts: Alert[];
  let seeded: object[] = [];
  let jobs: unknown[] = [];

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

  /** Approves a wording, as a founder does in the console. */
  const approve = async (draft: VariantText | undefined) => {
    if (!draft) throw new Error('no such draft');
    const by = { founderId, reason: 'For a test', now: at(-1) };
    const saved = await saveVariantDraft(db.sql, draft, by);
    await approveVariant(db.sql, saved.id, saved, { ...by, signature: 'Alex' });
    return saved.id;
  };
  const [pin, title] = NO_SALE_DRAFTS;

  beforeAll(async () => {
    await migrate(db.url);
    seeded = await db.sql`
      SELECT step, slot, status, signature, subject_template AS subject,
             preheader_template AS preheader, body_template AS body
      FROM message_variants WHERE step IN ('no_sale', 'stall_sold', 'stall_next')
      ORDER BY step, slot
    `;
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('alex@example.test', 'alex@example.test')
      RETURNING id
    `;
    founderId = user?.id ?? '';
    await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
    await db.sql`
      UPDATE games SET status = 'on_sale', notify_closed_at = ${at(-200)} WHERE slug = 'horror'
    `;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`UPDATE creators SET status = 'closed'`;
    const old = await db.sql<{ id: string }[]>`
      SELECT id FROM message_variants WHERE status = 'approved'
    `;
    for (const { id } of old) await retireVariant(db.sql, id, { founderId, reason: 'Next test' });
    transport = memoryTransport();
    alerts = [];
    jobs = [];
  });

  /** A streamer who streamed a game, so many days ago each time. */
  const streamer = async (daysAgo: readonly number[], link = 'ok') => {
    n += 1;
    const one = await seedStreamer(db.sql, `daily_${n}`);
    for (const days of daysAgo) await streamed(one, days, 'horror', link);
    return { ...one, email: `daily_${n}@streamer.test` };
  };
  type Streamer = Awaited<ReturnType<typeof streamer>>;
  const streamed = (
    { creatorId }: Pick<Streamer, 'creatorId'>,
    daysAgo: number,
    game = 'horror',
    link = 'ok',
  ) => db.sql`
    INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                         title, started_at, ended_at, evidence, link_status, link_status_at)
    VALUES (${creatorId}, 'twitch', '77', ${randomUUID()},
      (SELECT id FROM games WHERE slug = ${game}), 'Night', ${at(-daysAgo - 2 * HOUR)},
      ${at(-daysAgo)}, ${db.sql.json({ seen: [{ by: 'category', at: at(-daysAgo - HOUR) }] })},
      ${link}, ${at(-daysAgo)})
  `;
  const sale = ({ code }: Streamer, daysAgo: number, game = 'horror') =>
    seedSale(db.sql, { code, game, at: at(-daysAgo) });

  const look = (days = 0) =>
    offerTriggeredNudges({ sql, queue, origin: ORIGIN, clock: () => at(days) }, 'req_daily');
  const mailTo = ({ creatorId }: Streamer) => db.sql<
    { id: string; template: string; variant: string; sentAt: Date | null; why: string | null }[]
  >`
    SELECT id, template_id AS template, variant_id AS variant, sent_at AS "sentAt",
           cancel_reason AS why
    FROM messages WHERE creator_id = ${creatorId} ORDER BY created_at, id
  `;
  const fate = async (one: Streamer) =>
    (await mailTo(one)).map(({ sentAt, why }) => (sentAt ? 'sent' : (why ?? 'waits')));
  /** The send job, after so many days, for whatever waits for them. */
  const send = async (one: Streamer, days = 0) => {
    const now = at(days);
    const deps: SendDeps = {
      ...{ sql, templates: MESSAGE_TEMPLATES, company, origin: ORIGIN },
      ...{ ourHosts: ['streamerpay.example'], sealing, alerter, clock: () => now },
      mailer: createMailer({
        ...{ transport, senders, company },
        recipient: (address) => recipientState(sql, address, now),
      }),
    };
    for (const { id, sentAt, why } of await mailTo(one)) {
      if (!sentAt && !why) await sendQueuedMessage(deps, id);
    }
    return fate(one);
  };
  /** Another nudge that they have had. */
  const nudged = async ({ creatorId }: Streamer, days: number) => {
    const nudge = { kind: 'nudge', creatorId, templateId: 'nudge.test', requestId: 'req' } as const;
    const offer = await sql.begin((tx) =>
      offerNudge(tx, queue, { ...nudge, idempotencyKey: `nudge:${randomUUID()}`, now: at(days) }),
    );
    if (offer.status !== 'queued') throw new Error('not queued');
    await db.sql.begin(async (tx) => {
      // As if it had gone out by then: the database lets no nudge go in its past.
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE messages SET sent_at = ${at(days)}, gate_until = ${at(days + 14)}
        WHERE id = ${offer.id}
      `;
    });
  };

  it('has first wordings, one tip in each of three, which a founder has yet to approve', async () => {
    expect(seeded).toEqual(
      [...NO_SALE_DRAFTS, STALL_NEXT_DRAFT, STALL_SOLD_DRAFT].map((draft, i) => ({
        ...draft,
        ...{ slot: i < 3 ? i + 1 : 1, status: 'draft', signature: null },
      })),
    );
    const one = await streamer([20, 19, 18]);
    expect(await look()).toMatchObject({ noSale: { queued: 0 }, stall: { queued: 0 } });
    expect(await mailTo(one)).toEqual([]);
  });

  describe('a series that came to a stop', () => {
    it('is told what it has brought them, to the cent, and which game could be next', async () => {
      const variant = await approve(STALL_SOLD_DRAFT);
      const one = await streamer([16, 15]);
      await sale(one, 15);
      await sale(one, 12);
      const refunded = await sale(one, 11);
      await seedTakenBack(db.sql, refunded, 'refund', at(-10));
      expect(await look()).toEqual({
        ...{ noSale: { queued: 0, blocked: 0 }, stall: { queued: 1, blocked: 0 }, failures: [] },
      });
      const [message] = await mailTo(one);
      expect(message).toMatchObject({ template: 'nudge.series_stall', variant });
      const payload = { messageId: message?.id };
      expect(jobs).toEqual([[MESSAGE_SEND_JOB, { requestId: 'req_daily', payload }]]);

      expect(await send(one)).toEqual(['sent']);
      const { cents: pendingCents, sales: salesCount } = await gameEarnings(sql, {
        ...{ creatorId: one.creatorId, game: 'horror', now: NOW },
      });
      const earned = ledgerSlotValues({ pendingCents, salesCount }).pending_total;
      expect(earned).toBe('$15.24');
      const [sent] = transport.sent;
      expect(sent).toMatchObject({
        ...{ to: one.email, subject: `Your Horror game series has brought you ${earned}` },
      });
      expect(sent?.text).toContain(
        `Your streams and videos of Horror game have brought you ${earned} so far, from 2 sales.`,
      );
      expect(sent?.text).toContain('Next up could be Cozy platformer.');
      // The next game is not out yet, and the text to paste says so.
      expect(sent?.text).toContain(
        `Get an email when Cozy platformer is out, and use code ${one.code}.`,
      );
      expect(sent?.text).toContain(`${ORIGIN}/games/cozy?code=${one.code}&s=chat`);
      expect(sent?.html).toContain(`href="${ORIGIN}/dashboard"`);
      expect(sent?.headers['List-Unsubscribe']).toContain(`${ORIGIN}/unsubscribe/one-click?t=`);
      expect(alerts).toEqual([]);
      // Told once.
      expect(await look(1)).toMatchObject({ stall: { queued: 0, blocked: 0 } });
      expect(await look(16)).toMatchObject({ stall: { queued: 0, blocked: 0 } });
    });

    it('speaks of the next game alone while there is no money to speak of', async () => {
      await approve(STALL_SOLD_DRAFT);
      const one = await streamer([16, 15]);
      expect(await look()).toMatchObject({ stall: { queued: 0, blocked: 0 } });
      const variant = await approve(STALL_NEXT_DRAFT);
      expect(await look()).toMatchObject({ stall: { queued: 1 } });
      expect(await mailTo(one)).toMatchObject([{ variant }]);
      expect(await send(one)).toEqual(['sent']);
      expect(transport.sent[0]?.subject).toBe('Next up: Cozy platformer?');
      expect(transport.sent[0]?.text).toContain('You’ve shown your viewers Horror game.');
      expect(transport.sent[0]?.text).not.toContain('$');
    });

    it('waits for its turn after another nudge, for thirty days', async () => {
      await approve(STALL_NEXT_DRAFT);
      const [soon, late] = [await streamer([16, 15]), await streamer([16, 15])];
      await nudged(soon, -10);
      await pauseCreatorMail(sql, late.creatorId, true, at(0));
      expect(await look()).toMatchObject({ stall: { queued: 0, blocked: 2 } });
      expect(await look(3)).toMatchObject({ stall: { queued: 0, blocked: 2 } });
      expect(await look(4)).toMatchObject({ stall: { queued: 1, blocked: 1 } });
      expect(await fate(soon)).toEqual(['sent', 'waits']);
      // Paused for thirty days, and by then a month and a half have gone.
      expect(await look(28)).toMatchObject({ stall: { queued: 0, blocked: 1 } });
      expect(await look(31)).toMatchObject({ stall: { queued: 0, blocked: 0 } });
      expect(await mailTo(late)).toEqual([]);
    });

    it('is not told of it any more once they are back, on whichever platform', async () => {
      await approve(STALL_NEXT_DRAFT);
      const one = await streamer([16, 15]);
      await look(-0.5);
      expect(await fate(one)).toEqual(['waits']);
      await streamed(one, 0.1, 'cozy');
      expect(await send(one)).toEqual(['streamer_action']);
      expect(transport.sent).toEqual([]);
      // It is over again after twice the eight days that they usually leave.
      expect(await look(15)).toMatchObject({ stall: { queued: 0, blocked: 0 } });
      expect(await look(16)).toMatchObject({ stall: { queued: 1 } });
    });

    it('is told what is still so when its sales have changed by the time the email goes', async () => {
      await approve(STALL_NEXT_DRAFT);
      await approve(STALL_SOLD_DRAFT);
      const [sells, refunds] = [await streamer([16, 15]), await streamer([16, 15])];
      // A sale of another game, so that the next one is no milestone, which would stop the email.
      await sale(sells, 20, 'cozy');
      const refunded = await sale(refunds, 12);
      expect(await look(-0.5)).toMatchObject({ stall: { queued: 2 } });
      await sale(sells, 0.1);
      await seedTakenBack(db.sql, refunded, 'refund', at(-0.1));
      expect(await send(sells)).toEqual(['sent']);
      expect(transport.sent.map(({ subject }) => subject)).toEqual(['Next up: Cozy platformer?']);
      expect(await send(refunds)).not.toContain('sent');
      expect(transport.sent).toHaveLength(1);
      expect(alerts).toEqual([]);
    });

    it('is not told of it when nothing is left to say as the email goes', async () => {
      await approve(STALL_NEXT_DRAFT);
      const one = await streamer([16, 15]);
      await look();
      await db.sql`DELETE FROM streams WHERE creator_id = ${one.creatorId}`;
      const [outcome] = await send(one);
      expect(outcome).not.toBe('sent');
      expect(transport.sent).toEqual([]);
      expect(alerts).toEqual([]);
    });
  });

  describe('three streams without a sale', () => {
    it('get a look at their links and a tip, with a text to paste', async () => {
      const variant = await approve(pin);
      const one = await streamer([6, 4], 'ok');
      await streamed(one, 2, 'horror', 'missing');
      expect(await look()).toMatchObject({ noSale: { queued: 1, blocked: 0 } });
      expect(await mailTo(one)).toMatchObject([{ template: 'nudge.no_sale', variant }]);
      expect(await send(one)).toEqual(['sent']);
      const [sent] = transport.sent;
      expect(sent?.subject).toBe('We checked your links, and here’s a tip');
      expect(sent?.text).toContain('Your link worked on 2 of your last 3 streams and videos.');
      expect(sent?.text).toContain('A tip: pin your link in chat');
      expect(sent?.text).toContain(`Get Horror game for less with code ${one.code}.`);
      expect(sent?.text).toContain(`${ORIGIN}/games/horror?code=${one.code}&s=chat`);
      expect(alerts).toEqual([]);
      // Once, however many more there are.
      for (const days of [1, 0.5]) await streamed(one, days);
      expect(await look(20)).toMatchObject({ noSale: { queued: 0, blocked: 0 } });
    });

    it('take the tips in turn', async () => {
      const [first, second] = [await approve(pin), await approve(title)];
      const four = [];
      for (let i = 0; i < 4; i += 1) four.push(await streamer([6, 5, 4]));
      expect(await look()).toMatchObject({ noSale: { queued: 4 } });
      const used = [];
      for (const one of four) used.push((await mailTo(one))[0]?.variant);
      expect(used.sort()).toEqual([first, first, second, second].sort());
    });

    it('come before a series that stopped, which has its turn two weeks later', async () => {
      await approve(pin);
      await approve(STALL_NEXT_DRAFT);
      const one = await streamer([18, 17, 16]);
      expect(await look()).toMatchObject({
        ...{ noSale: { queued: 1, blocked: 0 }, stall: { queued: 0, blocked: 1 } },
      });
      expect(await send(one)).toEqual(['sent']);
      expect(await look(13)).toMatchObject({ stall: { queued: 0, blocked: 1 } });
      expect(await look(14.1)).toMatchObject({ stall: { queued: 1, blocked: 0 } });
      expect(await send(one, 14.1)).toEqual(['sent', 'sent']);
    });

    it('get none once there was a sale, even while it waits for their stream to end', async () => {
      await approve(pin);
      const one = await streamer([6, 5, 4]);
      await look(-0.5);
      await db.sql`
        INSERT INTO live_status (creator_id, platform, is_live, since)
        VALUES (${one.creatorId}, 'youtube', true, ${at(-0.4)})
      `;
      expect(await send(one)).toEqual(['waits']);
      await sale(one, 0.1);
      // Without the milestone of a first sale, which would stop the email as well.
      await db.sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM funnel_events WHERE subject_id = ${one.creatorId}`;
      });
      await db.sql`UPDATE live_status SET is_live = false WHERE creator_id = ${one.creatorId}`;
      expect(await send(one)).not.toContain('sent');
      expect(transport.sent).toEqual([]);
    });
  });

  it('are offered again when one was stopped before it went, and once a day at most', async () => {
    await approve(pin);
    await approve(STALL_NEXT_DRAFT);
    const both = [await streamer([6, 5, 4]), await streamer([16, 15])];
    const live = (on: boolean) => db.sql`
      INSERT INTO live_status (creator_id, platform, is_live, since)
      SELECT id, 'twitch', ${on}, ${NOW} FROM unnest(${both.map((one) => one.creatorId)}::uuid[]) id
      ON CONFLICT (creator_id, platform) DO UPDATE SET is_live = excluded.is_live
    `;
    const each = (fates: (one: Streamer) => Promise<string[]>) => Promise.all(both.map(fates));
    const [ONE, NONE] = [
      { queued: 1, blocked: 0 },
      { queued: 0, blocked: 0 },
    ];
    await live(true);
    expect(await look()).toMatchObject({ noSale: ONE, stall: ONE });
    expect(await each((one) => send(one))).toEqual([['waits'], ['waits']]);
    // While they are on they open their dashboard, which stops what waits for them.
    for (const { userId } of both) {
      const token = (n += 1).toString(16).padStart(64, '0');
      await db.sql`
        INSERT INTO sessions (token_hash, user_id, method, created_at, last_seen_at, idle_expires_at,
                              absolute_expires_at)
        VALUES (${token}, ${userId}, 'twitch', ${at(-1)}, ${at(HOUR)}, ${at(30)}, ${at(30)})
      `;
    }
    expect(await each((one) => send(one, 2 * HOUR))).toEqual([
      ['streamer_action'],
      ['streamer_action'],
    ]);
    // The job looks a second time on that day: it was offered then.
    const REPEATED = { queued: 0, blocked: 1 };
    expect(await look()).toMatchObject({ noSale: REPEATED, stall: REPEATED });
    await live(false);
    expect(await look(1)).toMatchObject({ noSale: ONE, stall: ONE });
    expect(await each((one) => send(one, 1))).toEqual([
      ['streamer_action', 'sent'],
      ['streamer_action', 'sent'],
    ]);
    expect(await look(2)).toMatchObject({ noSale: NONE, stall: NONE });
    expect(alerts).toEqual([]);
  });

  it('go out only in words that a founder has approved, for the step that they are about', async () => {
    const tip = await approve(pin);
    await approve(STALL_NEXT_DRAFT);
    const [one, two, three] = [
      ...[await streamer([6, 5, 4]), await streamer([6, 5, 4])],
      await streamer([16, 15]),
    ];
    if (!one || !two || !three) throw new Error('not made');
    expect(await look()).toMatchObject({ noSale: { queued: 2 }, stall: { queued: 1 } });
    // One that a founder retires was approved as it was chosen.
    await retireVariant(db.sql, tip, { founderId, reason: 'Another tip' });
    expect(await send(one)).toEqual(['sent']);
    // The database lets nobody do this: one is a draft again, and another email has a wording of these.
    const other = await approve(title);
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE message_variants SET status = 'draft', approved_by = NULL, approved_at = NULL
        WHERE id = ${tip}
      `;
      await tx`UPDATE messages SET variant_id = ${other} WHERE creator_id = ${three.creatorId}`;
    });
    expect(await send(two)).toEqual(['refused']);
    expect(await send(three)).toEqual(['refused']);
    expect(transport.sent).toHaveLength(1);
    expect(alerts.map(({ key }) => key)).toEqual([
      'message_refused:nudge.no_sale',
      'message_refused:nudge.series_stall',
    ]);
  });

  it('says how many it wrote to, and looks at the others when one cannot be looked at', async () => {
    await approve(pin);
    const both = [await streamer([6, 5, 4]), await streamer([6, 5, 4])];
    const queued = async () => (await Promise.all(both.map(mailTo))).flat();
    const lines: unknown[] = [];
    const log = {
      ...createLogger({ level: 'silent' }),
      info: (...line: unknown[]) => lines.push(line),
    };
    const failing: TransactionalQueue = {
      send: (...[, envelope]) => {
        jobs.push(envelope);
        return jobs.length === 1 ? Promise.reject(new Error('no queue')) : Promise.resolve('job');
      },
    };
    const job = nudgeTriggerJob({ sql, queue: failing, origin: ORIGIN, clock: () => NOW });
    const context = { requestId: 'req_daily', log } as unknown as JobContext;
    await expect(job.handler({}, context)).rejects.toThrow('a streamer could not be looked at');
    expect(lines).toEqual([
      [
        { noSale: { queued: 1, blocked: 0 }, stall: { queued: 0, blocked: 0 } },
        'looked for streamers to write to',
      ],
    ]);
    expect(await queued()).toHaveLength(1);
    // The one left out is asked about again at the next try.
    jobs = [{}, {}];
    await job.handler({}, context);
    expect(await queued()).toHaveLength(2);
  });
});
