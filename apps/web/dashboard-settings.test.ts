import {
  createSessionStore,
  creatorMail,
  DASHBOARD_DEFAULTS,
  dashboardSettings,
  migrate,
  type SessionStore,
} from '@sp/db';
import { SESSION_COOKIE_NAME } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { saveSettingRoute } from './lib/dashboard-settings';

/** Changing a dashboard setting (design 7.3, 8.1, 8.2) against a real database, as the app. */
describe('saving a dashboard setting', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  const NOW = new Date('2027-01-10T12:00:00Z');
  let n = 0;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app, { clock: () => NOW });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const save = saveSettingRoute(() => ({ sql: app, sessions, clock: () => NOW }));

  async function someone(kind: 'creator' | 'buyer'): Promise<{ id: string; cookie: string }> {
    n += 1;
    const email = `safe${n}@example.com`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const userId = user?.id ?? '';
    let id = '';
    if (kind === 'creator') {
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO creators (user_id, handle) VALUES (${userId}, ${`safe_${n}`}) RETURNING id
      `;
      id = row?.id ?? '';
    }
    const { token } = await sessions.signIn({ userId, method: 'twitch', presentedToken: null });
    return { id, cookie: `${SESSION_COOKIE_NAME}=${token}` };
  }

  const change = (cookie: string | null, body: unknown) =>
    save(
      new Request('https://streamerpay.example/dashboard/settings/save', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      }),
    );
  const refusal = async (response: Response) => {
    const { error } = (await response.json()) as { error: { code: string } };
    return [response.status, error.code];
  };

  it('is for a signed-in creator, and changes what it names and no more', async () => {
    const off = { setting: 'shortcuts', on: false };
    expect(await refusal(await change(null, off))).toEqual([401, 'signed_out']);
    const buyer = await someone('buyer');
    expect(await refusal(await change(buyer.cookie, off))).toEqual([401, 'signed_out']);

    const maya = await someone('creator');
    const saved = await change(maya.cookie, off);
    expect([saved.status, saved.headers.get('cache-control')]).toEqual([204, 'no-store']);
    expect(await dashboardSettings(app, maya.id)).toEqual({
      ...{ shortcuts: false, streamerSafe: false, streamerSafeAuto: true, callOffer: true },
    });
    // The offer of a call, once they have closed it (design 7.2).
    expect((await change(maya.cookie, { setting: 'callOffer', on: false })).status).toBe(204);
    expect(await dashboardSettings(app, maya.id)).toMatchObject({ callOffer: false });

    for (const body of [{}, { setting: 'tier', on: true }, { setting: 'shortcuts', on: 'yes' }]) {
      expect(await refusal(await change(maya.cookie, body))).toEqual([400, 'invalid_request']);
    }
  });

  it('keeps streamer-safe mode on while they are live, unless they are sure', async () => {
    const maya = await someone('creator');
    const safe = async (body: object) =>
      (await change(maya.cookie, { setting: 'streamerSafe', ...body })).status;
    expect(await safe({ on: true })).toBe(204);
    await db.sql`
      INSERT INTO live_status (creator_id, platform, is_live, since)
      VALUES (${maya.id}, 'twitch', true, ${NOW})
    `;
    const stopped = await change(maya.cookie, { setting: 'streamerSafe', on: false });
    expect(await refusal(stopped)).toEqual([409, 'live']);
    expect((await dashboardSettings(app, maya.id)).streamerSafe).toBe(true);
    // Turning it on needs no one to be sure, live or not; the other settings neither.
    expect(await safe({ on: true })).toBe(204);
    expect((await change(maya.cookie, { setting: 'streamerSafeAuto', on: false })).status).toBe(
      204,
    );

    expect(await safe({ on: false, sure: true })).toBe(204);
    expect((await dashboardSettings(app, maya.id)).streamerSafe).toBe(false);

    // Maybe live on YouTube needs the same, and says so.
    await safe({ on: true });
    await db.sql`UPDATE live_status SET is_live = false WHERE creator_id = ${maya.id}`;
    await db.sql`
      INSERT INTO live_status (creator_id, platform, is_live, since, maybe_live_until)
      VALUES (${maya.id}, 'youtube', false, ${NOW}, ${new Date(NOW.getTime() + 60_000)})
    `;
    const maybe = await change(maya.cookie, { setting: 'streamerSafe', on: false });
    expect(await refusal(maybe)).toEqual([409, 'maybe_live']);

    // Not live, it goes off at a press.
    await db.sql`DELETE FROM live_status WHERE creator_id = ${maya.id}`;
    expect(await safe({ on: false })).toBe(204);
  });

  it('turns kinds of email on and off, and pauses them for 30 days (T32)', async () => {
    const maya = await someone('creator');
    const set = async (setting: string, on: boolean) => {
      expect((await change(maya.cookie, { setting, on })).status).toBe(204);
      const { preferences, pausedUntil } = await creatorMail(app, maya.id, NOW);
      return { preferences, pausedUntil };
    };
    const none = { lead_mail: null, nudges: null, recaps: null };
    expect(await set('nudges', false)).toEqual({
      preferences: { ...none, nudges: false },
      pausedUntil: null,
    });
    expect(await set('mailPaused', true)).toEqual({
      preferences: { ...none, nudges: false },
      pausedUntil: new Date('2027-02-09T12:00:00Z'),
    });
    expect((await set('nudges', true)).pausedUntil).not.toBeNull();
    expect(await set('mailPaused', false)).toEqual({
      preferences: { ...none, nudges: true },
      pausedUntil: null,
    });
    // How the dashboard behaves is another matter.
    expect(await dashboardSettings(app, maya.id)).toEqual(DASHBOARD_DEFAULTS);
  });
});
