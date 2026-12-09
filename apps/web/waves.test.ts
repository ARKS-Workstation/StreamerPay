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

import { waveRoutes } from './lib/waves';

const ORIGIN = 'https://streamerpay.example';
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };

/**
 * The console's wave routes (plan 11.2, P21, 14.2 Leads) on a real database as the app role: a
 * founder schedules a wave with a reason, the rules are reported in words, and a wave is paused
 * and resumed, each audited; anyone else is refused.
 */
describe('wave routes (plan 11.2, P21)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let founderCookie = '';
  let buyerCookie = '';
  const NOW = new Date('2027-01-04T09:00:00Z');
  const routes = () =>
    waveRoutes(() => ({
      sql: app,
      sessions,
      limiter: allowAll,
      origin: ORIGIN,
      env: { TRUSTED_PROXY_HEADER: undefined },
      clock: () => NOW,
    }));
  const post = (path: string, body: unknown, cookie = founderCookie) =>
    new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    });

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
    founderCookie = `__Host-sp_session=${(await sessions.signIn({ userId, method: 'passkey' })).token}`;
    const [buyer] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('buyer@example.test', 'buyer@example.test')
      RETURNING id
    `;
    buyerCookie = `__Host-sp_session=${(await sessions.signIn({ userId: buyer?.id ?? '', method: 'email_code' })).token}`;
    await db.sql`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, form_date)
      SELECT 'lead' || n || '@example.com', 'lead' || n || '@example.com',
             '01900000-0000-7000-8000-0000000000d1', true, '2026-11-12'
      FROM generate_series(1, 150) AS n
    `;
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  it('schedules a wave for a founder, audited, and says why it cannot when the rules say no', async () => {
    const tooSmall = await routes().schedule(
      post('/console/api/waves', {
        startsAt: '2027-01-05T09:00:00Z',
        size: 50,
        reason: 'First wave',
      }),
    );
    expect(tooSmall.status).toBe(422);
    expect(await tooSmall.json()).toMatchObject({
      error: { code: 'size', message: 'A wave takes 100 to 150 leads.' },
    });
    const response = await routes().schedule(
      post('/console/api/waves', {
        startsAt: '2027-01-05T10:00:00+01:00',
        size: 120,
        reason: 'First wave',
      }),
    );
    expect(response.status).toBe(200);
    const { id, leads, paused } = (await response.json()) as {
      id: string;
      leads: number;
      paused: boolean;
    };
    expect({ leads, paused }).toEqual({ leads: 120, paused: false });
    const [wave] = await db.sql<
      { starts_at: Date }[]
    >`SELECT starts_at FROM lead_waves WHERE id = ${id}`;
    expect(wave?.starts_at.toISOString()).toBe('2027-01-05T09:00:00.000Z');
    const [audit] = await db.sql<{ action: string; reason: string }[]>`
      SELECT action, reason FROM audit_log WHERE entity = ${`lead_wave:${id}`}
    `;
    expect(audit).toEqual({ action: 'lead_wave.schedule', reason: 'First wave' });
    const tooSoon = await routes().schedule(
      post('/console/api/waves', { startsAt: '2027-01-08T09:00:00Z', size: 30, reason: 'More' }),
    );
    expect(await tooSoon.json()).toMatchObject({
      error: {
        code: 'too_soon',
        message:
          'Waves are a week apart: the wave of Jan 5, 09:00 UTC is less than a week from that start. The nearest free start is Jan 12, 09:00 UTC.',
      },
    });
  });

  it('pauses and resumes a wave with a reason, and refuses what does not fit', async () => {
    const [wave] = await db.sql<{ id: string }[]>`SELECT id FROM lead_waves LIMIT 1`;
    const id = wave?.id ?? '';
    const paused = await routes().pause(
      post(`/console/api/waves/${id}/pause`, { reason: 'Checking the list' }),
      id,
    );
    expect(paused.status).toBe(200);
    expect(await paused.json()).toMatchObject({ id, paused: true });
    const again = await routes().pause(
      post(`/console/api/waves/${id}/pause`, { reason: 'Again' }),
      id,
    );
    expect(again.status).toBe(409);
    const resumed = await routes().resume(
      post(`/console/api/waves/${id}/resume`, { reason: 'Looks fine' }),
      id,
    );
    expect(await resumed.json()).toMatchObject({ id, paused: false });
    const missing = await routes().pause(
      post('/console/api/waves/nope/pause', { reason: 'No' }),
      'nope',
    );
    expect(missing.status).toBe(404);
    const noReason = await routes().pause(post(`/console/api/waves/${id}/pause`, {}), id);
    expect(noReason.status).toBe(400);
    const actions = await db.sql<{ action: string }[]>`
      SELECT action FROM audit_log WHERE entity = ${`lead_wave:${id}`} ORDER BY at, id
    `;
    expect(actions.map((a) => a.action)).toEqual([
      'lead_wave.schedule',
      'lead_wave.pause',
      'lead_wave.resume',
    ]);
  });

  it('unschedules a wave that has not started, audited, and its leads wait again', async () => {
    const [wave] = await db.sql<{ id: string }[]>`SELECT id FROM lead_waves LIMIT 1`;
    const id = wave?.id ?? '';
    const response = await routes().unschedule(
      post(`/console/api/waves/${id}/unschedule`, { reason: 'Wrong week' }),
      id,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id, leads: 0 });
    const again = await routes().unschedule(
      post(`/console/api/waves/${id}/unschedule`, { reason: 'Again' }),
      id,
    );
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: 'unscheduled' } });
    const [audit] = await db.sql<{ reason: string }[]>`
      SELECT reason FROM audit_log WHERE entity = ${`lead_wave:${id}`} AND action = 'lead_wave.unschedule'
    `;
    expect(audit?.reason).toBe('Wrong week');
  });

  it('refuses anyone but a founder signed in with a passkey', async () => {
    const [wave] = await db.sql<{ id: string }[]>`SELECT id FROM lead_waves LIMIT 1`;
    for (const cookie of [buyerCookie, '']) {
      const response = await routes().pause(
        post(`/console/api/waves/${wave?.id ?? ''}/pause`, { reason: 'Hi' }, cookie),
        wave?.id ?? '',
      );
      expect([401, 403]).toContain(response.status);
      const schedule = await routes().schedule(
        post(
          '/console/api/waves',
          { startsAt: '2027-02-01T09:00:00Z', size: 30, reason: 'Hi' },
          cookie,
        ),
      );
      expect([401, 403]).toContain(schedule.status);
    }
    expect(await db.sql`SELECT 1 FROM lead_waves WHERE paused_at IS NOT NULL`).toHaveLength(0);
  });
});
