import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  applyResendEvent,
  migrate,
  pgBossPolicy,
  RESEND_EVENT_JOB,
  RESEND_EVENT_POLICY,
} from '@sp/db';
import { parseResendEvent, suppressionFromEvent, svixSignature } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startJobQueue, type JobQueue } from './queue';
import { resendWebhook } from './resend-webhook';
import { buildServer, type ApiServer } from './server';

const fixture = (name: string): string =>
  readFileSync(join(import.meta.dirname, '..', 'test-fixtures', 'resend', `${name}.json`), 'utf8');

const secret = `whsec_${randomBytes(24).toString('base64')}`;
const NOW = new Date('2027-10-01T09:00:10Z');
const nowSeconds = Math.floor(NOW.getTime() / 1000);

describe('POST /webhooks/resend (plan 3.3, 3.7)', () => {
  const db = useTestDatabase();
  let queue: JobQueue;
  let app: ApiServer;
  const queueErrors: unknown[] = [];

  beforeAll(async () => {
    await migrate(db.url);
    queue = await startJobQueue(
      db.url,
      [{ name: RESEND_EVENT_JOB, policy: pgBossPolicy(RESEND_EVENT_POLICY) }],
      { onError: (error) => queueErrors.push(error) },
    );
    app = buildServer({
      logLevel: 'silent',
      webhooks: resendWebhook({ sql: db.sql, queue, secret, clock: () => NOW }),
    });
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app?.close();
    await queue?.stop();
  });

  const deliver = (
    body: string,
    options: { id?: string; timestamp?: number; signWith?: string; signature?: string } = {},
  ) => {
    const id = options.id ?? `msg_${randomBytes(12).toString('hex')}`;
    const timestamp = options.timestamp ?? nowSeconds;
    const signature =
      options.signature ??
      svixSignature(options.signWith ?? secret, id, timestamp, Buffer.from(body));
    return app.inject({
      method: 'POST',
      url: '/webhooks/resend',
      payload: body,
      headers: {
        'content-type': 'application/json',
        'svix-id': id,
        'svix-timestamp': String(timestamp),
        'svix-signature': signature,
      },
    });
  };

  const jobsFor = (eventId: string) =>
    db.sql<{ data: { requestId: string; payload: { eventId: string } } }[]>`
      SELECT data FROM pgboss.job WHERE name = ${RESEND_EVENT_JOB} AND data->'payload'->>'eventId' = ${eventId}
    `;
  const apply = (eventId: string) =>
    applyResendEvent(db.sql, eventId, (payload) => {
      const event = parseResendEvent(payload);
      return event ? suppressionFromEvent(event) : null;
    });
  const suppression = async (email: string) =>
    (
      await db.sql<{ reason: string; source: string }[]>`
        SELECT reason, source FROM suppressions WHERE email_normalized = ${email}
      `
    )[0];

  it('stores a signed bounce once, queues its job, and the job suppresses the address', async () => {
    const id = 'msg_2bounceValidEvent001';
    const response = await deliver(fixture('email.bounced'), { id });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ received: true, stored: true });

    const [stored] = await db.sql<{ type: string; processed_at: Date | null }[]>`
      SELECT type, processed_at FROM provider_events WHERE provider = 'resend' AND event_id = ${id}
    `;
    expect(stored).toEqual({ type: 'email.bounced', processed_at: null });
    const jobs = await jobsFor(id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data.requestId).toBe(response.headers['x-request-id']);
    // The job carries the worker's retry policy, whoever created the queue.
    const [policy] = await db.sql<
      { retry_limit: number; retry_delay: number; retry_backoff: boolean }[]
    >`
      SELECT retry_limit, retry_delay, retry_backoff FROM pgboss.job
      WHERE name = ${RESEND_EVENT_JOB} AND data->'payload'->>'eventId' = ${id}
    `;
    expect(policy).toEqual({ retry_limit: 10, retry_delay: 10, retry_backoff: true });

    // And the priority it was queued with, as mail somebody waits for is (`queueMessage`).
    const envelope = { requestId: 'req_priority', payload: { eventId: 'priority' } };
    await db.sql.begin((tx) => queue.send(RESEND_EVENT_JOB, envelope, tx, 1));
    const [first] = await db.sql`SELECT data FROM pgboss.job ORDER BY priority DESC, created_on`;
    expect(first).toEqual({ data: envelope });

    expect(await apply(id)).toEqual({ status: 'applied', suppressed: ['gone.away@example.test'] });
    expect(await suppression('gone.away@example.test')).toEqual({
      reason: 'bounce',
      source: `resend:${id}`,
    });
    expect(await apply(id)).toEqual({ status: 'already_processed' });
  });

  it('answers 400 to a bad signature, and stores nothing', async () => {
    const body = fixture('email.complained');
    const cases = [
      deliver(body, { signWith: `whsec_${randomBytes(24).toString('base64')}` }),
      deliver(body, { signature: 'v1,AAAA' }),
      deliver(body, { signature: '' }),
      deliver(body.replace('quiet@example.test', 'someone.else@example.test'), {
        signature: svixSignature(secret, 'msg_tampered', nowSeconds, Buffer.from(body)),
        id: 'msg_tampered',
      }),
      deliver(body, { timestamp: nowSeconds - 301 }),
      deliver(body, { timestamp: nowSeconds + 301 }),
    ];
    for (const response of await Promise.all(cases)) {
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('invalid_signature');
    }
    const [count] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM provider_events WHERE type = 'email.complained'
    `;
    expect(count?.n).toBe(0);
    expect(await suppression('quiet@example.test')).toBeUndefined();
  });

  it('changes nothing on a replay of the same message', async () => {
    const id = 'msg_2complaintReplay0001';
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES ('quiet@example.test', 'unsubscribe', 'unsubscribe_link')
    `;
    const first = await deliver(fixture('email.complained'), { id });
    expect(first.json()).toEqual({ received: true, stored: true });
    // A complaint makes an unsubscribe stricter: receipts stop too.
    await apply(id);
    expect(await suppression('quiet@example.test')).toEqual({
      reason: 'complaint',
      source: `resend:${id}`,
    });

    // Resend retries with the same message ID (and a fresh signature): nothing is stored or queued.
    const replay = await deliver(fixture('email.complained'), { id, timestamp: nowSeconds + 60 });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ received: true, stored: false });
    expect(await jobsFor(id)).toHaveLength(1);
    expect(await apply(id)).toEqual({ status: 'already_processed' });
    expect(await suppression('quiet@example.test')).toEqual({
      reason: 'complaint',
      source: `resend:${id}`,
    });
  });

  it('keeps a transient bounce without suppressing, and drops events it does not act on', async () => {
    const transient = 'msg_2transientBounce0001';
    expect((await deliver(fixture('email.bounced.transient'), { id: transient })).json()).toEqual({
      received: true,
      stored: true,
    });
    expect(await apply(transient)).toEqual({ status: 'applied', suppressed: [] });
    expect(await suppression('full.mailbox@example.test')).toBeUndefined();

    const delivered = 'msg_2deliveredEvent00001';
    expect((await deliver(fixture('email.delivered'), { id: delivered })).json()).toEqual({
      received: true,
      stored: false,
    });
    expect(await jobsFor(delivered)).toHaveLength(0);
  });

  it('stores a signed event whose text holds a NUL or a lone surrogate (jsonb cannot)', async () => {
    const id = 'msg_2nulInBounceMessage01';
    const body = fixture('email.bounced').replace(
      "The recipient's email address does not exist.",
      'mailbox unavailable\\u0000 \\ud83d',
    );
    const response = await deliver(body, { id });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ received: true, stored: true });
    expect(await apply(id)).toEqual({ status: 'applied', suppressed: ['gone.away@example.test'] });
  });

  it('keeps serving when the database drops the queue connections', async () => {
    await db.sql`
      SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE application_name = 'streamerpay-api' AND pid <> pg_backend_pid()
    `;
    const started = Date.now();
    while (queueErrors.length === 0 && Date.now() - started < 5000) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(queueErrors.length).toBeGreaterThan(0);
    // The process is still here, and the next webhook is still stored and queued.
    const response = await deliver(fixture('email.complained'), { id: 'msg_2afterDroppedConn01' });
    expect(response.json()).toEqual({ received: true, stored: true });
  });

  it('refuses a signed body that is not a Resend event', async () => {
    expect((await deliver('not json')).statusCode).toBe(400);
    expect((await deliver('{"data":{}}')).statusCode).toBe(400);
    expect((await deliver('[]')).statusCode).toBe(400);
  });
});
