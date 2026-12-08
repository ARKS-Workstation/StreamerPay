import { SESSION_POLICIES } from '@sp/config';
import { hashSessionToken, newSessionToken } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createSessionStore, pruneSessions, SessionUserError } from './sessions';
import { useMigratedDatabase } from './test-helpers';

const MINUTE = 60_000;
const DAY = 86_400_000;

describe('cookie sessions (plan 3.4 Auth)', () => {
  const db = useMigratedDatabase();
  // The store runs as the application role, so the column grants are part of what is tested.
  let app: postgres.Sql;
  let userCount = 0;

  beforeAll(() => {
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const newUser = async (): Promise<string> => {
    userCount += 1;
    const email = `session-${userCount}@example.test`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    return user?.id ?? '';
  };

  /** A store whose clock the test moves. */
  const storeAt = (start: string) => {
    let now = new Date(start);
    const store = createSessionStore(app, { clock: () => now });
    return {
      store,
      advance: (ms: number) => {
        now = new Date(now.getTime() + ms);
      },
    };
  };

  it('signs in with a fresh token, stores only its hash, and sizes the cookie to the absolute limit', async () => {
    const userId = await newUser();
    const { store } = storeAt('2027-03-01T09:00:00Z');
    const issued = await store.signIn({ userId, method: 'email_code' });
    expect(issued.maxAgeSeconds).toBe(SESSION_POLICIES.email_code.absoluteSeconds);
    expect(issued.session).toMatchObject({
      id: hashSessionToken(issued.token),
      userId,
      method: 'email_code',
      idleExpiresAt: new Date('2027-03-08T09:00:00Z'),
      absoluteExpiresAt: new Date('2027-03-31T09:00:00Z'),
    });
    const stored = await db.sql`SELECT * FROM sessions WHERE user_id = ${userId}`;
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain(issued.token);
    expect((await store.read(issued.token))?.userId).toBe(userId);
    expect(await store.read(newSessionToken())).toBeNull();
    expect(await store.read('not-a-token')).toBeNull();
    expect(await store.read(undefined)).toBeNull();
  });

  it('expires a session left idle, and slides the idle limit while it is used', async () => {
    const userId = await newUser();
    const { store, advance } = storeAt('2027-03-02T09:00:00Z');
    const { token } = await store.signIn({ userId, method: 'email_code' });

    advance(6 * DAY);
    const used = await store.read(token);
    expect(used?.idleExpiresAt).toEqual(new Date('2027-03-15T09:00:00Z'));
    // Within a minute of the last use nothing is written.
    advance(30_000);
    expect((await store.read(token))?.lastSeenAt).toEqual(new Date('2027-03-08T09:00:00Z'));

    // Seven days after that use, it has expired.
    advance(7 * DAY);
    expect(await store.read(token)).toBeNull();
    // Reading an expired session does not bring it back.
    advance(-2 * MINUTE);
    expect(await store.read(token)).not.toBeNull();
    advance(3 * MINUTE + 7 * DAY);
    expect(await store.read(token)).toBeNull();
  });

  it('ends a session at its absolute limit however busy it is', async () => {
    const userId = await newUser();
    const { store, advance } = storeAt('2027-03-03T09:00:00Z');
    const issued = await store.signIn({ userId, method: 'twitch' });
    for (let day = 1; day < 30; day += 1) {
      advance(DAY);
      const session = await store.read(issued.token);
      expect(session).not.toBeNull();
      expect(session?.idleExpiresAt.getTime()).toBeLessThanOrEqual(
        issued.session.absoluteExpiresAt.getTime(),
      );
    }
    advance(DAY - MINUTE);
    expect(await store.read(issued.token)).not.toBeNull();
    advance(MINUTE);
    expect(await store.read(issued.token)).toBeNull();
  });

  it('gives console (passkey) sessions the short limits', async () => {
    const userId = await newUser();
    const { store, advance } = storeAt('2027-03-04T09:00:00Z');
    const { token } = await store.signIn({ userId, method: 'passkey' });
    advance(SESSION_POLICIES.passkey.idleSeconds * 1000 - MINUTE);
    expect(await store.read(token)).not.toBeNull();
    advance(SESSION_POLICIES.passkey.idleSeconds * 1000);
    expect(await store.read(token)).toBeNull();
  });

  it('rotates on sign-in: the presented session is revoked and chained to the new one', async () => {
    const userId = await newUser();
    const { store } = storeAt('2027-03-05T09:00:00Z');
    const first = await store.signIn({ userId, method: 'email_code' });
    const second = await store.signIn({ userId, method: 'google', presentedToken: first.token });
    expect(second.token).not.toBe(first.token);
    expect(await store.read(first.token)).toBeNull();
    expect((await store.read(second.token))?.method).toBe('google');
    const [row] = await db.sql<{ rotated_from: string | null }[]>`
      SELECT rotated_from FROM sessions WHERE token_hash = ${second.session.id}
    `;
    expect(row?.rotated_from).toBe(first.session.id);

    // A token planted by someone else (session fixation) is revoked, not carried over.
    const attacker = await newUser();
    const planted = await store.signIn({ userId: attacker, method: 'email_code' });
    const victim = await store.signIn({
      userId,
      method: 'email_code',
      presentedToken: planted.token,
    });
    expect(await store.read(planted.token)).toBeNull();
    const [chain] = await db.sql<{ rotated_from: string | null }[]>`
      SELECT rotated_from FROM sessions WHERE token_hash = ${victim.session.id}
    `;
    expect(chain?.rotated_from).toBeNull();
    expect((await store.read(victim.token))?.userId).toBe(userId);
  });

  it('signs out one session or all of an account, and refuses deleted accounts', async () => {
    const userId = await newUser();
    const { store } = storeAt('2027-03-06T09:00:00Z');
    const a = await store.signIn({ userId, method: 'email_code' });
    const b = await store.signIn({ userId, method: 'email_code' });
    const c = await store.signIn({ userId, method: 'email_code' });
    expect(await store.revoke(a.token)).toBe(true);
    expect(await store.revoke(a.token)).toBe(false);
    expect(await store.read(a.token)).toBeNull();
    expect(await store.read(b.token)).not.toBeNull();
    expect(await store.revokeAllForUser(userId)).toBe(2);
    expect(await store.read(b.token)).toBeNull();
    expect(await store.read(c.token)).toBeNull();

    // An expired session is revoked too, but does not count as signed out.
    const other = await newUser();
    const { store: clocked, advance } = storeAt('2027-03-06T09:00:00Z');
    const stale = await clocked.signIn({ userId: other, method: 'passkey' });
    const staleToo = await clocked.signIn({ userId: other, method: 'passkey' });
    const fresh = await clocked.signIn({ userId: other, method: 'email_code' });
    advance(2 * DAY);
    expect(await clocked.revoke(stale.token)).toBe(false);
    expect(await clocked.revokeAllForUser(other)).toBe(1);
    expect(await clocked.read(fresh.token)).toBeNull();
    expect(await clocked.read(staleToo.token)).toBeNull();

    const gone = await newUser();
    const live = await store.signIn({ userId: gone, method: 'email_code' });
    await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${gone}`;
    expect(await store.read(live.token)).toBeNull();
    expect(await store.revoke(live.token)).toBe(false);
    // Deleting first and then signing out everywhere: every row is revoked, none counted live.
    const alsoGone = await newUser();
    const first = await store.signIn({ userId: alsoGone, method: 'email_code' });
    await store.signIn({ userId: alsoGone, method: 'email_code' });
    await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${alsoGone}`;
    expect(await store.revokeAllForUser(alsoGone)).toBe(0);
    const [unrevoked] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM sessions WHERE user_id = ${alsoGone} AND revoked_at IS NULL
    `;
    expect(unrevoked?.n).toBe(0);
    expect(await store.read(first.token)).toBeNull();
    await expect(store.signIn({ userId: gone, method: 'email_code' })).rejects.toBeInstanceOf(
      SessionUserError,
    );
  });

  it('lets the application record use and revoke, but never stretch or revive a session', async () => {
    const userId = await newUser();
    const { store } = storeAt('2027-03-07T09:00:00Z');
    const { session, token } = await store.signIn({ userId, method: 'email_code' });
    await expect(
      app`UPDATE sessions SET absolute_expires_at = absolute_expires_at + interval '1 year'
          WHERE token_hash = ${session.id}`,
    ).rejects.toThrow(/permission denied/);
    await expect(
      app`UPDATE sessions SET user_id = user_id WHERE token_hash = ${session.id}`,
    ).rejects.toThrow(/permission denied/);
    await expect(
      app`UPDATE sessions SET idle_expires_at = absolute_expires_at + interval '1 day'
          WHERE token_hash = ${session.id}`,
    ).rejects.toThrow(/check constraint/);
    await store.revoke(token);
    await expect(
      app`UPDATE sessions SET revoked_at = NULL WHERE token_hash = ${session.id}`,
    ).rejects.toThrow(/stays revoked/);
    await expect(
      app`UPDATE sessions SET last_seen_at = now() WHERE token_hash = ${session.id}`,
    ).rejects.toThrow(/stays revoked/);
  });

  it('deletes sessions 30 days after they ended, and keeps the rest', async () => {
    const userId = await newUser();
    const { store } = storeAt('2027-01-01T09:00:00Z');
    const idleOut = await store.signIn({ userId, method: 'email_code' });
    const revoked = await store.signIn({ userId, method: 'email_code' });
    await store.revoke(revoked.token);
    const later = createSessionStore(app, { clock: () => new Date('2027-02-10T09:00:00Z') });
    const live = await later.signIn({ userId, method: 'email_code' });

    // The revoked one ended on 1 January, idleOut on 8 January; the cutoff is 30 days back.
    expect(await pruneSessions(app, new Date('2027-02-06T09:00:00Z'))).toBeGreaterThanOrEqual(1);
    const left = await db.sql<{ token_hash: string }[]>`
      SELECT token_hash FROM sessions WHERE user_id = ${userId} ORDER BY token_hash
    `;
    expect(left.map((r) => r.token_hash)).toEqual([live.session.id, idleOut.session.id].sort());
    await pruneSessions(app, new Date('2027-02-08T09:00:01Z'));
    const after = await db.sql<{ token_hash: string }[]>`
      SELECT token_hash FROM sessions WHERE user_id = ${userId}
    `;
    expect(after.map((r) => r.token_hash)).toEqual([live.session.id]);
  });
});
