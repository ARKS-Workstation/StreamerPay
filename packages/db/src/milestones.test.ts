import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { closeAccount } from './closing';
import { saveDashboardSetting } from './dashboard-settings';
import { seedOrder } from './fixtures';
import { placeHold, releaseHold } from './holds';
import { insertEntryGroup, type NewLedgerLine } from './ledger';
import {
  creatorMilestones,
  markMilestonesShown,
  milestoneMoney,
  type MilestoneName,
} from './milestones';
import { signInCreator, type PlatformSignIn } from './sign-in';
import { agreeToTerms } from './terms';
import { atOnce, payOut, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-03-03T09:00:00Z');
const day = (days: number) => new Date(NOW.getTime() + days * 86_400_000);

/** What a streamer has reached, as the app's role (plan 11.7; design 6.2, 7.2). */
describe('a streamer’s milestones', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let n = 0;
  let who: PlatformSignIn;
  let creatorId = '';
  let userId = '';

  beforeAll(() => {
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    n += 1;
    who = {
      ...{ provider: 'twitch', subject: `tw_${n}`, email: `maya${n}@stream.test`, scopes: [] },
      channel: {
        platform: 'twitch',
        platformChannelId: `tw_${n}`,
        displayName: `Maya${n}`,
        name: `maya${n}`,
      },
      ...{ lead: null, inviterId: null, signupsOpen: true, now: NOW },
    };
    ({ creatorId, userId } = await signInCreator(app, who));
    await agree(NOW);
  });
  const agree = (now: Date) =>
    agreeToTerms(app, { userId, document: 'creator', version: '1.0', now });
  const event = (name: string, at: Date) => app`
    INSERT INTO funnel_events (subject_id, event, occurred_at, source)
    VALUES (${creatorId}, ${name}, ${at}, 'test')
  `;
  const unlock = (at: Date) =>
    app`UPDATE creators SET invite_unlocked_at = ${at} WHERE id = ${creatorId}`;
  const reached = async () =>
    (await creatorMilestones(app, creatorId)).map(({ name, at, fresh }) => [name, at, fresh]);
  const fresh = async () =>
    (await creatorMilestones(app, creatorId)).filter((one) => one.fresh).map(({ name }) => name);

  it('begin with the code, which has no card', async () => {
    expect(await reached()).toEqual([['code', NOW, false]]);
  });

  it('are the stages that were recorded, and the invites, the latest first', async () => {
    await event('creator.link_live', day(1));
    await unlock(day(3));
    await event('creator.first_sale', day(2));
    await event('creator.first_sale_cleared', day(16));
    await event('creator.first_payout_paid', day(40));
    // Stages that are nobody's business but ours, and one that another streamer reached.
    await event('creator.activated', day(5));
    await app`
      INSERT INTO funnel_events (subject_id, event, occurred_at, source)
      VALUES (gen_random_uuid(), 'creator.first_sale', ${day(1)}, 'test')
    `;
    expect(await reached()).toEqual([
      ['first_payout', day(40), true],
      ['first_sale_cleared', day(16), true],
      ['invites', day(3), true],
      ['first_sale', day(2), true],
      ['link_live', day(1), true],
      ['code', NOW, false],
    ]);
  });

  it('count from the first time, and in their usual order when two came at once', async () => {
    await event('creator.code_issued', day(1));
    await event('creator.first_sale', day(2));
    await event('creator.link_live', day(2));
    expect(await reached()).toEqual([
      ['first_sale', day(2), true],
      ['link_live', day(2), true],
      ['code', NOW, false],
    ]);
  });

  it('have a card until it was seen, each of them for itself', async () => {
    await event('creator.link_live', day(1));
    await markMilestonesShown(app, creatorId, ['link_live', 'link_live'], day(1));
    expect(await fresh()).toEqual([]);
    await unlock(day(2));
    await event('creator.first_sale', day(0.5));
    // It happened before the last card was seen, and nobody has seen its own.
    expect(await fresh()).toEqual(['invites', 'first_sale']);
    await markMilestonesShown(app, creatorId, ['invites'], day(2));
    expect(await fresh()).toEqual(['first_sale']);
    await markMilestonesShown(app, creatorId, ['first_sale'], day(2));
    expect(await fresh()).toEqual([]);
    // All of them stay in the list.
    expect(await reached()).toHaveLength(4);
  });

  it('forget neither the other cards nor the settings when two tabs show one at once', async () => {
    await saveDashboardSetting(app, creatorId, 'shortcuts', false, NOW);
    for (const name of ['creator.link_live', 'creator.first_sale']) await event(name, day(1));
    const show = (name: MilestoneName) => () => markMilestonesShown(app, creatorId, [name], day(1));
    await atOnce(
      db.sql,
      (tx) => tx`SELECT 1 FROM dashboard_settings WHERE creator_id = ${creatorId} FOR UPDATE`,
      [show('link_live'), show('first_sale')],
    );
    expect(await fresh()).toEqual([]);
    const [row] = await db.sql`
      SELECT shortcuts, milestones_shown FROM dashboard_settings WHERE creator_id = ${creatorId}
    `;
    expect(row).toEqual({ shortcuts: false, milestones_shown: ['first_sale', 'link_live'] });
  });

  it('have no card while the account is suspended, and have it after that', async () => {
    await event('creator.link_live', day(1));
    await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`;
    expect(await fresh()).toEqual([]);
    // A streamer who paused has reached it all the same.
    for (const status of ['active', 'paused']) {
      await db.sql`UPDATE creators SET status = ${status} WHERE id = ${creatorId}`;
      expect(await fresh()).toEqual(['link_live']);
    }
  });

  it('are no news to somebody who comes back to an account that they had closed', async () => {
    await event('creator.link_live', day(1));
    await markMilestonesShown(app, creatorId, ['link_live'], day(1));
    await closeAccount(app, { userId, scope: 'account', now: day(2) });
    ({ userId } = await signInCreator(app, { ...who, now: day(3) }));
    await agree(day(3));
    expect(await reached()).toEqual([
      ['link_live', day(1), false],
      ['code', NOW, false],
    ]);
    await unlock(day(4));
    expect(await fresh()).toEqual(['invites']);
  });

  describe('say what they came to', () => {
    const AT = day(20);
    const money = (name: MilestoneName, now = AT) => milestoneMoney(app, { creatorId, name, now });

    /** A sale of theirs, posted as the payment handler does; it clears 14 days after its day. */
    async function sale(on: number, cents = 762n) {
      const [code] = await db.sql<{ code: string }[]>`
        SELECT code FROM creator_codes WHERE creator_id = ${creatorId}
      `;
      const order = await seedOrder(db.sql, { code: code?.code ?? '', at: day(on), feeCents: 0n });
      const [amounts] = await db.sql<{ n: string; publisher: string }[]>`
        SELECT o.n_cents::text AS n, g.publisher_id AS publisher
        FROM orders o JOIN games g ON g.id = o.game_id WHERE o.id = ${order.orderId}
      `;
      const line = (rest: Pick<NewLedgerLine, 'accountType' | 'line' | 'amountCents'>) => ({
        ...rest,
        availableAt: day(on + 14),
      });
      const { entries } = await db.sql.begin((tx) =>
        insertEntryGroup(tx, {
          ...{ key: `sale:${order.orderId}`, kind: 'sale', orderId: order.orderId },
          lines: [
            {
              ...line({ accountType: 'creator', line: 'commission', amountCents: cents }),
              accountId: creatorId,
            },
            line({ accountType: 'platform', line: 'platform_share', amountCents: 5n }),
            {
              ...line({
                ...{ accountType: 'publisher', line: 'publisher_share' },
                amountCents: BigInt(amounts?.n ?? '0') - cents - 5n,
              }),
              accountId: amounts?.publisher ?? '',
            },
          ],
        }),
      );
      return { orderId: order.orderId, lines: entries };
    }
    type Sale = Awaited<ReturnType<typeof sale>>;
    /** Gives a sale back in full, which takes every line of it back (plan 5.5). */
    const refund = ({ orderId, lines }: Pick<Sale, 'orderId' | 'lines'>, on: number) =>
      db.sql.begin((tx) =>
        insertEntryGroup(tx, {
          ...{ key: `refund:${orderId}`, kind: 'refund', orderId },
          lines: lines.map((standing) => ({
            ...{ accountType: standing.accountType, line: 'reversal' },
            ...(standing.accountId ? { accountId: standing.accountId } : {}),
            ...{ amountCents: -standing.amountCents, reversesEntryId: standing.id },
            availableAt: new Date(Math.max(day(on).getTime(), standing.availableAt.getTime())),
          })),
        }),
      );

    /** The launch boost of a cleared sale (plan 5.3); the streamer's line of it. */
    const boosted = (orderId: string, on: number) =>
      db.sql.begin(async (tx) => {
        const [order] = await tx<{ publisher: string }[]>`
          SELECT g.publisher_id AS publisher FROM orders o JOIN games g ON g.id = o.game_id
          WHERE o.id = ${orderId}
        `;
        const cents = { amountCents: 508n, availableAt: day(on) };
        const { groupId, entries } = await insertEntryGroup(tx, {
          ...{ key: `boost:${orderId}`, kind: 'boost', orderId },
          lines: [
            { accountType: 'creator', accountId: creatorId, line: 'boost', ...cents },
            {
              ...{ accountType: 'publisher', accountId: order?.publisher ?? '' },
              ...{ line: 'publisher_share', ...cents, amountCents: -508n },
            },
          ],
        });
        await tx`
          INSERT INTO creator_boosts (creator_id, slot, order_id, entry_group_id)
          VALUES (${creatorId}, 1, ${orderId}, ${groupId})
        `;
        return entries;
      });

    it('of a first sale: the commission and the day it clears, while it is pending', async () => {
      expect(await money('first_sale')).toBeNull();
      const first = await sale(10);
      await sale(12, 500n);
      expect(await money('first_sale')).toEqual({ cents: 762n, clearsAt: day(24) });
      // It is theirs by then, so "is pending" would be wrong.
      expect(await money('first_sale', day(25))).toBeNull();
      // Given back, it comes to nothing, and the second sale does not become the first.
      await refund(first, 11);
      expect(await money('first_sale')).toBeNull();
    });

    it('of the first sale that cleared: with its boost, wherever the money is by now', async () => {
      const refunded = await sale(1);
      await refund(refunded, 2);
      const first = await sale(3);
      await sale(4, 500n);
      expect(await money('first_sale_cleared', day(16))).toBeNull();
      expect(await money('first_sale_cleared')).toEqual({ cents: 762n, clearsAt: null });
      const boost = await boosted(first.orderId, 17);
      expect(await money('first_sale_cleared')).toEqual({ cents: 1270n, clearsAt: null });
      // On hold it is not theirs yet; the next one is.
      const hold = { reason: 'fraud_review', actor: 'founder:test', now: AT } as const;
      await db.sql.begin((tx) => placeHold(tx, { orderId: first.orderId }, hold));
      expect(await money('first_sale_cleared')).toEqual({ cents: 500n, clearsAt: null });
      await db.sql.begin((tx) => releaseHold(tx, { orderId: first.orderId }, hold));
      await payOut(db.sql, creatorId, [first.lines[0]?.id ?? '', boost[0]?.id ?? '']);
      expect(await money('first_sale_cleared')).toEqual({ cents: 1270n, clearsAt: null });
      // Lost to the buyer's bank after that, it is not theirs any more.
      await refund({ orderId: first.orderId, lines: [...first.lines, ...boost] }, 20);
      expect(await money('first_sale_cleared')).toEqual({ cents: 500n, clearsAt: null });
    });

    it('of a first payout: what was sent, once it was', async () => {
      const { lines } = await sale(1);
      const second = await sale(2, 500n);
      await payOut(db.sql, creatorId, [lines[0]?.id ?? ''], { to: 'exported' });
      expect(await money('first_payout')).toBeNull();
      await payOut(db.sql, creatorId, [second.lines[0]?.id ?? '']);
      expect(await money('first_payout')).toEqual({ cents: 500n, clearsAt: null });
      const third = await sale(3, 300n);
      await payOut(db.sql, creatorId, [third.lines[0]?.id ?? '']);
      expect(await money('first_payout')).toEqual({ cents: 500n, clearsAt: null });
    });

    it('and nothing of the others', async () => {
      await sale(1);
      for (const name of ['code', 'link_live', 'invites'] as const) {
        expect(await money(name)).toBeNull();
      }
    });
  });
});
