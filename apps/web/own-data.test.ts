import { randomBytes, randomUUID } from 'node:crypto';

import type { SessionMethod } from '@sp/config';
import {
  agreeToTerms,
  createSessionStore,
  migrate,
  type BuyerExport,
  type CreatorExport,
  type SessionStore,
} from '@sp/db';
import { parseKeyring, SESSION_COOKIE_NAME } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  closeAccountRoute,
  deleteAccountRoute,
  exportAccountRoute,
  exportDataRoute,
  type Closed,
} from './lib/own-data';

/** The export and the end of an account (plan 9.4), on a real database as the app role. */
describe('somebody’s own data', () => {
  const db = useTestDatabase();
  const NOW = new Date('2027-01-10T12:00:00Z');
  const sealing = parseKeyring(
    `1:${randomBytes(32).toString('base64')}`,
    { min: 32, max: 32 },
    'SEALING_KEYS',
  );
  let app: postgres.Sql;
  let sessions: SessionStore;
  let n = 0;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 3,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app, { clock: () => NOW });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const deps = () => ({ sql: app, sessions, sealing: () => sealing, clock: () => NOW });
  const get = (cookie: string | null) =>
    exportDataRoute(deps)(
      new Request('https://streamerpay.example/dashboard/settings/export', {
        headers: cookie ? { cookie } : {},
      }),
    );
  const post = (cookie: string | null, body: unknown) =>
    closeAccountRoute(deps)(
      new Request('https://streamerpay.example/dashboard/settings/close', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      }),
    );
  const refusal = async (response: Response) => {
    const { error } = (await response.json()) as { error: { code: string } };
    return [response.status, error.code];
  };

  async function someone(kind: 'creator' | 'buyer' = 'creator') {
    n += 1;
    const handle = `leaves_${n}`;
    const email = `${handle}@example.com`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const userId = user?.id ?? '';
    if (kind === 'creator') {
      await db.sql`INSERT INTO creators (user_id, handle) VALUES (${userId}, ${handle})`;
      await agreeToTerms(app, { userId, document: 'creator', version: '1.0', now: NOW });
    }
    const signIn = async (method: SessionMethod = 'twitch') => {
      const { token } = await sessions.signIn({ userId, method, presentedToken: null });
      return `${SESSION_COOKIE_NAME}=${token}`;
    };
    return { userId, email, cookie: await signIn(), signIn };
  }
  const account = async (userId: string) => {
    const [row] = await db.sql<{ status: string | null; gone: boolean }[]>`
      SELECT c.status, u.deleted_at IS NOT NULL AS gone
      FROM users u LEFT JOIN creators c ON c.user_id = u.id WHERE u.id = ${userId}
    `;
    return row && { ...row };
  };

  it('is a file to download, which nothing keeps a copy of', async () => {
    const maya = await someone();
    const response = await get(maya.cookie);
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toEqual({
      'cache-control': 'no-store',
      'content-disposition': 'attachment; filename="streamerpay-data-2027-01-10.json"',
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
    });
    const data = (await response.json()) as CreatorExport & { exportedAt: string };
    expect(data.exportedAt).toBe('2027-01-10T12:00:00.000Z');
    expect(data.profile).toMatchObject({ email: maya.email, status: 'active' });
    expect(data.termsAccepted).toHaveLength(1);
  });

  it('sends whoever is signed out, or no streamer, to sign in', async () => {
    for (const cookie of [null, (await someone('buyer')).cookie]) {
      const response = await get(cookie);
      expect([response.status, response.headers.get('location')]).toEqual([303, '/join']);
      expect(await response.text()).toBe('');
    }
  });

  it('closes the account, signs them out everywhere, and says where to go', async () => {
    const maya = await someone();
    const elsewhere = await maya.signIn();
    const response = await post(maya.cookie, { close: 'account' });
    expect(response.status).toBe(200);
    expect((await response.json()) as Closed).toEqual({ next: '/goodbye' });
    expect(response.headers.get('set-cookie')).toMatch(
      new RegExp(`^${SESSION_COOKIE_NAME}=; .*Max-Age=0`),
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await account(maya.userId)).toEqual({ status: 'closed', gone: true });
    // Another browser of theirs, or a second press, finds nobody signed in.
    expect((await get(elsewhere)).status).toBe(303);
    for (const cookie of [elsewhere, maya.cookie]) {
      expect(await refusal(await post(cookie, { close: 'account' }))).toEqual([401, 'signed_out']);
    }
  });

  it('closes the creator side alone for somebody with a game of their own', async () => {
    const maya = await someone();
    await db.sql`
      INSERT INTO entitlements (user_id, game_id, kind)
      VALUES (${maya.userId}, (SELECT id FROM games WHERE slug = 'horror'), 'review')
    `;
    const response = await post(maya.cookie, { close: 'creator' });
    expect((await response.json()) as Closed).toEqual({ next: '/goodbye?closed=creator' });
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(await account(maya.userId)).toEqual({ status: null, gone: false });
    expect(await refusal(await post(maya.cookie, { close: 'creator' }))).toEqual([
      401,
      'signed_out',
    ]);
  });

  it('refuses what it does not know, and a founder’s account', async () => {
    expect(await refusal(await post(null, { close: 'account' }))).toEqual([401, 'signed_out']);
    const buyer = await someone('buyer');
    expect(await refusal(await post(buyer.cookie, { close: 'account' }))).toEqual([
      401,
      'signed_out',
    ]);
    const maya = await someone();
    for (const body of [{}, { close: 'everything' }, { close: true }, [randomUUID()]]) {
      expect(await refusal(await post(maya.cookie, body))).toEqual([400, 'invalid_request']);
    }
    await db.sql`INSERT INTO founders (user_id) VALUES (${maya.userId})`;
    const refused = await post(maya.cookie, { close: 'account' });
    expect(refused.headers.get('set-cookie')).toBeNull();
    expect(await refusal(refused)).toEqual([409, 'founder']);
    expect(await account(maya.userId)).toEqual({ status: 'active', gone: false });
    expect((await get(maya.cookie)).status).toBe(200);
  });

  it('is not for whoever came with the code of an email, and they close nothing', async () => {
    const maya = await someone();
    const byCode = await maya.signIn('email_code');
    const response = await get(byCode);
    expect([response.status, response.headers.get('location')]).toEqual([
      ...[303, '/join?signin=by_code'],
    ]);
    for (const close of ['account', 'creator']) {
      expect(await refusal(await post(byCode, { close }))).toEqual([401, 'signed_out']);
    }
    expect(await account(maya.userId)).toEqual({ status: 'active', gone: false });
  });

  describe('of somebody who bought a game (plan 14.1)', () => {
    const take = (cookie: string | null) =>
      exportAccountRoute(deps)(
        new Request('https://streamerpay.example/account/export', {
          headers: cookie ? { cookie } : {},
        }),
      );
    const remove = (cookie: string | null) =>
      deleteAccountRoute(deps)(
        new Request('https://streamerpay.example/account/delete', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
          body: '{}',
        }),
      );

    it('is a file too, for anybody who is signed in', async () => {
      const robin = await someone('buyer');
      const response = await take(robin.cookie);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-disposition')).toBe(
        'attachment; filename="streamerpay-data-2027-01-10.json"',
      );
      expect(response.headers.get('cache-control')).toBe('no-store');
      const data = (await response.json()) as BuyerExport & { exportedAt: string };
      expect(data).toMatchObject({
        exportedAt: '2027-01-10T12:00:00.000Z',
        account: { email: robin.email },
        orders: [],
      });
      // A streamer can have games as well. What is theirs as a streamer is in the dashboard's file.
      const maya = await someone();
      await db.sql`
        INSERT INTO oauth_identities (user_id, provider, provider_subject, scopes)
        VALUES (${maya.userId}, 'twitch', ${`of ${maya.userId}`}, '{}')
      `;
      const theirs = await take(await maya.signIn('email_code'));
      expect(theirs.status).toBe(200);
      const { account: known } = (await theirs.json()) as BuyerExport;
      expect(known).toMatchObject({ email: maya.email, signIns: [], termsAccepted: [] });
      const signedOut = await take(null);
      expect([signedOut.status, signedOut.headers.get('location')]).toEqual([303, '/account']);
    });

    it('goes with the account, and they are signed out everywhere', async () => {
      const robin = await someone('buyer');
      const elsewhere = await robin.signIn();
      const response = await remove(robin.cookie);
      expect((await response.json()) as Closed).toEqual({ next: '/goodbye?closed=buyer' });
      expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
      expect(await account(robin.userId)).toEqual({ status: null, gone: true });
      for (const cookie of [robin.cookie, elsewhere, null]) {
        expect(await refusal(await remove(cookie))).toEqual([401, 'signed_out']);
        expect((await take(cookie)).status).toBe(303);
      }
    });

    it('goes in the dashboard for a streamer, and here for one who never finished', async () => {
      const maya = await someone();
      await db.sql`
        INSERT INTO creator_codes (creator_id, code, is_primary)
        SELECT id, 'LEAVESHERE', true FROM creators WHERE user_id = ${maya.userId}
      `;
      // However they came: the code of an email opens no dashboard, and so it ends none.
      for (const cookie of [maya.cookie, await maya.signIn('email_code')]) {
        expect(await refusal(await remove(cookie))).toEqual([409, 'creator']);
      }
      expect(await account(maya.userId)).toEqual({ status: 'active', gone: false });
      const halfway = await someone('buyer');
      await db.sql`INSERT INTO creators (user_id, handle) VALUES (${halfway.userId}, 'half_way')`;
      expect((await remove(halfway.cookie)).status).toBe(200);
      expect(await account(halfway.userId)).toEqual({ status: 'closed', gone: true });
    });

    it('stays while the console opens with it', async () => {
      const ada = await someone('buyer');
      await db.sql`INSERT INTO founders (user_id) VALUES (${ada.userId})`;
      const refused = await remove(ada.cookie);
      expect(refused.headers.get('set-cookie')).toBeNull();
      expect(await refusal(refused)).toEqual([409, 'founder']);
      expect(await account(ada.userId)).toEqual({ status: null, gone: false });
    });
  });
});
