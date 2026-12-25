import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closeAccount, deleteForBuyer, DeletionError, type DeletionCause } from './closing';
import { seedOrder, seedStreamer, type OrderToSeed } from './fixtures';
import { createSessionStore } from './sessions';
import { useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-06-01T12:00:00Z');

/** As the app role: what a founder does with the account of somebody who is no streamer (M2.32). */
describe('a founder deletes a buyer’s account (Buyer Terms 18.4 and 18.9, policy 22.2)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let founderId = '';

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const [founder] = await db.sql<{ id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES ('ada@us.test', 'ada@us.test') RETURNING id
      )
      INSERT INTO founders (user_id) SELECT id FROM person RETURNING user_id AS id
    `;
    founderId = founder?.id ?? '';
  });
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  const order = (wanted: OrderToSeed = {}) =>
    seedOrder(db.sql, { at: new Date(NOW.getTime() - 40 * 86_400_000), ...wanted });
  const remove = (userId: string, cause: DeletionCause = 'asked') =>
    deleteForBuyer(app, { userId, founderId, reason: 'They wrote to us', cause, now: NOW });
  /** Why it was refused, and the games it named. */
  const refusal = async (doing: Promise<unknown>) => {
    const error = await doing.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(DeletionError);
    const { code, titles } = error as DeletionError;
    return [code, ...titles];
  };
  const state = async (userId: string) => {
    const [row] = await db.sql`
      SELECT email, deleted_at AS at, ARRAY(
        SELECT status FROM entitlements WHERE user_id = users.id ORDER BY created_at, id
      ) AS copies FROM users WHERE id = ${userId}
    `;
    return row && { ...row };
  };
  const audited = (userId: string) => db.sql`
    SELECT actor, action, reason, before, after FROM audit_log WHERE entity = ${`user:${userId}`}
  `;

  it('does what they would have done themselves, and says in the log who did it and why', async () => {
    const { buyerUserId: userId } = await order({ status: 'refunded' });
    await order({ game: 'cozy', buyer: { userId }, status: 'dispute_lost' });
    const { token } = await createSessionStore(app, { clock: () => NOW }).signIn({
      ...{ userId, method: 'email_code' },
    });
    await remove(userId);
    expect(await state(userId)).toEqual({ email: null, at: NOW, copies: ['revoked', 'revoked'] });
    expect(token).toBeTruthy();
    expect((await db.sql`SELECT FROM sessions WHERE user_id = ${userId}`).count).toBe(0);
    expect([...(await audited(userId))]).toEqual([
      {
        ...{ actor: `founder:${founderId}`, action: 'account.delete', reason: 'They wrote to us' },
        ...{ before: null, after: { cause: 'asked' } },
      },
    ]);
    expect(await refusal(remove(userId))).toEqual(['not_found']);
    expect(await audited(userId)).toHaveLength(1);
  });

  it('takes no game for misuse that they paid for, unless it has ended or was refunded', async () => {
    const { buyerUserId: userId, entitlementId } = await order();
    const cozy = await order({ game: 'cozy', buyer: { userId }, status: 'disputed' });
    expect(await refusal(remove(userId, 'misuse'))).toEqual([
      ...['has_games', 'Cozy platformer', 'Horror game'],
    ]);
    expect(await state(userId)).toMatchObject({ at: null, copies: ['active', 'suspended'] });
    expect(await audited(userId)).toHaveLength(0);

    // Its licence ended by a case of its own, and the other game was refunded.
    const end = (id: string | null) => db.sql`
      UPDATE entitlements SET status = 'revoked', revoked_at = now() WHERE id = ${id}
    `;
    await end(entitlementId);
    expect(await refusal(remove(userId, 'misuse'))).toEqual(['has_games', 'Cozy platformer']);
    await end(cozy.entitlementId);
    await remove(userId, 'misuse');
    expect((await state(userId))?.at).toEqual(NOW);
    expect((await audited(userId))[0]).toMatchObject({ after: { cause: 'misuse' } });
  });

  it('takes everything along when they asked for it themselves', async () => {
    const { buyerUserId: userId } = await order();
    await remove(userId, 'asked');
    expect(await state(userId)).toMatchObject({ at: NOW, copies: ['revoked'] });
  });

  it('is not for a streamer, a founder, or an account that is not there', async () => {
    const maya = await seedStreamer(db.sql, 'not_here');
    expect(await refusal(remove(maya.userId))).toEqual(['creator']);
    expect(await refusal(remove(founderId))).toEqual(['founder']);
    expect(await refusal(remove(randomUUID()))).toEqual(['not_found']);
    expect(await refusal(remove('everybody'))).toEqual(['not_found']);
    expect(await state(maya.userId)).toMatchObject({ at: null });
  });

  it('happens once when two founders, or they themselves, do it at the same moment', async () => {
    const { buyerUserId: userId } = await order();
    const done = await Promise.allSettled([
      remove(userId),
      remove(userId),
      closeAccount(app, { userId, scope: 'account', now: NOW }),
    ]);
    const refused = done.filter(({ status }) => status === 'rejected');
    expect(refused.length).toBeGreaterThanOrEqual(1);
    for (const one of refused) {
      expect((one as PromiseRejectedResult).reason).toMatchObject({ code: 'not_found' });
    }
    expect((await audited(userId)).length).toBe(2 - refused.length);
    expect(await state(userId)).toMatchObject({ email: null, copies: ['revoked'] });
  });
});
