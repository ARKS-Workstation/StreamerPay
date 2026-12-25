import {
  closeAccount,
  createSessionStore,
  issueConsoleInvite,
  migrate,
  unsubscribeAddress,
  type FoundPerson,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import { seedOrder } from '@sp/db/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { creatorStatus, personKind, unblockedWords, unblockWords } from './chrome/person-copy';
import { personName, peopleRoutes } from './lib/people';

const ORIGIN = 'https://streamerpay.example';
const NOW = new Date('2027-01-08T09:00:00Z');
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };

interface Found {
  people: { id: string; email: string; name: string; what: string; since: string }[];
  more: boolean;
  address: { email: string; words: string; unblock: string | null } | null;
  message?: string;
  error?: { code: string; message: string };
}

/** Finding somebody, and letting their emails through again (plan 14.2 Messages), as the app. */
describe('the routes about a person', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let founderId = '';
  let founderCookie = '';
  let buyerCookie = '';

  const ask = async (what: 'find' | 'unblock', body: unknown, cookie = founderCookie) => {
    const routes = peopleRoutes(() => ({
      sql: app,
      sessions,
      limiter: allowAll,
      origin: ORIGIN,
      env: { TRUSTED_PROXY_HEADER: undefined },
      clock: () => NOW,
      dates: () => Promise.resolve({ locale: 'en-GB', timeZone: 'Europe/Stockholm' }),
    }));
    const response = await routes[what](
      new Request(`${ORIGIN}/console/api/people/${what}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(body),
      }),
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    return { status: response.status, body: (await response.json()) as Found };
  };
  const find = async (typed: string) => {
    const { status, body } = await ask('find', { find: typed });
    expect(status).toBe(200);
    return body;
  };
  const block = (address: string, reason: string) => db.sql`
    INSERT INTO suppressions (email_normalized, reason, source, created_at)
    VALUES (${address}, ${reason}, 'test', '2027-01-02T10:00:00Z')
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
    ({ userId: founderId } = await issueConsoleInvite(db.sql, {
      ...{ email: 'owner@example.test', now: NOW },
    }));
    const cookie = async (id: string, method: 'passkey' | 'email_code') =>
      `__Host-sp_session=${(await sessions.signIn({ userId: id, method })).token}`;
    founderCookie = await cookie(founderId, 'passkey');
    const account = async (email: string) => {
      const [user] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized, created_at)
        VALUES (${email}, ${email}, '2026-12-31T23:30:00Z') RETURNING id
      `;
      return user?.id ?? '';
    };
    buyerCookie = await cookie(await account('buyer@example.test'), 'email_code');
    const maya = await account('maya@example.test');
    // The database writes down when somebody signs up by its own clock.
    await db.sql`INSERT INTO creators (user_id, handle) VALUES (${maya}, 'mayaplays')`;
    await db.sql`UPDATE creators SET created_at = '2027-01-01T10:00:00Z'`;
    await db.sql`
      INSERT INTO leads (email, email_normalized, name, import_batch_id, mx_ok, created_at)
      VALUES ('jon@example.test', 'jon@example.test', 'Jon', gen_random_uuid(), true,
              '2026-12-30T10:00:00Z')
    `;
    await db.sql`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, created_at)
      SELECT 'crowd' || n || '@example.test', 'crowd' || n || '@example.test', gen_random_uuid(),
             true, '2026-12-01T10:00:00Z'::timestamptz + n * interval '1 minute'
      FROM generate_series(1, 21) n
    `;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  it('are for founders only, with a passkey', async () => {
    await block('hurt@example.test', 'bounce');
    for (const cookie of ['', buyerCookie]) {
      for (const [what, body] of [
        ['find', { find: 'maya' }],
        ['unblock', { email: 'hurt@example.test', reason: 'Mine' }],
      ] as const) {
        const { status, body: said } = await ask(what, body, cookie);
        expect(status).toBe(401);
        expect(said.error?.code).toBe('unauthorized');
        expect(JSON.stringify(said)).not.toContain('example.test');
      }
    }
    expect(
      await db.sql`SELECT reason FROM suppressions WHERE email_normalized = 'hurt@example.test'`,
    ).toEqual([{ reason: 'bounce' }]);
  });

  it('find anybody by what they are called here, in the reader’s own dates', async () => {
    expect(await find(' @MayaPlays ')).toMatchObject({
      people: [
        {
          ...{ email: 'maya@example.test', name: '@mayaplays', what: 'Creator' },
          since: '1 Jan 2027, 11:00',
        },
      ],
      more: false,
      address: null,
    });
    expect((await find('jon')).people).toMatchObject([{ name: 'Jon', what: 'Lead' }]);
    // Half past eleven at night in UTC is the next day in Stockholm.
    expect((await find('buyer@example.test')).people).toMatchObject([
      { name: '', what: 'Has an account', since: '1 Jan 2027, 00:30' },
    ]);
    expect(await find('nobody by this name')).toEqual({ people: [], more: false, address: null });
    const crowd = await find('crowd');
    expect(crowd.people).toHaveLength(20);
    expect(crowd.more).toBe(true);
    for (const body of [{}, { find: ' ' }, { find: 'a\u0000b' }, { find: 'x'.repeat(201) }]) {
      const { status, body: said } = await ask('find', body);
      expect(status).toBe(400);
      expect(said.error?.code).toBe('invalid_request');
    }
  });

  it('find a creator whose account is closed by the page name that stays', async () => {
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('rut@example.test', 'rut@example.test')
      RETURNING id
    `;
    const userId = user?.id ?? '';
    await db.sql`INSERT INTO creators (user_id, handle) VALUES (${userId}, 'rutplays')`;
    await closeAccount(app, { userId, scope: 'account', now: NOW });
    expect((await find('@rutplays')).people).toMatchObject([
      { email: '', name: '@rutplays', what: 'Creator, closed' },
    ]);
    expect((await find('rut@example.test')).people).toEqual([]);
  });

  it('say what still goes to an address that nobody has, and only then', async () => {
    await block('gone@example.test', 'bounce');
    const { people, address } = await find(' Gone@Example.test ');
    expect(people).toEqual([]);
    expect(address).toEqual({
      email: 'gone@example.test',
      words: 'Nothing, not even receipts: an email to it bounced.',
      unblock: unblockWords({ email: 'gone@example.test', stopped: 'bounce' }),
    });
    // They can turn the rest on again, and we cannot.
    await unsubscribeAddress(db.sql, 'left@example.test', { source: 'test', now: NOW });
    expect((await find('left@example.test')).address).toMatchObject({
      words: expect.stringMatching(/^They unsubscribed\. Only receipts/) as string,
      unblock: null,
    });
    // Nothing is known of this one, and somebody has the next: their page says it.
    expect((await find('stranger@example.test')).address).toBeNull();
    await block('jon@example.test', 'complaint');
    expect(await find('jon@example.test')).toMatchObject({
      people: [{ name: 'Jon' }],
      address: null,
    });
    // Part of an address is no address.
    expect((await find('gone@')).address).toBeNull();
  });

  it('let emails through again once, with who did it and why, and no address in the log', async () => {
    const unblock = (email: string, reason = 'They wrote from another address') =>
      ask('unblock', { email, reason });
    const first = await unblock(' GONE@example.test ');
    expect(first).toEqual({
      status: 200,
      body: {
        message: unblockedWords('gone@example.test', { because: 'bounce', unsubscribed: false }),
      },
    });
    expect((await unblock('gone@example.test')).body.message).toBe(
      'No block of ours was on gone@example.test. Nothing changed.',
    );
    expect((await unblock('left@example.test')).body.message).toBe(
      'No block of ours was on left@example.test. Nothing changed.',
    );
    const log = await db.sql<{ actor: string; reason: string }[]>`
      SELECT actor, reason, entity, before, after FROM audit_log WHERE action = 'email.unblock'
    `;
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      actor: `founder:${founderId}`,
      reason: 'They wrote from another address',
    });
    expect(JSON.stringify(log)).not.toContain('@');

    for (const [email, reason, code] of [
      ['no address', 'Mine', 'email'],
      ['hurt@example.test', 'It is hurt@example.test again', 'reason'],
    ] as const) {
      const { status, body } = await unblock(email, reason);
      expect(status).toBe(422);
      expect(body.error?.code).toBe(code);
    }
    expect((await ask('unblock', { email: 'hurt@example.test', reason: ' ' })).status).toBe(400);
    expect((await find('hurt@example.test')).address?.unblock).toContain('bounced');
  });
});

