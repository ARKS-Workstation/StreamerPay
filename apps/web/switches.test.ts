import {
  createSessionStore,
  createSwitchReader,
  issueConsoleInvite,
  migrate,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { consoleRoutes, type ConsoleDeps } from './lib/console';

const ORIGIN = 'https://streamerpay.example';
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };

describe('kill switches and the status banner in the console (plan 3.8, 14.2)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let founderId = '';
  let ownerCookie = '';
  let buyerCookie = '';
  let now = new Date('2027-09-01T09:00:00Z');

  const routes = () =>
    consoleRoutes((): ConsoleDeps => ({
      sql: app,
      sessions,
      limiter: allowAll,
      origin: ORIGIN,
      env: { TRUSTED_PROXY_HEADER: undefined },
      clock: () => now,
    }));
  const post = (path: string, body: unknown, cookie = ownerCookie) =>
    new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
  const setSwitch = (name: string, body: unknown, cookie = ownerCookie) =>
    routes().setSwitch(post(`/console/api/switches/${name}`, body, cookie), name);
  const setBanner = (body: unknown, cookie = ownerCookie) =>
    routes().setStatusBanner(post('/console/api/status-banner', body, cookie));

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app, { clock: () => now });
    ({ userId: founderId } = await issueConsoleInvite(db.sql, {
      email: 'owner@example.test',
      now,
    }));
    ownerCookie = `__Host-sp_session=${(await sessions.signIn({ userId: founderId, method: 'passkey' })).token}`;
    buyerCookie = `__Host-sp_session=${(await sessions.signIn({ userId: founderId, method: 'email_code' })).token}`;
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  it('answers 401 without a passkey session', async () => {
    for (const cookie of ['', buyerCookie]) {
      expect(
        (
          await routes().switches(
            new Request(`${ORIGIN}/console/api/switches`, { headers: { cookie } }),
          )
        ).status,
      ).toBe(401);
      expect((await setSwitch('lead_waves', { on: false, reason: 'x' }, cookie)).status).toBe(401);
      expect((await setBanner({ banner: null, reason: 'x' }, cookie)).status).toBe(401);
    }
  });

  it('pauses a feature with a reason, audited, and every reader sees it', async () => {
    const reader = createSwitchReader(app, { ttlMs: 0 });
    expect(await reader.isPaused('checkout:horror')).toBe(false);

    expect((await setSwitch('checkout:horror', { on: false })).status).toBe(400);
    expect((await setSwitch('checkout:horror', { on: false, reason: ' ' })).status).toBe(400);
    expect((await setSwitch('checkout:horror', { on: false, reason: 'a\u0000b' })).status).toBe(
      400,
    );
    expect((await setSwitch('checkout:horror', { on: 'no', reason: 'x' })).status).toBe(400);
    expect((await setSwitch('nothing_here', { on: false, reason: 'x' })).status).toBe(404);
    expect((await setSwitch('\u0000', { on: false, reason: 'x' })).status).toBe(404);
    expect((await setSwitch('checkout:horror', { on: false, reason: 'a\u0085b' })).status).toBe(
      400,
    );
    expect((await setSwitch('status_banner', { on: true, reason: 'x' })).status).toBe(404);

    now = new Date('2027-09-01T09:05:00Z');
    const paused = await setSwitch('checkout:horror', {
      on: false,
      reason: 'Refund bug in the horror build',
    });
    expect(paused.status).toBe(200);
    expect(await paused.json()).toEqual({
      name: 'checkout:horror',
      isOn: false,
      changedAt: '2027-09-01T09:05:00.000Z',
    });
    expect(await reader.isPaused('checkout:horror')).toBe(true);
    const [audit] = await db.sql<
      { actor: string; reason: string; before: unknown; after: unknown }[]
    >`
      SELECT actor, reason, before, after FROM audit_log WHERE entity = 'runtime_switch:checkout:horror'
    `;
    expect(audit).toEqual({
      actor: `founder:${founderId}`,
      reason: 'Refund bug in the horror build',
      before: { isOn: true },
      after: { isOn: false },
    });

    const list = await routes().switches(
      new Request(`${ORIGIN}/console/api/switches`, { headers: { cookie: ownerCookie } }),
    );
    const body = (await list.json()) as {
      switches: { name: string; isOn: boolean; changedBy: string | null }[];
      statusBanner: { shown: boolean };
    };
    expect(body.switches.find((s) => s.name === 'checkout:horror')).toMatchObject({
      isOn: false,
      changedBy: founderId,
    });
    expect(body.switches.map((s) => s.name)).not.toContain('status_banner');
    expect(body.statusBanner.shown).toBe(false);

    now = new Date('2027-09-01T09:30:00Z');
    expect(
      (await setSwitch('checkout:horror', { on: true, reason: 'Fixed in 1.0.3' })).status,
    ).toBe(200);
    expect(await reader.isPaused('checkout:horror')).toBe(false);
  });

  it('shows and hides the status banner, checking its text and link', async () => {
    const reader = createSwitchReader(app, { ttlMs: 0 });
    const banner = { message: 'Payouts are delayed a day.', level: 'info', link: '/help/payouts' };
    for (const bad of [
      { ...banner, link: '//evil.example' },
      { ...banner, link: 'javascript:alert(1)' },
      { ...banner, link: 'http://plain.example' },
      { ...banner, level: 'critical' },
      { ...banner, message: '' },
      { ...banner, message: 'x'.repeat(201) },
      // C1 control characters, as mis-decoded Windows-1252 text produces.
      { ...banner, message: 'Payouts are delayed\u0085 a day.' },
      { ...banner, link: '/help/\u009bpayouts' },
    ]) {
      expect((await setBanner({ banner: bad, reason: 'x' })).status).toBe(400);
    }
    now = new Date('2027-09-01T09:35:00Z');
    const shown = await setBanner({ banner, reason: 'Bank holiday' });
    expect(shown.status).toBe(200);
    expect(await shown.json()).toEqual({ statusBanner: banner });
    expect(await reader.statusBanner()).toEqual(banner);

    now = new Date('2027-09-01T09:40:00Z');
    const withoutLink = await setBanner({
      banner: { message: 'Back to normal soon.', level: 'warning' },
      reason: 'Update',
    });
    expect(await withoutLink.json()).toEqual({
      statusBanner: { message: 'Back to normal soon.', level: 'warning', link: null },
    });

    now = new Date('2027-09-01T09:45:00Z');
    expect(await (await setBanner({ banner: null, reason: 'Resolved' })).json()).toEqual({
      statusBanner: null,
    });
    expect(await reader.statusBanner()).toBeNull();
    const rows = await db.sql<{ reason: string }[]>`
      SELECT reason FROM audit_log WHERE entity = 'runtime_switch:status_banner' ORDER BY at
    `;
    expect(rows.map((r) => r.reason)).toEqual(['Bank holiday', 'Update', 'Resolved']);
  });
});
