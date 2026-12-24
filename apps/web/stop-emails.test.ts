import {
  createSessionStore,
  issueConsoleInvite,
  migrate,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { stopEmailsRoute } from './lib/stop-emails';

const ORIGIN = 'https://streamerpay.example';
const NOW = new Date('2027-01-08T09:00:00Z');
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };

/** "Stop emails to an address" on the console (plan 3.7, 11.1), on a real database as the app. */
describe('the route that stops emails to an address', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let founderCookie = '';
  let buyerCookie = '';

  const stop = async (body: unknown, cookie = founderCookie) => {
    const response = await stopEmailsRoute(() => ({
      sql: app,
      sessions,
      limiter: allowAll,
      origin: ORIGIN,
      env: { TRUSTED_PROXY_HEADER: undefined },
      clock: () => NOW,
    }))(
      new Request(`${ORIGIN}/console/api/leads/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(body),
      }),
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    const json = (await response.json()) as { message?: string; error?: { code: string } };
    return [response.status, json.error?.code ?? json.message];
  };
  const stopped = (email: string) => stop({ email, reason: 'Asked by reply' });
  const audited = () => db.sql`
    SELECT entity, reason, a::text AS all FROM audit_log a WHERE action = 'email.stop'
    ORDER BY at, id
  `;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
    const { userId } = await issueConsoleInvite(db.sql, { email: 'owner@example.test', now: NOW });
    const cookie = async (id: string, method: 'passkey' | 'email_code') =>
      `__Host-sp_session=${(await sessions.signIn({ userId: id, method })).token}`;
    founderCookie = await cookie(userId, 'passkey');
    const [buyer] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('buyer@example.test', 'buyer@example.test')
      RETURNING id
    `;
    buyerCookie = await cookie(buyer?.id ?? '', 'email_code');
    await db.sql`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
      VALUES ('lead@example.test', 'lead@example.test', gen_random_uuid(), true, 'in_sequence')
    `;
    await db.sql`
      WITH person AS (
        INSERT INTO users (email, email_normalized)
        VALUES ('maya@example.test', 'maya@example.test') RETURNING id
      ), creator AS (
        INSERT INTO creators (user_id, handle) SELECT id, 'maya' FROM person RETURNING id
      )
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status, creator_id)
      SELECT 'maya.old@example.test', 'maya.old@example.test', gen_random_uuid(), true,
             'signed_up', id
      FROM creator
    `;
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source) VALUES
        ('bounced@example.test', 'bounce', 'resend:1'), ('spam@example.test', 'complaint', 'resend:2')
    `;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  it('is for founders only, with a passkey', async () => {
    const body = { email: 'lead@example.test', reason: 'Asked by reply' };
    for (const cookie of ['', buyerCookie]) {
      expect(await stop(body, cookie)).toEqual([401, 'unauthorized']);
    }
    expect(await audited()).toHaveLength(0);
  });

  it('says what happened, in words', async () => {
    expect(await stopped('Lead@Example.test')).toEqual([
      200,
      'Stopped. lead@example.test gets no more invitations, news, tips or recaps.',
    ]);
    expect(await stopped('lead@example.test')).toEqual([
      200,
      'lead@example.test was stopped already. Nothing changed.',
    ]);
    expect(await stopped('maya.old@example.test')).toEqual([
      200,
      'Stopped. maya.old@example.test gets no more invitations, news, tips or recaps. ' +
        'The other address we have for them is stopped too.',
    ]);
    // As likely a typing mistake as somebody new.
    expect(await stopped('laed@example.test')).toEqual([
      200,
      'laed@example.test is stopped, but we don’t know that address. Check the spelling.',
    ]);
    expect(await stopped('bounced@example.test')).toEqual([
      200,
      'Nothing goes to bounced@example.test at all, not even receipts: an email to it bounced.',
    ]);
    expect((await stopped('spam@example.test'))[1]).toMatch(/they reported one as spam\.$/);

    const entries = await audited();
    expect(entries.map(({ entity }) => String(entity).split(':')[0])).toEqual([
      'lead',
      'lead',
      'address',
      'address',
      'address',
    ]);
    // One reason each, and no address in a log that is kept for good.
    expect(entries.every(({ reason }) => reason === 'Asked by reply')).toBe(true);
    expect(entries.filter((entry) => String(entry.all).includes('@'))).toEqual([]);
  });

  it('refuses what is no address, an address in the reason, and a malformed request', async () => {
    const reason = 'Asked by reply';
    expect(await stop({ email: 'lead@example', reason })).toEqual([422, 'email']);
    expect(await stop({ email: 'new@example.test', reason: 'From new@example.test' })).toEqual([
      422,
      'reason',
    ]);
    for (const body of [{ email: 'new@example.test' }, { email: 5, reason }, { reason }, []]) {
      expect(await stop(body)).toEqual([400, 'invalid_request']);
    }
    expect(
      await db.sql`SELECT 1 FROM suppressions WHERE email_normalized = 'new@example.test'`,
    ).toHaveLength(0);
  });
});