describe('deleting a buyer’s account for them, or for misuse', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let founderId = '';
  let founderCookie = '';
  let n = 0;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 3,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
    const owner = { email: 'owner@example.test', now: NOW };
    ({ userId: founderId } = await issueConsoleInvite(db.sql, owner));
    const { token } = await sessions.signIn({ userId: founderId, method: 'passkey' });
    founderCookie = `__Host-sp_session=${token}`;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  const buyer = async () => {
    n += 1;
    const email = `gone${n}@example.test`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    return user?.id ?? '';
  };
  const remove = async (userId: string, body: unknown, cookie = founderCookie) => {
    const routes = peopleRoutes(() => ({
      ...{ sql: app, sessions, limiter: allowAll, origin: ORIGIN, clock: () => NOW },
      env: { TRUSTED_PROXY_HEADER: undefined },
      dates: () => Promise.resolve({ locale: 'en-GB', timeZone: 'Europe/Stockholm' }),
    }));
    const response = await routes.remove(
      new Request(`${ORIGIN}/console/api/people/${userId}/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(body),
      }),
      userId,
    );
    const { error } = (await response.json()) as Found;
    return { status: response.status, code: error?.code, message: error?.message };
  };
  const gone = async (userId: string) => {
    const [row] =
      await db.sql`SELECT deleted_at IS NOT NULL AS gone FROM users WHERE id = ${userId}`;
    return row?.gone as boolean;
  };

  it('is for founders with a passkey, and takes a cause and a reason', async () => {
    const userId = await buyer();
    const { token } = await sessions.signIn({ userId, method: 'email_code' });
    const why = { cause: 'asked', reason: 'By email on Monday' };
    for (const cookie of ['', `__Host-sp_session=${token}`]) {
      expect(await remove(userId, why, cookie)).toMatchObject({ status: 401 });
    }
    for (const body of [{ cause: 'asked' }, { reason: 'x' }, { ...why, cause: 'bored' }, []]) {
      expect(await remove(userId, body)).toMatchObject({ status: 400 });
    }
    expect(await gone(userId)).toBe(false);
    expect(await remove(userId, why)).toEqual({ status: 200 });
    expect(await gone(userId)).toBe(true);
    const [entry] = await db.sql`
      SELECT actor, action, reason FROM audit_log WHERE entity = ${`user:${userId}`}
    `;
    expect(entry).toEqual({
      ...{ actor: `founder:${founderId}`, action: 'account.delete', reason: why.reason },
    });
  });

  it('names the games that somebody would lose for misuse, and changes nothing', async () => {
    const { buyerUserId } = await seedOrder(db.sql);
    await seedOrder(db.sql, { game: 'cozy', buyer: { userId: buyerUserId } });
    const refused = await remove(buyerUserId, { cause: 'misuse', reason: 'Sells copies' });
    expect(refused).toMatchObject({ status: 409, code: 'has_games' });
    expect(refused.message).toContain('Cozy platformer and Horror game');
    expect(await gone(buyerUserId)).toBe(false);
  });

  it('says why a streamer, a founder or nobody cannot be deleted here', async () => {
    const maya = await buyer();
    await db.sql`INSERT INTO creators (user_id, handle) VALUES (${maya}, 'stays_here')`;
    const asked = { cause: 'asked', reason: 'Mine' };
    expect(await remove(maya, asked)).toMatchObject({ status: 409, code: 'creator' });
    expect(await remove(founderId, asked)).toMatchObject({ status: 409, code: 'founder' });
    expect(await remove('nobody', asked)).toMatchObject({ status: 404, code: 'not_found' });
  });
});

describe('a person in words', () => {
  it('go by their handle, or the name they gave', () => {
    const name = (kind: FoundPerson['kind'], given: string | null) =>
      personName({ kind, name: given });
    expect(name('creator', 'mayaplays')).toBe('@mayaplays');
    expect(name('lead', 'Jon')).toBe('Jon');
    expect(name('signup', null)).toBe('');
    const kinds = (['creator', 'lead', 'signup', 'account'] as const).map((kind) =>
      personKind({ kind, closed: false }),
    );
    expect(kinds).toEqual(['Creator', 'Lead', 'Waits for a launch', 'Has an account']);
    expect(personKind({ kind: 'creator', closed: true })).toBe('Creator, closed');
    expect(personKind({ kind: 'account', closed: true })).toBe('Had an account');
    expect(creatorStatus({ handle: 'x', status: 'suspended', since: NOW })).toBe('suspended');
    expect(creatorStatus({ handle: 'x', status: 'toString', since: NOW })).toBe('toString');
  });

  it('are told what comes back when a block is lifted, and what to look at first', () => {
    const words = (stopped: 'bounce' | 'complaint' | 'manual') =>
      unblockWords({ email: 'maya@example.test', stopped }) ?? '';
    expect(unblockWords({ email: 'maya@example.test', stopped: null })).toBeNull();
    expect(unblockWords({ email: 'maya@example.test', stopped: 'unsubscribe' })).toBeNull();
    for (const stopped of ['bounce', 'complaint', 'manual'] as const) {
      expect(words(stopped)).toContain('maya@example.test');
      expect(words(stopped)).toMatch(/receipts/i);
    }
    // Resend stops mail to these by itself; a block of our own is ours alone.
    expect(words('bounce')).toContain('Resend keeps a list of its own');
    expect(words('complaint')).toContain('Resend keeps a list of its own');
    expect(words('manual')).not.toContain('Resend');
    expect(words('complaint')).toContain('They stay unsubscribed');
    expect(words('bounce')).toContain('is theirs');
    expect(unblockedWords('a@b.example', { because: 'complaint', unsubscribed: true })).toMatch(
      /^Emails go to a@b\.example again\. They stay unsubscribed.*Resend/,
    );
    expect(unblockedWords('a@b.example', { because: 'manual', unsubscribed: false })).toBe(
      'Emails go to a@b.example again.',
    );
  });
});
