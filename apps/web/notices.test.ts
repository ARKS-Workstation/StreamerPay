import { randomUUID } from 'node:crypto';

import {
  createSessionStore,
  creatorNotices,
  migrate,
  tellCreator,
  type SessionStore,
  type TransactionalQueue,
} from '@sp/db';
import { SESSION_COOKIE_NAME } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { noticesSeenRoute } from './lib/notices';

/** What the dashboard says of our notices once they are on the screen (Creator Terms 34.8). */
describe('noting that a creator saw our notices', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  const NOW = new Date('2027-03-03T12:00:00Z');
  const queue: TransactionalQueue = { send: () => Promise.resolve('job') };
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

  const route = noticesSeenRoute(() => ({ sql: app, sessions, clock: () => NOW }));
  const seen = async (cookie: string | null, body: unknown) => {
    const response = await route(
      new Request('https://streamerpay.example/dashboard/notices/seen', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      }),
    );
    const { error } = (await response.json().catch(() => ({}))) as { error?: { code: string } };
    return [response.status, error?.code ?? response.headers.get('cache-control')];
  };

  /** A signed-in creator with one notice. */
  async function told() {
    n += 1;
    const email = `told${n}@example.com`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const userId = user?.id ?? '';
    const [creator] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${userId}, ${`told_${n}`}) RETURNING id
    `;
    const creatorId = creator?.id ?? '';
    const { id: newest } = await app.begin((tx) =>
      tellCreator(tx, queue, {
        creatorId,
        notice: { kind: 'hold', subject: 'Your payouts are on hold', body: 'Since Mar 3, 2027.' },
        key: 'hold:1',
        requestId: 'req_told',
        now: NOW,
      }),
    );
    const { token } = await sessions.signIn({ userId, method: 'twitch', presentedToken: null });
    const times = async () => {
      const [notice] = await creatorNotices(app, creatorId, NOW);
      return [notice?.shownAt, notice?.readAt];
    };
    return { newest, cookie: `${SESSION_COOKIE_NAME}=${token}`, times };
  }

  it('marks a creator’s own notices, as shown and then as read', async () => {
    const maya = await told();
    expect(await seen(maya.cookie, { newest: maya.newest, read: false })).toEqual([
      204,
      'no-store',
    ]);
    expect(await maya.times()).toEqual([NOW, null]);
    expect(await seen(maya.cookie, { newest: maya.newest, read: true })).toEqual([204, 'no-store']);
    expect(await maya.times()).toEqual([NOW, NOW]);
  });

  it('marks nobody else’s, and nothing for whoever is signed out', async () => {
    const [maya, leo] = [await told(), await told()];
    // Told the same either way: it says nothing of a notice that is not theirs.
    expect(await seen(leo.cookie, { newest: maya.newest, read: true })).toEqual([204, 'no-store']);
    expect(await seen(null, { newest: maya.newest, read: true })).toEqual([401, 'signed_out']);
    expect(await maya.times()).toEqual([null, null]);
    expect(await leo.times()).toEqual([null, null]);
  });

  it('refuses what is not a notice’s ID and a yes or no', async () => {
    const maya = await told();
    for (const body of [null, {}, { newest: maya.newest }, { newest: 'all', read: true }]) {
      expect({ body, got: await seen(maya.cookie, body) }).toEqual({
        body,
        got: [400, 'invalid_request'],
      });
    }
    expect(await seen(maya.cookie, { newest: randomUUID(), read: true, more: 'x' })).toEqual([
      204,
      'no-store',
    ]);
    expect(await maya.times()).toEqual([null, null]);
  });
});
