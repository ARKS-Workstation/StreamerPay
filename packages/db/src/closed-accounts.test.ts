import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closeAgain, closedAccounts } from './closed-accounts';
import { closeAccount, closeUnfinishedSignups } from './closing';
import { signInCreator, type PlatformSignIn } from './sign-in';
import { agreeToTerms } from './terms';
import { useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-03-03T09:00:00Z');
const day = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
const LONG_AGO = day(-4000);

/** Closing accounts again after a backup was restored (policy 20.3), as the application's role. */
describe('the accounts that were closed', () => {
  // The database that goes on, and the one that is restored from a time before the closings.
  const db = useMigratedDatabase();
  const restored = useMigratedDatabase();
  let app: postgres.Sql;
  let again: postgres.Sql;
  let n = 0;

  beforeAll(() => {
    [app, again] = [db, restored].map(({ url }) =>
      postgres(url, {
        max: 2,
        connection: { options: '-c role=sp_app' },
        onnotice: () => undefined,
      }),
    ) as [postgres.Sql, postgres.Sql];
  });
  afterAll(async () => {
    await Promise.all([app.end({ timeout: 5 }), again.end({ timeout: 5 })]);
  });

  interface Someone {
    userId: string;
    creatorId: string;
    who: PlatformSignIn;
  }
  /** A streamer who agreed to the terms, in both databases with the same numbers. */
  async function streamer({ agreed = true, game = false } = {}): Promise<Someone> {
    n += 1;
    const who: PlatformSignIn = {
      ...{ provider: 'twitch', subject: `tw_${n}`, email: `s${n}@stream.test`, scopes: [] },
      channel: {
        platform: 'twitch',
        platformChannelId: `tw_${n}`,
        displayName: `Streamer${n}`,
        name: `streamer${n}`,
      },
      ...{ lead: null, inviterId: null, signupsOpen: true, now: day(-200) },
    };
    const { userId, creatorId } = await signInCreator(app, who);
    await db.sql`UPDATE creators SET created_at = ${day(-200)} WHERE id = ${creatorId}`;
    if (agreed) {
      await agreeToTerms(app, { userId, document: 'creator', version: '1.0', now: day(-200) });
    }
    if (game) {
      await db.sql`
        INSERT INTO entitlements (user_id, game_id, kind)
        SELECT ${userId}, id, 'review' FROM games WHERE slug = 'horror'
      `;
    }
    await copy(['users', 'id'], userId);
    await copy(['creators', 'id'], creatorId);
    for (const table of ['terms_acceptances', 'oauth_identities', 'entitlements']) {
      await copy([table, 'user_id'], userId);
    }
    return { userId, creatorId, who };
  }
  /** Copies rows as a backup does: as they are. */
  async function copy([table, key]: [table: string, key: string], id: string) {
    const rows = await db.sql`SELECT * FROM ${db.sql(table)} WHERE ${db.sql(key)} = ${id}`;
    if (rows.length === 0) return;
    await restored.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`INSERT INTO ${tx(table)} ${tx([...rows])}`;
    });
  }
  async function buyer(): Promise<string> {
    const email = `${randomUUID()}@buyer.test`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    await copy(['users', 'id'], user?.id ?? '');
    return user?.id ?? '';
  }
  const listed = async (since = LONG_AGO) =>
    (await closedAccounts(app, since)).filter(({ open }) => !open).map(({ number }) => number);
  /** How somebody's account stands in the restored database. */
  const stands = async ({ userId, creatorId }: Pick<Someone, 'userId' | 'creatorId'>) => {
    const [row] = await restored.sql`
      SELECT (SELECT email IS NOT NULL AND deleted_at IS NULL FROM users WHERE id = ${userId}) AS account,
             (SELECT status FROM creators WHERE id = ${creatorId}) AS creator,
             (SELECT cause FROM creator_closures WHERE creator_id = ${creatorId}) AS cause
    `;
    return row;
  };

  it('are deleted accounts and closed streamers’ sides, once each, and nobody else', async () => {
    const open = await streamer();
    const whole = await streamer();
    const side = await streamer({ game: true });
    const bought = await buyer();
    await closeAccount(app, { userId: whole.userId, scope: 'account', now: day(-3) });
    await closeAccount(app, { userId: side.userId, scope: 'creator', now: day(-2) });
    await closeAccount(app, { userId: bought, scope: 'account', now: day(-1) });
    const numbers = await listed();
    for (const number of [whole.userId, whole.creatorId, side.creatorId, bought]) {
      expect(numbers.filter((one) => one === number)).toHaveLength(1);
    }
    for (const number of [open.userId, open.creatorId, side.userId]) {
      expect(numbers).not.toContain(number);
    }
    expect(await listed(day(-1))).toContain(bought);
    expect(await listed(day(-1))).not.toContain(whole.creatorId);

    // In the backup all of them are open. Each is closed as it was, and the open one is not.
    const result = await closeAgain(again, numbers, NOW);
    expect(result.closed.sort()).toEqual([whole.userId, side.creatorId, bought].sort());
    // Their streamer's side went with their account. The rest is a number that the closing made.
    expect(result.already).toEqual([whole.creatorId]);
    expect(result.unknown).toHaveLength(1);
    expect(await stands(whole)).toEqual({ account: false, creator: 'closed', cause: 'asked' });
    expect(await stands(side)).toEqual({ account: true, creator: 'closed', cause: 'asked' });
    expect(await stands(open)).toEqual({ account: true, creator: 'active', cause: null });
    const [gone] = await restored.sql`SELECT email, deleted_at FROM users WHERE id = ${bought}`;
    expect(gone).toEqual({ email: null, deleted_at: NOW });

    // Run again, it finds everything done.
    const twice = await closeAgain(again, numbers, NOW);
    expect(twice.closed).toEqual([]);
    expect(twice.already.sort()).toEqual([...result.closed, whole.creatorId].sort());
  });

  it('says of whoever came back that they are open, by both of their numbers', async () => {
    const { userId, creatorId, who } = await streamer();
    await closeAccount(app, { userId, scope: 'account', now: day(-3) });
    const back = await signInCreator(app, { ...who, now: day(-2) });
    expect(back.creatorId).toBe(creatorId);
    const states = (await closedAccounts(app, LONG_AGO)).filter(({ number }) =>
      [userId, creatorId].includes(number),
    );
    expect(states.map(({ open }) => open)).toEqual([true, true]);
    // Closed once more, they are in it once more.
    await closeAccount(app, { userId: back.userId, scope: 'account', now: day(-1) });
    expect(await listed()).toEqual(expect.arrayContaining([back.userId, creatorId]));
  });

  it('leaves out what the retention job closes by itself', async () => {
    const { userId, creatorId } = await streamer({ agreed: false });
    expect(await closeUnfinishedSignups(app, { before: day(-90), now: NOW, limit: 9 })).toBe(1);
    const numbers = await listed();
    expect(numbers).not.toContain(userId);
    expect(numbers).not.toContain(creatorId);
  });

  it('leaves a founder’s own account and an open case to a founder', async () => {
    const [founder, inCase] = [await streamer(), await streamer()];
    await restored.sql`INSERT INTO founders (user_id) VALUES (${founder.userId})`;
    await restored.sql`
      INSERT INTO account_cases (creator_id, opened_at, suspended_at, suspended_by, suspended_for,
                                 facts, looked_at)
      VALUES (${inCase.creatorId}, ${day(-9)}, ${day(-9)}, ${founder.userId}, 'fraud', 'Facts.', ${day(-9)})
    `;
    const numbers = [founder.userId, inCase.userId, inCase.creatorId];
    const result = await closeAgain(again, numbers, NOW);
    expect(result).toMatchObject({ closed: [], already: [], unknown: [] });
    expect(result.founders.sort()).toEqual([...numbers].sort());
    expect(await stands(inCase)).toMatchObject({ account: true, creator: 'active' });
  });
});
