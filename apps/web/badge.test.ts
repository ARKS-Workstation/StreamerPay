import { badgeSettings, createSessionStore, migrate, type SessionStore } from '@sp/db';
import { SESSION_COOKIE_NAME } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { saveBadgeRoute } from './lib/badge';

/** The badge's settings from the dashboard (plan 9.6, P15) against a real database, as the app. */
describe('saving the badge', () => {
  const db = useTestDatabase();
  const NOW = new Date('2027-03-01T10:00:00Z');
  let app: postgres.Sql;
  let sessions: SessionStore;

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
  afterAll(() => app.end({ timeout: 5 }));

  const save = saveBadgeRoute(() => ({ sql: app, sessions, clock: () => NOW }));
  const change = (cookie: string | null, body: unknown) =>
    save(
      new Request('https://streamerpay.example/dashboard/tools/badge/save', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      }),
    );
  const refusal = async (response: Response) => [
    response.status,
    ((await response.json()) as { error: { code: string } }).error.code,
  ];

  let made = 0;
  /** Somebody who is signed in: a creator with a dashboard, or one who has not agreed to the terms. */
  async function someone({ agreed = true } = {}) {
    const name = `badge_${(made += 1)}`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized)
      VALUES (${`${name}@example.com`}, ${`${name}@example.com`}) RETURNING id
    `;
    const userId = user?.id ?? '';
    const [creator] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${userId}, ${name}) RETURNING id
    `;
    const creatorId = creator?.id ?? '';
    await db.sql`
      INSERT INTO creator_codes (creator_id, code, is_primary)
      VALUES (${creatorId}, ${name.toUpperCase()}, true)
    `;
    if (agreed) {
      await db.sql`
        INSERT INTO terms_acceptances (user_id, document, version)
        VALUES (${userId}, 'creator', '1.0')
      `;
    }
    const { token } = await sessions.signIn({ userId, method: 'twitch', presentedToken: null });
    return { creatorId, cookie: `${SESSION_COOKIE_NAME}=${token}` };
  }

  it('is for a signed-in creator with a dashboard', async () => {
    const joining = await someone({ agreed: false });
    for (const cookie of [null, joining.cookie]) {
      expect(await refusal(await change(cookie, { enabled: false }))).toEqual([401, 'signed_out']);
    }
    expect(await db.sql`SELECT 1 FROM badge_settings`).toHaveLength(0);
  });

  it('changes what it names, in every way there is, and only for them', async () => {
    const [maya, tom] = [await someone(), await someone()];
    const saved = await change(maya.cookie, { size: 'S' });
    expect([saved.status, saved.headers.get('cache-control')]).toEqual([204, 'no-store']);
    await change(maya.cookie, { corner: 'bottom_right', opacity: 80 });
    await change(maya.cookie, { saleFlash: true, enabled: false });
    expect(await badgeSettings(app, maya.creatorId)).toEqual({
      ...{ enabled: false, corner: 'bottom_right', size: 'S', opacity: 80, saleFlash: true },
    });
    await change(maya.cookie, { corner: null });
    expect(await badgeSettings(app, maya.creatorId)).toMatchObject({ corner: null, size: 'S' });
    expect(await badgeSettings(app, tom.creatorId)).toMatchObject({ enabled: true, size: 'M' });
  });

  it('takes nothing that a badge cannot have', async () => {
    const maya = await someone();
    for (const bad of [
      ...[{}, null, [], { size: 'XL' }, { corner: 'top_center' }, { enabled: 'no' }],
      ...[{ opacity: 79 }, { opacity: 101 }, { opacity: 90.5 }, { size: 'S', text: 'BUY NOW' }],
    ]) {
      expect(await refusal(await change(maya.cookie, bad)), JSON.stringify(bad)).toEqual([
        400,
        'invalid_request',
      ]);
    }
    expect(await badgeSettings(app, maya.creatorId)).toMatchObject({ size: 'M', opacity: 90 });
  });
});
