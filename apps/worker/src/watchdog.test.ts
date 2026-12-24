import { createAlerter, issueConsoleInvite, migrate, storeProviderEvent } from '@sp/db';
import {
  alertEmailNotifier,
  createMailer,
  memoryTransport,
  type MemoryTransport,
} from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import type { PgBoss } from 'pg-boss';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createBoss } from './queue';
import { runWatchdog } from './watchdog';

const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};

describe('the founder alerts watchdog (plan 3.8)', () => {
  const db = useTestDatabase();
  let boss: PgBoss;
  let app: postgres.Sql;
  let transport: MemoryTransport;
  let alerter: ReturnType<typeof createAlerter>;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      max: 3,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    boss = createBoss(db.url, { pgOptions: '-c role=sp_app' });
    await boss.start();
    for (const email of ['ada@example.test', 'bo@example.test']) {
      await issueConsoleInvite(db.sql, { email, now: new Date() });
    }
    transport = memoryTransport();
    const mailer = createMailer({
      transport,
      senders: {
        transactional: 'StreamerPay <alerts@mail.streamerpay.example>',
        lead: 'StreamerPay <hello@news.streamerpay.example>',
      },
      company,
      recipient: async () => ({ suppression: null, preferences: {} }),
    });
    alerter = createAlerter(
      app,
      alertEmailNotifier({
        mailer,
        company,
        recipients: async () => ['ada@example.test', 'bo@example.test'],
      }),
    );
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await boss.stop({ graceful: false });
    await app.end({ timeout: 5 });
  });

  const subjects = () => transport.sent.map((m) => `${m.to} ${m.subject}`);

  it('alerts for each condition once, and clears each when it is gone', async () => {
    // Nothing wrong yet (a high connection limit).
    expect(await runWatchdog(app, alerter, { maxConnections: 1000 })).toEqual({
      raised: [],
      cleared: [],
    });

    // A failed job.
    await boss.createQueue('wd-failing');
    const failedId = await boss.send('wd-failing', {});
    await db.sql`UPDATE pgboss.job SET state = 'failed', completed_on = now() WHERE id = ${failedId}`;
    // A job due 20 minutes ago that nothing has picked up.
    await boss.createQueue('wd-stalled');
    const stalledId = await boss.send('wd-stalled', {});
    await db.sql`UPDATE pgboss.job SET start_after = now() - interval '20 minutes' WHERE id = ${stalledId}`;
    // A Stripe event and a Twitch event unprocessed for 20 minutes.
    await db.sql`
      INSERT INTO stripe_events (event_id, type, payload, received_at)
      VALUES ('evt_wd_1', 'charge.refunded', '{}', now() - interval '20 minutes')
    `;
    await storeProviderEvent(app, {
      provider: 'twitch',
      eventId: 'twitch_wd_1',
      type: 'stream.online',
      payload: {},
      now: new Date(Date.now() - 20 * 60_000),
    });

    // And connections over 80% of a (here tiny) limit.
    const first = await runWatchdog(app, alerter, { maxConnections: 2 });
    expect(first.raised.sort()).toEqual([
      'db_connections',
      'events_unprocessed:stripe',
      'events_unprocessed:twitch',
      'job_failed:wd-failing',
      'queue_stalled:wd-stalled',
    ]);
    expect(transport.sent).toHaveLength(10);
    expect(subjects()).toContain('ada@example.test Alert: Job wd-failing failed');
    expect(subjects()).toContain(
      'bo@example.test Alert: stripe events unprocessed for over 15 minutes',
    );
    const email = transport.sent.find((m) => m.subject.includes('wd-stalled'));
    expect(email?.from).toBe('StreamerPay <alerts@mail.streamerpay.example>');
    expect(email?.text).toContain('waiting: 1');
    expect(email?.headers).toEqual({});

    // Still happening a minute later: no new emails.
    await runWatchdog(app, alerter, { maxConnections: 2 });
    expect(transport.sent).toHaveLength(10);

    // Fixed: the stalled job ran, the events were processed, connections are fine.
    await db.sql`UPDATE pgboss.job SET state = 'completed', completed_on = now() WHERE id = ${stalledId}`;
    await db.sql`UPDATE stripe_events SET processed_at = now() WHERE event_id = 'evt_wd_1'`;
    await app`UPDATE provider_events SET processed_at = now() WHERE event_id = 'twitch_wd_1'`;
    const fixed = await runWatchdog(app, alerter, { maxConnections: 1000 });
    expect(fixed.cleared.sort()).toEqual([
      'db_connections',
      'events_unprocessed:stripe',
      'events_unprocessed:twitch',
      'queue_stalled:wd-stalled',
    ]);
    // The failure is within the last 15 minutes, so that incident stays open.
    expect(fixed.raised).toEqual(['job_failed:wd-failing']);

    // Fifteen minutes on, the failure clears; a new failure is a new incident and a new email.
    await db.sql`UPDATE pgboss.job SET completed_on = now() - interval '16 minutes' WHERE id = ${failedId}`;
    expect((await runWatchdog(app, alerter, { maxConnections: 1000 })).cleared).toEqual([
      'job_failed:wd-failing',
    ]);
    const again = await boss.send('wd-failing', {});
    await db.sql`UPDATE pgboss.job SET state = 'failed', completed_on = now() WHERE id = ${again}`;
    await runWatchdog(app, alerter, { maxConnections: 1000 });
    expect(transport.sent.filter((m) => m.subject === 'Alert: Job wd-failing failed')).toHaveLength(
      4,
    );
    await db.sql`DELETE FROM pgboss.job WHERE id = ${again}`;
  });

  it('alerts for a newest release whose file is wrong, or that nobody checks (plan 8.4)', async () => {
    const run = () => runWatchdog(app, alerter, { maxConnections: 1000 });
    await run();
    let number = 0;
    const add = async (channel: string, minutesAgo: number, failure: string | null = null) => {
      number += 1;
      const [release] = await db.sql<{ id: string }[]>`
        INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
                              min_supported, size_bytes, sha256, object_key, manifest, signature,
                              key_id, created_at, hash_failure, hash_failed_at)
        SELECT id, 'windows', ${channel}, ${`1.${number}.0`}, ${number}, false, '1.0.0', 1,
               ${'ab'.repeat(32)}, 'builds/a.zip', '{}', 's', 'release-1',
               now() - ${`${minutesAgo} minutes`}::interval, ${failure}::text,
               CASE WHEN ${failure}::text IS NOT NULL THEN now() END
        FROM games WHERE slug = 'horror'
        RETURNING id
      `;
      return release?.id ?? '';
    };
    const subjects = () =>
      transport.sent.slice(sent).flatMap((m) => (m.to === 'ada@example.test' ? [m.subject] : []));
    const sent = transport.sent.length;

    const wrong = await add('stable', 1, 'different');
    const waiting = await add('playtest', 31);
    await add('early', 29);
    const { raised } = await run();
    expect(raised.sort()).toEqual([`release_mismatch:${wrong}`, `release_unchecked:${waiting}`]);
    expect(subjects().sort()).toEqual([
      'Alert: Release horror 1.1.0 (windows, stable) has another file than its manifest names',
      'Alert: Release horror 1.2.0 (windows, playtest) has not been checked for over 30 minutes',
    ]);

    // A check that ends well clears one, and a newer release the other, whatever its own file is.
    await db.sql`UPDATE releases SET hash_verified_at = now() WHERE id = ${waiting}`;
    const missing = await add('stable', 0, 'missing');
    const later = await run();
    expect(later.raised).toEqual([`release_mismatch:${missing}`]);
    expect(later.cleared.sort()).toEqual([
      `release_mismatch:${wrong}`,
      `release_unchecked:${waiting}`,
    ]);
    expect(subjects()).toContain('Alert: Release horror 1.4.0 (windows, stable) has no file');
  });
});
