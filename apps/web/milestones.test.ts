import {
  createSessionStore,
  creatorMilestones,
  insertEntryGroup,
  migrate,
  type SessionStore,
} from '@sp/db';
import { seedOrder } from '@sp/db/fixtures';
import { SESSION_COOKIE_NAME } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { copyProblems } from '@sp/ui';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { milestoneCard, milestonesShownRoute, unlockRows } from './lib/milestones';

/** The card of a milestone and the Unlocks list (design 6.2, 7.2, 9.3), as the app's role. */
describe('what a creator unlocked', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  const NOW = new Date('2027-03-03T12:00:00Z');
  const dates = { locale: 'en-US', timeZone: 'UTC', now: NOW };
  let n = 0;
  let creatorId = '';
  let userId = '';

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
  beforeEach(async () => {
    n += 1;
    const email = `maya${n}@example.com`;
    const [creator] = await db.sql<{ id: string; userId: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
      )
      INSERT INTO creators (user_id, handle) SELECT id, ${`maya_${n}`} FROM person
      RETURNING id, user_id AS "userId"
    `;
    creatorId = creator?.id ?? '';
    userId = creator?.userId ?? '';
  });
  const reach = (event: string, day: number) => app`
    INSERT INTO funnel_events (subject_id, event, occurred_at, source)
    VALUES (${creatorId}, ${`creator.${event}`}, ${new Date(Date.UTC(2027, 1, day))}, 'test')
  `;
  const card = (hide: (cents: bigint) => bigint | null = (cents) => cents) =>
    milestoneCard(app, { creatorId, now: NOW, dates, hide });

  it('has no card while there is nothing new', async () => {
    expect(await card()).toBeNull();
    await reach('code_issued', 1);
    expect(await card()).toBeNull();
  });

  it('says of one what it is, in our words, and of several how many', async () => {
    await reach('link_live', 2);
    expect(await card()).toEqual({
      names: ['link_live'],
      title: 'Your link is live.',
      line: 'Someone came through it for the first time.',
      ...{ money: null, action: null },
    });
    await app`UPDATE creators SET invite_unlocked_at = ${NOW} WHERE id = ${creatorId}`;
    // In the order in which they came.
    expect(await card()).toEqual({
      names: ['link_live', 'invites'],
      title: '2 at once.',
      line: 'Your link is live. Invites unlocked.',
      ...{ money: null, action: { href: '/dashboard#unlocks', label: 'See your unlocks' } },
    });
  });

  it('pitches the invite as everywhere, and never says more than it knows of money', async () => {
    await app`UPDATE creators SET invite_unlocked_at = ${NOW} WHERE id = ${creatorId}`;
    const invites = await card();
    expect(invites?.line).toContain('we pay you 5% of that sale after sales tax and card fees');
    expect(invites?.action?.href).toBe('/dashboard/invite');
    expect(copyProblems(`${invites?.title} ${invites?.line}`)).toEqual([]);
    await app`UPDATE creators SET invite_unlocked_at = NULL WHERE id = ${creatorId}`;
    // The stage is there and the sale is not: refunded, or on hold.
    for (const [event, title, line] of [
      ['first_sale', 'First sale.', 'Someone bought a game with your code.'],
      ['first_sale_cleared', 'First sale cleared.', 'GG.'],
      ['first_payout_paid', 'Payout sent.', 'It’s on its way to your bank.'],
      [
        'proven_seller',
        'Proven seller.',
        'Your perks are open: early builds, and a place under “Live now”.',
      ],
    ] as const) {
      await reach(event, 3);
      expect(await card()).toMatchObject({ title, line, money: null });
      await db.sql`DELETE FROM funnel_events WHERE subject_id = ${creatorId}`.catch(() =>
        db.sql.begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`DELETE FROM funnel_events WHERE subject_id = ${creatorId}`;
        }),
      );
    }
  });

  it('takes an amount from the ledger, and says nothing of it in streamer-safe mode', async () => {
    const code = `MAYA${n}`;
    await db.sql`
      INSERT INTO creator_codes (code, creator_id, is_primary) VALUES (${code}, ${creatorId}, true)
    `;
    const { orderId } = await seedOrder(db.sql, { code, at: NOW, feeCents: 0n });
    const [order] = await db.sql<{ publisher: string; rest: string }[]>`
      SELECT g.publisher_id AS publisher, (o.n_cents - 762 - 127)::text AS rest
      FROM orders o JOIN games g ON g.id = o.game_id WHERE o.id = ${orderId}
    `;
    const availableAt = new Date('2027-03-17T12:00:00Z');
    await db.sql.begin((tx) =>
      insertEntryGroup(tx, {
        ...{ key: `sale:${orderId}`, kind: 'sale', orderId },
        lines: [
          {
            ...{ accountType: 'creator', accountId: creatorId, line: 'commission' },
            ...{ amountCents: 762n, availableAt },
          },
          { accountType: 'platform', line: 'platform_share', amountCents: 127n, availableAt },
          {
            ...{ accountType: 'publisher', accountId: order?.publisher ?? '' },
            ...{ line: 'publisher_share', amountCents: BigInt(order?.rest ?? '0'), availableAt },
          },
        ],
      }),
    );
    await reach('first_sale', 20);
    expect(await card()).toEqual({
      names: ['first_sale'],
      ...{ title: 'First sale.', line: 'is pending and clears on Mar 17.' },
      ...{ money: { cents: 762n }, action: null },
    });
    // The page hides it by the null, and the amount is nowhere in what the browser gets.
    expect((await card(() => null))?.money).toEqual({ cents: null });
  });

  it('lists every one with its day, the latest first', async () => {
    await reach('code_issued', 1);
    await reach('link_live', 5);
    const rows = unlockRows(await creatorMilestones(app, creatorId), { code: 'MAYA', dates });
    expect(rows).toEqual([
      { name: 'link_live', title: 'Your link is live', day: 'Feb 5' },
      { name: 'code', title: 'Your code, MAYA', day: 'Feb 1' },
    ]);
  });

  it('is told once that a card was on the screen, by the creator it is for', async () => {
    await reach('link_live', 5);
    const route = milestonesShownRoute(() => ({ sql: app, sessions, clock: () => NOW }));
    const { token } = await sessions.signIn({ userId, method: 'twitch', presentedToken: null });
    const post = async (body: unknown, cookie = `${SESSION_COOKIE_NAME}=${token}`) =>
      (
        await route(
          new Request('https://streamerpay.example/dashboard/milestones/shown', {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie },
            body: JSON.stringify(body),
          }),
        )
      ).status;
    expect(await post({ names: ['link_live'] }, '')).toBe(401);
    for (const body of [{}, { names: [] }, { names: ['a sale'] }, { names: ['invites'], x: 1 }]) {
      expect(await post(body)).toBe(400);
    }
    expect(await card()).not.toBeNull();
    expect(await post({ names: ['link_live'] })).toBe(204);
    expect(await post({ names: ['link_live'] })).toBe(204);
    expect(await card()).toBeNull();
  });
});
