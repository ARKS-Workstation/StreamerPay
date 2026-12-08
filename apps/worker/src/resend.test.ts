import { Writable } from 'node:stream';

import { migrate, storeProviderEvent } from '@sp/db';
import { createLogger } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import type { PgBoss } from 'pg-boss';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { enqueue, registerJobs } from './jobs';
import { createBoss } from './queue';
import { resendEventJob } from './resend';

describe('applying Resend events (plan 3.7)', () => {
  const db = useTestDatabase();
  let boss: PgBoss;
  let app: postgres.Sql;
  const log = createLogger(
    { level: 'silent' },
    new Writable({ write: (_chunk, _encoding, done) => done() }),
  );

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    boss = createBoss(db.url, { pgOptions: '-c role=sp_app' });
    await boss.start();
    await registerJobs(boss, [resendEventJob(app) as never], log, { pollingIntervalSeconds: 0.5 });
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await boss.stop({ graceful: false });
    await app.end({ timeout: 5 });
  });

  it('suppresses a complained address within seconds of the webhook', async () => {
    const eventId = 'msg_2workerComplaint0001';
    await storeProviderEvent(app, {
      provider: 'resend',
      eventId,
      type: 'email.complained',
      payload: {
        type: 'email.complained',
        created_at: '2027-10-01T09:20:05.000Z',
        data: { email_id: 'e1', to: ['Angry.Fan+news@GoogleMail.com'], subject: 'News' },
      },
      now: new Date(),
    });
    const queuedAt = Date.now();
    await enqueue(boss, resendEventJob(app), { eventId }, 'req_resend_webhook_01');

    let row: { reason: string; source: string } | undefined;
    while (!row && Date.now() - queuedAt < 15_000) {
      [row] = await db.sql<{ reason: string; source: string }[]>`
        SELECT reason, source FROM suppressions WHERE email_normalized = 'angryfan@gmail.com'
      `;
      if (!row) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(row).toEqual({ reason: 'complaint', source: `resend:${eventId}` });
    expect(Date.now() - queuedAt).toBeLessThan(10_000);
    const [event] = await db.sql<{ processed_at: Date | null }[]>`
      SELECT processed_at FROM provider_events WHERE event_id = ${eventId}
    `;
    expect(event?.processed_at).not.toBeNull();
  }, 30_000);
});
