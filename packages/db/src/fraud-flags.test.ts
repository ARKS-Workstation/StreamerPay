import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { TYPED_FAR } from '@sp/config';
import type { NoticeText } from '@sp/domain';
import fc from 'fast-check';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { balances } from './balances';
import { clearSales, releaseRiskySales } from './clearing';
import type { OrderToSeed, SeededOrder, SeededStreamer } from './fixtures';
import { flagDetail } from './flag-decisions';
import {
  clearFlags,
  flagOwnPurchases,
  flagTypedCodes,
  followFlags,
  forgetLiveMarks,
} from './fraud-flags';
import { getCreator } from './creators';
import { decideQueueItem, openQueueItem, openQueueItems } from './founder-queue';
import { payoutHolds, placeHold } from './holds';
import type { TransactionalQueue } from './messages';
import { MIGRATIONS_DIR } from './migrate';
import { creatorNotices } from './notices';
import { foundOwnPurchase } from './own-purchases';
import { creditSales, holdSales, releaseSales, takeSalesBack } from './sale-corrections';
import { saleRows } from './shown-money';
import { seedCreator } from './test-helpers';
import { useSales } from './test-sales';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The signs of fraud that go to a founder (plan 13, P28, T56; Creator Terms 27.1). */
describe('fraud flags', () => {
  const sales = useSales();
  const queue: TransactionalQueue = { send: async () => 'job' };
  let founderId = '';
  let maya: SeededStreamer;
  let codeId = '';

  beforeAll(async () => {
    ({ userId: founderId } = await seedCreator(sales.sql, 'ada'));
    await sales.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });
  beforeEach(async () => {
    sales.later(200);
    maya = await sales.streamer();
    const [code] = await sales.sql<{ id: string }[]>`
      UPDATE creator_codes SET created_at = ${new Date(sales.now.getTime() - 100 * DAY)}
      WHERE creator_id = ${maya.creatorId} RETURNING id
    `;
    codeId = code?.id ?? '';
  });

  const at = (ms: number) => new Date(sales.now.getTime() + ms);
  const typed = (wanted: OrderToSeed = {}) =>
    sales.sale({ code: maya.code, codeSource: 'typed', ...wanted });
  /** `n` orders like this one, paid `ago` milliseconds ago. */
  const more = (order: SeededOrder, n: number, ago = HOUR) =>
    sales.like(order, n, { paid_at: at(-ago).toISOString() });
  const flags = async (subject: string) => {
    const { items } = await openQueueItems(sales.sql, { limit: 500 });
    return items.filter((item) => item.subject === subject);
  };
  const onCode = () => flags(`code:${codeId}`);
  const onMaya = () => flags(`creator:${maya.creatorId}`);
  const decide = async (subject: string, decision: 'release' | 'confirm') => {
    const [item] = await flags(subject);
    await decideQueueItem(sales.app, item?.id ?? '', {
      ...{ founderId, decision, reason: 'Looked into it', now: sales.now },
    });
  };

  describe('a code that is typed in far from any stream or video', () => {
    it('ten times in a week without a history: a founder looks, and nothing else happens', async () => {
      const order = await typed();
      await more(order, 8);
      expect(await flagTypedCodes(sales.app, sales.now)).toBe(0);
      await more(order, 1);
      expect(await flagTypedCodes(sales.app, sales.now)).toBe(1);
      expect(await onCode()).toMatchObject([
        {
          kind: 'fraud_flag',
          evidence: {
            summary: `${maya.code} is typed in far from any stream or video, as from a coupon site`,
            facts: [{ value: { code: maya.code } }, { value: { text: '10' } }, {}, {}],
          },
        },
      ]);
      expect(await flagTypedCodes(sales.app, sales.now)).toBe(0);
      expect(await payoutHolds(sales.app, maya.creatorId)).toEqual([]);
    });

    it('is compared with the usual pattern of the eight weeks before', async () => {
      const order = await typed();
      // 4 a week before: 13 are more than three times as many, and 12 are not.
      await more(order, 32, 20 * DAY);
      await more(order, 40, (TYPED_FAR.days + 7 * TYPED_FAR.usualWeeks + 1) * DAY);
      await more(order, 11);
      expect(await flagTypedCodes(sales.app, sales.now)).toBe(0);
      await more(order, 1);
      expect(await flagTypedCodes(sales.app, sales.now)).toBe(1);
      const [flag] = await onCode();
      expect(flag?.evidence).toMatchObject({ facts: [{}, {}, {}, { value: { text: '4' } }] });
    });

    it('a younger code is compared with the weeks that it had', async () => {
      await sales.sql`
        UPDATE creator_codes SET created_at = ${at(-21 * DAY)} WHERE id = ${codeId}
      `;
      const order = await typed();
      // 5 a week in its two weeks before this one.
      await more(order, 10, 10 * DAY);
      await more(order, 14);
      expect(await flagTypedCodes(sales.app, sales.now)).toBe(0);
      await more(order, 1);
      expect(await flagTypedCodes(sales.app, sales.now)).toBe(1);
    });

    it('not near a stream or a new video of ours, nor while they are live on anything', async () => {
      const order = await typed();
      const stream = (started: Date, ended: Date | null) => sales.sql`
        INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id,
          started_at, ended_at, evidence)
        VALUES (${maya.creatorId}, 'twitch', 'channel', ${`stream_${started.getTime()}`}, ${started},
          ${ended}, '{}')
      `;
      // An hour before one, and three hours after its end; a minute more is far from it.
      await stream(at(-100 * HOUR), at(-97 * HOUR));
      await more(order, 5, 101 * HOUR);
      await more(order, 5, 94 * HOUR);
      expect(await flagTypedCodes(sales.app, sales.now)).toBe(0);
      const video = (published: Date) => sales.sql`
        INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id,
          published_at, evidence)
        VALUES (${maya.creatorId}, 'youtube', ${`UC${'a'.repeat(22)}`},
          ${published.getTime().toString(36).padStart(11, 'v')}, ${published}, '{}')
      `;
      await video(at(-24 * HOUR));
      await more(order, 9, 2 * HOUR);
      expect(await flagTypedCodes(sales.app, sales.now)).toBe(0);
      // The first order here is far from all of them, and so are these.
      await more(order, 9, 94 * HOUR - 60_000);
      expect(await flagTypedCodes(sales.app, sales.now)).toBe(0);
      await sales.sql`DELETE FROM videos WHERE creator_id = ${maya.creatorId}`;
      expect(await flagTypedCodes(sales.app, sales.now)).toBe(1);
    });

    it('notes on each order whose code was typed in whether they were live, or just before', async () => {
      const live = (platform: string, isLive: boolean, since: Date) => sales.sql`
        INSERT INTO live_status (creator_id, platform, is_live, since)
        VALUES (${maya.creatorId}, ${platform}, ${isLive}, ${since})
        ON CONFLICT (creator_id, platform) DO UPDATE SET is_live = excluded.is_live,
          since = excluded.since
      `;
      const noted = async (wanted: OrderToSeed = {}) => {
        const { orderId } = await typed(wanted);
        const [order] = await sales.sql`
          SELECT streamer_live AS live FROM orders WHERE id = ${orderId}
        `;
        return order?.live as boolean | null;
      };
      expect(await noted()).toBe(false);
      await live('twitch', true, at(-HOUR));
      expect(await noted()).toBe(true);
      expect(await noted({ codeSource: 'link' })).toBeNull();
      await live('twitch', false, at(-3 * HOUR + 60_000));
      expect(await noted()).toBe(true);
      await live('twitch', false, at(-3 * HOUR));
      expect(await noted()).toBe(false);
      // YouTube does not say since when a channel is not live.
      await live('youtube', false, at(-60_000));
      expect(await noted()).toBe(false);
      await live('youtube', true, at(-60_000));
      expect(await noted()).toBe(true);
      // It is kept as long as the rule needs it.
      const marks = async () => {
        const [row] = await sales.sql`
          SELECT count(streamer_live)::int AS n FROM orders o
          JOIN creator_codes k ON k.id = o.creator_code_id WHERE k.creator_id = ${maya.creatorId}
        `;
        return row?.n as number;
      };
      await forgetLiveMarks(sales.app, at(63 * DAY - 1));
      expect(await marks()).toBe(6);
      await forgetLiveMarks(sales.app, at(63 * DAY));
      expect(await marks()).toBe(0);
    });

    it('counts no order that came by a link, or was the streamer’s own', async () => {
      const order = await typed();
      await sales.like(order, 20, { code_source: 'link' });
      const own = { attribution: 'self_purchase', attribution_reasons: '{card}' };
      await sales.like(order, 20, own);
      await sales.like(order, 20, { streamer_live: 'true' });
      expect(await flagTypedCodes(sales.app, sales.now)).toBe(0);
    });

    it('is quiet for 30 days after a founder has decided', async () => {
      const order = await typed();
      await more(order, 9);
      await flagTypedCodes(sales.app, sales.now);
      await decide(`code:${codeId}`, 'release');
      expect(await flagTypedCodes(sales.app, sales.now)).toBe(0);
      sales.later(29);
      await more(order, 40);
      expect(await flagTypedCodes(sales.app, sales.now)).toBe(0);
      sales.later(2);
      expect(await flagTypedCodes(sales.app, sales.now)).toBe(1);
    });
  });

  describe('a streamer who buys with their own code again', () => {
    const own = (game: 'horror' | 'cozy') =>
      sales.sale({ code: maya.code, buyer: { userId: maya.userId }, game });

    it('goes to a founder, once, and then only for what is new', async () => {
      const order = await own('horror');
      expect(await flagOwnPurchases(sales.app, sales.now)).toBe(0);
      await own('cozy');
      expect(await flagOwnPurchases(sales.app, sales.now)).toBe(1);
      expect(await onMaya()).toMatchObject([
        { evidence: { summary: 'Bought with their own code more than once' } },
      ]);
      expect(await flagOwnPurchases(sales.app, sales.now)).toBe(0);
      sales.later(1);
      await decide(`creator:${maya.creatorId}`, 'release');
      sales.later(1);
      await sales.like(order, 1, { paid_at: sales.now.toISOString() });
      expect(await flagOwnPurchases(sales.app, sales.now)).toBe(0);
      await sales.like(order, 1, { paid_at: sales.now.toISOString() });
      expect(await flagOwnPurchases(sales.app, sales.now)).toBe(1);
    });

    it('not for two of them long after another', async () => {
      const order = await own('horror');
      await sales.like(order, 1, { paid_at: at(-90 * DAY).toISOString() });
      expect(await flagOwnPurchases(sales.app, sales.now)).toBe(0);
    });
  });

  describe('what a founder decides', () => {
    const change = (order: SeededOrder) => ({
      ...{ creatorId: maya.creatorId, founderId, reason: 'Odd', requestId: 'request' },
      ...{ orderIds: [order.orderId], now: sales.now },
    });
    const tier = async () => {
      const [creator] = await sales.sql<{ tier: string }[]>`
        SELECT tier FROM creators WHERE id = ${maya.creatorId}
      `;
      return creator?.tier;
    };
    const follow = () =>
      followFlags(sales.app, {
        ...{ queue, requestId: 'request', now: sales.now },
        words: {
          limited: (): NoticeText => ({ kind: 'review', subject: 'Limited', body: 'Limited.' }),
        },
      });

    it('sees how the streamer stands now, whatever the flag was raised for', async () => {
      const order = await sales.sale({ code: maya.code });
      await sales.dispute(order);
      await holdSales(sales.app, change(await sales.sale({ code: maya.code })));
      const hold = { reason: 'dispute_rate', actor: 'system:test', now: sales.now } as const;
      await sales.app.begin((tx) => placeHold(tx, { creatorId: maya.creatorId }, hold));
      const rows = [
        {
          label: 'Streamer',
          value: { creator: maya.creatorId, text: `@${maya.code.toLowerCase()}` },
        },
        { label: 'Tier', value: { text: 'Limited' } },
        { label: 'Sales in 90 days', value: { text: '2, 1 of them disputed' } },
        { label: `Orders with ${maya.code}`, value: { text: '0 of the last 2 refunded' } },
        { label: 'Sales on hold', value: { text: '1' } },
        {
          label: 'Payouts held for disputes since',
          value: { at: sales.now.toISOString() },
        },
      ];
      for (const id of [maya.creatorId, codeId, order.orderId]) {
        expect(await flagDetail(sales.app, id, sales.now)).toEqual([
          { heading: 'The streamer at the moment', rows },
        ]);
      }
      expect(await flagDetail(sales.app, 'gone', sales.now)).toEqual([]);
    });

    it('nothing was wrong: all that was held for it is let go, and the tier is open again', async () => {
      const order = await sales.sale({ code: maya.code });
      await holdSales(sales.app, change(order));
      const placed = { actor: 'system:test', now: sales.now };
      await sales.app.begin(async (tx) => {
        const subject = { creatorId: maya.creatorId };
        await placeHold(tx, subject, { ...placed, reason: 'dispute_rate' });
        await placeHold(tx, subject, { ...placed, reason: 'fraud_review' });
        await placeHold(tx, subject, { ...placed, reason: 'bank_change' });
      });
      await sales.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via, verified_at,
          tier_due_at)
        VALUES (${maya.creatorId}, 'twitch', ${maya.creatorId}, 'oauth', ${sales.now}, NULL)
      `;
      await sales.sql`UPDATE creators SET activated_at = ${sales.now} WHERE id = ${maya.creatorId}`;
      const due = async () => {
        const [channel] = await sales.sql`
          SELECT tier_due_at AS at FROM channels WHERE creator_id = ${maya.creatorId}
        `;
        return channel?.at as Date | null;
      };
      expect(await due()).toBeNull();
      sales.later(1);
      await decide(`creator:${maya.creatorId}`, 'release');
      expect((await payoutHolds(sales.app, maya.creatorId)).map(({ reason }) => reason)).toEqual([
        'bank_change',
      ]);
      await expect(releaseSales(sales.app, change(order))).rejects.toThrow('changed');
      // They have no cleared sale yet, so their channel is asked about anew.
      expect(await due()).toEqual(sales.now);
      expect(await tier()).toBe('limited');

      // And whoever has one by then moves up at once.
      await sales.sql`
        INSERT INTO funnel_events (subject_id, event, occurred_at, source)
        VALUES (${maya.creatorId}, 'creator.first_sale_cleared', ${sales.now}, 'test')
      `;
      const subject = `code:${codeId}`;
      const evidence = { summary: 'Odd', facts: [] };
      await openQueueItem(sales.app, { kind: 'fraud_flag', subject, evidence, now: sales.now });
      await decide(subject, 'release');
      expect(await tier()).toBe('full');
    });

    it('it was fraud: sales on hold are decided first, the full tier goes, and they hear so', async () => {
      await sales.sql`UPDATE creators SET tier = 'full' WHERE id = ${maya.creatorId}`;
      const order = await sales.sale({ code: maya.code });
      await holdSales(sales.app, change(order));
      const subject = `creator:${maya.creatorId}`;
      await expect(decide(subject, 'confirm')).rejects.toThrow('One of their sales is on hold');
      expect(await onMaya()).toHaveLength(1);
      expect(await follow()).toBe(0);
      sales.later(1);
      await releaseSales(sales.app, change(order));
      await decide(subject, 'confirm');
      expect(await follow()).toBe(1);
      expect(await tier()).toBe('limited');
      expect(await follow()).toBe(0);
      const notices = await creatorNotices(sales.app, maya.creatorId, sales.now);
      expect(notices.map((one) => one.subject)).toEqual(['Limited']);
    });

    it('and we were wrong: a founder takes it back, and the full tier stays theirs', async () => {
      const { orderId } = await sales.sale({ code: maya.code });
      await sales.sql`
        UPDATE creators SET tier = 'full', activated_at = ${sales.now} WHERE id = ${maya.creatorId}
      `;
      await sales.sql`
        INSERT INTO funnel_events (subject_id, event, occurred_at, source)
        VALUES (${maya.creatorId}, 'creator.first_sale_cleared', ${sales.now}, 'test')
      `;
      const clear = () =>
        clearFlags(sales.app, queue, {
          ...{ creatorId: maya.creatorId, founderId, reason: 'A raid', requestId: 'request' },
          notice: { kind: 'review', subject: 'We were wrong', body: 'We were wrong.' },
          now: sales.now,
        });
      await expect(clear()).rejects.toThrow('changed');
      const evidence = { summary: 'Odd', facts: [] };
      for (const subject of [`code:${codeId}`, `creator:${maya.creatorId}`]) {
        await openQueueItem(sales.app, { kind: 'fraud_flag', subject, evidence, now: sales.now });
        await decide(subject, 'confirm');
      }
      expect(await follow()).toBe(1);
      expect((await getCreator(sales.app, maya.creatorId, sales.now))?.foundFraud).toBe(true);
      sales.later(1);
      await clear();
      expect(await tier()).toBe('full');
      expect(await follow()).toBe(0);
      expect((await getCreator(sales.app, maya.creatorId, sales.now))?.foundFraud).toBe(false);
      const [newest] = await creatorNotices(sales.app, maya.creatorId, sales.now);
      expect(newest?.subject).toBe('We were wrong');
      // A new sign is a new one, whatever was cleared.
      await openQueueItem(sales.app, {
        ...{ kind: 'fraud_flag', subject: `order:${orderId}`, evidence, now: sales.now },
      });
      expect(await tier()).toBe('full');
      sales.later(1);
      const again = `code:${codeId}`;
      await openQueueItem(sales.app, {
        ...{ kind: 'fraud_flag', subject: again, evidence, now: sales.now },
      });
      await decide(again, 'confirm');
      expect(await follow()).toBe(1);
      expect(await tier()).toBe('limited');
    });

    it('not while another flag about them is open: that has holds of its own (27.2)', async () => {
      const subject = `creator:${maya.creatorId}`;
      const payouts = async () =>
        (await payoutHolds(sales.app, maya.creatorId)).map(({ reason }) => reason);
      const hold = (reason: 'dispute_rate' | 'fraud_review') =>
        sales.app.begin((tx) =>
          placeHold(
            tx,
            { creatorId: maya.creatorId },
            { reason, actor: 'system:test', now: sales.now },
          ),
        );
      const clear = () =>
        clearFlags(sales.app, queue, {
          ...{ creatorId: maya.creatorId, founderId, reason: 'A raid', requestId: 'request' },
          notice: { kind: 'review', subject: 'We were wrong', body: 'We were wrong.' },
          now: sales.now,
        });
      await flag(subject);
      await hold('fraud_review');
      await decide(subject, 'confirm');
      // Months later too many of their sales are disputed, and a founder looks into one of them.
      sales.later(30);
      await flag(subject, 'Many of this streamer’s sales are disputed');
      await hold('dispute_rate');
      const order = await sales.sale({ code: maya.code });
      await holdSales(sales.app, change(order));
      await expect(clear()).rejects.toThrow('Decide the open flag about them in the queue first.');
      expect(await payouts()).toEqual(['dispute_rate', 'fraud_review']);
      expect(await last(order)).toBe('place');
      expect(await onMaya()).toHaveLength(1);
      expect(await creatorNotices(sales.app, maya.creatorId, sales.now)).toEqual([]);

      // Once that one is decided, what the first one held goes with the finding (28.4).
      await releaseSales(sales.app, change(order));
      await decide(subject, 'confirm');
      sales.later(1);
      await clear();
      expect(await payouts()).toEqual([]);
    });

    /** What was last done about the holds on an order: 'place' as long as one of them stands. */
    const last = async ({ orderId }: Pick<SeededOrder, 'orderId'>) => {
      const [hold] = await sales.sql<{ action: string }[]>`
        SELECT action FROM (
          SELECT DISTINCT ON (reason) action FROM hold_events WHERE order_id = ${orderId}
          ORDER BY reason, created_at DESC, id DESC
        ) each_reason ORDER BY action LIMIT 1
      `;
      return hold?.action;
    };
    const flag = (subject: string, summary = 'Odd') =>
      openQueueItem(sales.app, {
        ...{ kind: 'fraud_flag', subject, evidence: { summary, facts: [] }, now: sales.now },
      });
    /** A sale of which a card network says that its card was stolen, while its money is with us. */
    const stolen = async () => {
      const order = await sales.sale({ code: maya.code });
      await sales.sql`
        UPDATE orders SET fraud_warned_at = ${sales.now} WHERE id = ${order.orderId}
      `;
      await sales.settle(order);
      return order;
    };

    it('an order with a flag: what it pays is held, or let go', async () => {
      const order = await sales.sale({ code: maya.code });
      const subject = `order:${order.orderId}`;
      await flag(subject);
      await decide(subject, 'confirm');
      expect(await last(order)).toBe('place');
      await flag(subject);
      await decide(subject, 'release');
      expect(await last(order)).toBe('release');
    });

    // Creator Terms 8.6, 27.2: such a sale waits until somebody has decided about it.
    it('a sale with a stolen card stays held whatever is decided about its streamer', async () => {
      const [order, odd] = [await stolen(), await sales.sale({ code: maya.code })];
      await holdSales(sales.app, change(odd));
      expect([await last(order), await last(odd)]).toEqual(['place', 'place']);
      sales.later(1);
      await decide(`creator:${maya.creatorId}`, 'release');
      expect([await last(order), await last(odd)]).toEqual(['place', 'release']);
      expect(await flags(`order:${order.orderId}`)).toHaveLength(1);
      // Nobody has said that the card was the buyer's own: it does not clear, and is held as before.
      sales.later(20);
      const cleared = async () => {
        expect((await clearSales(sales.app, sales.now)).failed).toEqual([]);
        const rows = await sales.sql<{ id: string }[]>`
          SELECT id FROM orders WHERE cleared_at IS NOT NULL
            AND id IN ${sales.sql([order.orderId, odd.orderId])}
        `;
        return rows.map(({ id }) => id);
      };
      expect(await cleared()).toEqual([odd.orderId]);
      await sales.settle(order);
      expect(await last(order)).toBe('place');
      await decide(`order:${order.orderId}`, 'release');
      expect(await last(order)).toBe('release');
      expect(await cleared()).toHaveLength(2);
    });

    describe('a sale that a founder held already, when its card turns out stolen (8.6, 27.2)', () => {
      const [ofMaya, own] = [
        () => `creator:${maya.creatorId}`,
        ({ orderId }: SeededOrder) => `order:${orderId}`,
      ];
      /** A founder looks into a coupon site. Then a card network calls the card stolen, and we refund. */
      const heldAndWarned = async (status: 'pending' | 'succeeded' = 'pending') => {
        const order = await sales.sale({ code: maya.code });
        await holdSales(sales.app, change(order));
        sales.later(1);
        await sales.sql`
          UPDATE orders SET fraud_warned_at = ${sales.now} WHERE id = ${order.orderId}
        `;
        const refund = await sales.refund(order, { status });
        await sales.settle(order);
        sales.later(1);
        /** The bank sends the refund back, so the money is with us. */
        const comesBack = async () => {
          await sales.sentBack(refund);
          await sales.settle(order);
        };
        return { order, comesBack };
      };
      const everOpened = async (order: SeededOrder) =>
        (await sales.sql`SELECT 1 FROM founder_queue_items WHERE subject = ${own(order)}`).length;
      /** Whether it clears, once its refund window is over and somebody settles it again. */
      const clears = async (order: SeededOrder) => {
        sales.later(20);
        await sales.settle(order);
        expect((await clearSales(sales.app, sales.now)).failed).toEqual([]);
        const [row] = await sales.sql<{ cleared: boolean }[]>`
          SELECT cleared_at IS NOT NULL AS cleared FROM orders WHERE id = ${order.orderId}
        `;
        return row?.cleared;
      };

      it('has a flag of its own, so the one about its streamer does not let go of it', async () => {
        const { order, comesBack } = await heldAndWarned();
        expect(await everOpened(order)).toBe(0);
        await comesBack();
        await sales.settle(order);
        expect(await everOpened(order)).toBe(1);
        await decide(ofMaya(), 'release');
        expect(await last(order)).toBe('place');
        expect(await clears(order)).toBe(false);
        await decide(own(order), 'release');
        expect(await last(order)).toBe('release');
        expect(await clears(order)).toBe(true);
      });

      it('nor does the card alone, while the founder still looks into the streamer', async () => {
        const { order, comesBack } = await heldAndWarned();
        await comesBack();
        // The card was the buyer's own. The coupon site is another question.
        await decide(own(order), 'release');
        expect(await last(order)).toBe('place');
        expect(await clears(order)).toBe(false);
        expect(await everOpened(order)).toBe(1);
        await decide(ofMaya(), 'release');
        expect(await last(order)).toBe('release');
        expect(await clears(order)).toBe(true);
      });

      it('stays held once that flag is confirmed, until it is taken back, and is not asked about again', async () => {
        const { order, comesBack } = await heldAndWarned();
        await comesBack();
        await decide(own(order), 'confirm');
        await sales.settle(order);
        expect(await everOpened(order)).toBe(1);
        await decide(ofMaya(), 'release');
        expect(await last(order)).toBe('place');
        expect(await clears(order)).toBe(false);
        expect(await everOpened(order)).toBe(1);
      });

      it('is asked about when its refund comes back later than the decision about its streamer', async () => {
        const { order, comesBack } = await heldAndWarned('succeeded');
        // Its money is with the buyer, so there is nothing to ask about the card yet.
        await decide(ofMaya(), 'release');
        expect(await everOpened(order)).toBe(0);
        sales.later(1);
        await comesBack();
        expect(await flags(own(order))).toHaveLength(1);
        expect(await last(order)).toBe('place');
        expect(await clears(order)).toBe(false);
        await decide(own(order), 'release');
        expect(await clears(order)).toBe(true);
      });
    });

    // Whatever is open about a sale holds it for itself: it goes free once all of it is answered, whichever
    // came first, and an answer to one question decides no other (8.6, 27.2, 27.4).
    describe('a sale that waits for more than one answer', () => {
      const own = ({ orderId }: Pick<SeededOrder, 'orderId'>) => `order:${orderId}`;
      const isOpen = async (subject: string) => (await flags(subject)).length > 0;
      const notice = (): NoticeText => ({ kind: 'review', subject: 'A sale', body: 'A sale.' });
      const takeBack = (order: SeededOrder, why: 'stolen_card' | 'own_purchase') =>
        takeSalesBack(sales.app, queue, { ...change(order), why, notice });
      const credit = (order: SeededOrder) =>
        creditSales(sales.app, queue, { ...change(order), notice });
      const minute = () => {
        sales.now = at(60_000);
      };
      /** Why what it earns is on hold, and since when, once its refund window is over. */
      const holds = async () =>
        (await balances(sales.app, maya.creatorId, sales.now)).holds.map(({ reason, since }) => ({
          reason,
          since,
        }));
      const waits = async () => (await holds()).length > 0;
      /** A sale of long ago, of which a card network says now that its card was stolen. */
      const sold = async (wanted: OrderToSeed = {}) => {
        const order = await sales.sale({ code: maya.code, ...wanted });
        sales.later(40);
        return order;
      };
      const warn = async (order: SeededOrder) => {
        await sales.sql`
          UPDATE orders SET fraud_warned_at = clock_timestamp() WHERE id = ${order.orderId}
        `;
        await sales.settle(order);
        minute();
      };

      it('its card, and then a founder who looks into its streamer: either answer leaves the other', async () => {
        for (const first of ['its own', 'its streamer’s'] as const) {
          maya = await sales.streamer();
          const order = await sold();
          await warn(order);
          expect([await waits(), await isOpen(own(order))]).toEqual([true, true]);
          await holdSales(sales.app, change(order));
          minute();
          const both = [own(order), `creator:${maya.creatorId}`];
          const [one = '', other = ''] = first === 'its own' ? both : both.reverse();
          await decide(one, 'release');
          minute();
          await sales.settle(order);
          expect([await waits(), await isOpen(other)], first).toEqual([true, true]);
          await decide(other, 'release');
          minute();
          await sales.settle(order);
          expect(await waits(), first).toBe(false);
        }
      });

      it('the bank answers for the card alone, and not once a founder has found that it was stolen', async () => {
        const [looked, found] = [await sold(), await sold()];
        await warn(looked);
        await holdSales(sales.app, change(looked));
        const wins = async (order: SeededOrder) => {
          await sales.dispute(order, { status: 'won', taken: false });
          await sales.settle(order);
          minute();
        };
        await wins(looked);
        expect(await waits()).toBe(true);
        await decide(`creator:${maya.creatorId}`, 'release');
        expect(await waits()).toBe(false);

        await warn(found);
        await decide(own(found), 'confirm');
        await wins(found);
        expect(await waits()).toBe(true);
        // Whoever said so can say on the page of the sales that it was wrong.
        await releaseSales(sales.app, change(found));
        expect(await waits()).toBe(false);
      });

      it('on the page of the sales a founder ends what they held it for, and no more', async () => {
        const order = await sold();
        await warn(order);
        await expect(releaseSales(sales.app, change(order))).rejects.toMatchObject({
          name: 'CorrectionRefused',
          message: expect.stringContaining('flag of its own in the queue') as string,
        });
        await holdSales(sales.app, change(order));
        minute();
        await releaseSales(sales.app, change(order));
        expect([await waits(), await isOpen(own(order))]).toEqual([true, true]);
        await decide(own(order), 'release');
        expect(await waits()).toBe(false);
      });

      it('whose sale it is says nothing about its card, nor about why a founder holds it', async () => {
        // Taken for their own purchase while its card was in question, or before that, and credited then.
        const card = await sold();
        await warn(card);
        const held = await holds();
        expect(held).toMatchObject([{ reason: 'stolen_card' }]);
        await takeBack(card, 'own_purchase');
        minute();
        await credit(card);
        expect([await holds(), await isOpen(own(card))]).toEqual([held, true]);
        await decide(own(card), 'release');
        expect(await waits()).toBe(false);

        const late = await sold({ buyer: { userId: maya.userId } });
        await warn(late);
        expect(await isOpen(own(late))).toBe(false);
        await credit(late);
        expect([await waits(), await isOpen(own(late))]).toEqual([true, true]);
        await decide(own(late), 'release');

        const earlier = await sold({ buyer: { userId: maya.userId }, game: 'cozy' });
        await credit(earlier);
        expect(await waits()).toBe(false);
        await warn(earlier);
        expect([await waits(), await isOpen(own(earlier))]).toEqual([true, true]);
        await decide(own(earlier), 'release');

        const looked = await sold();
        await holdSales(sales.app, change(looked));
        await sales.app.begin((tx) => foundOwnPurchase(tx, looked.orderId, ['card'], sales.now));
        minute();
        await credit(looked);
        expect(await waits()).toBe(true);
        await decide(`creator:${maya.creatorId}`, 'release');
        expect(await waits()).toBe(false);
        // That it was fraud, and was not after all, is an answer about its card as well.
        const fraud = await sold();
        await warn(fraud);
        await takeBack(fraud, 'stolen_card');
        minute();
        await credit(fraud);
        await sales.settle(fraud);
        expect([await waits(), await isOpen(own(fraud))]).toEqual([false, false]);
      });

      it('a founder who opens a flag sees how many of its streamer’s sales wait, whatever for', async () => {
        const [card, looked, both, bought] = [
          await sold(),
          await sold(),
          await sold(),
          await sold(),
        ];
        for (const order of [card, both]) await warn(order);
        for (const order of [looked, both, bought]) await holdSales(sales.app, change(order));
        // It earns nobody anything by now, so it waits for nothing.
        await sales.app.begin((tx) => foundOwnPurchase(tx, bought.orderId, ['card'], sales.now));
        const [now] = await flagDetail(sales.app, maya.creatorId, sales.now);
        expect(now?.rows).toContainEqual({ label: 'Sales on hold', value: { text: '3' } });
      });

      it('that a finding about their streamer was wrong lets go of nothing that waits for its card', async () => {
        const order = await sold();
        await warn(order);
        await flag(`creator:${maya.creatorId}`);
        await decide(`creator:${maya.creatorId}`, 'confirm');
        minute();
        await clearFlags(sales.app, queue, {
          ...{ creatorId: maya.creatorId, founderId, reason: 'A raid', requestId: 'request' },
          ...{ notice: notice(), now: sales.now },
        });
        expect([await waits(), await isOpen(own(order))]).toEqual([true, true]);
      });

      it('what Stripe called risky is over with its window, and what a founder looks into is not', async () => {
        const order = await sales.sale({ code: maya.code, risk: 'elevated' });
        minute();
        await holdSales(sales.app, change(order));
        sales.later(20);
        const stands = async () => {
          const page = { creatorId: maya.creatorId, now: sales.now, limit: 5 };
          const { rows } = await saleRows(sales.app, page);
          return rows.map(({ held }) => held?.reason ?? null);
        };
        const clears = async () => {
          expect((await clearSales(sales.app, sales.now)).failed).toEqual([]);
          const [row] = await sales.sql<{ cleared: boolean }[]>`
            SELECT cleared_at IS NOT NULL AS cleared FROM orders WHERE id = ${order.orderId}
          `;
          return row?.cleared;
        };
        expect(await stands()).toEqual(['radar_elevated']);
        expect(await releaseRiskySales(sales.app, sales.now)).toBe(1);
        expect(await stands()).toEqual(['fraud_review']);
        expect(await clears()).toBe(false);
        minute();
        await decide(`creator:${maya.creatorId}`, 'release');
        expect(await stands()).toEqual([null]);
        expect(await clears()).toBe(true);
      });

      /** What we hear from Stripe, after which the order is settled. */
      const HEARD = [
        ...(['card stolen', 'refund leaves', 'refund arrives', 'refund comes back'] as const),
        'bank decides for us',
      ] as const;
      const STEPS = [
        ...HEARD,
        ...(['founder holds', 'streamer released', 'streamer confirmed', 'page releases'] as const),
        ...(['card released', 'card confirmed', 'own purchase found', 'credited'] as const),
        ...(['taken back: fraud', 'taken back: own'] as const),
      ] as const;

      /** Runs the steps that can be, and says after each what should hold the sale. */
      const run = async (steps: readonly (typeof STEPS)[number][]) => {
        maya = await sales.streamer();
        const order = await sold();
        const { orderId } = order;
        const streamer = `creator:${maya.creatorId}`;
        /** A founder looks into it. */
        let look = false;
        /** What a card network, the bank and a founder have said about its card. */
        let warned = false;
        let bank = false;
        let found: 'fine' | 'stolen' | null = null;
        const stolen = () => warned && (found ? found === 'stolen' : !bank);
        /** It is held for its card: from when we have the money until it has left, or somebody has said. */
        let cardHeld = false;
        let refund: { id: string; back: boolean } | null = null;
        let sale: 'credited' | 'own' | 'fraud' = 'credited';
        let corrected = false;
        const settled = () => {
          if (sale === 'credited' && (!stolen() || refund?.back)) cardHeld = false;
          else if (sale === 'credited' && !refund) cardHeld = true;
        };
        for (const [index, step] of steps.entries()) {
          minute();
          const credited = sale === 'credited';
          const [ofIts, ofMaya] = [await isOpen(own(order)), await isOpen(streamer)];
          if (step === 'founder holds' && credited) {
            await holdSales(sales.app, change(order));
            look = true;
          } else if (step === 'streamer released' && ofMaya) {
            await decide(streamer, 'release');
            look = false;
          } else if (step === 'streamer confirmed' && ofMaya) {
            const confirmed = decide(streamer, 'confirm');
            if (look && credited) await expect(confirmed).rejects.toThrow('on hold');
            else await confirmed;
            if (!credited) look = false;
          } else if (step === 'page releases' && credited) {
            const released = releaseSales(sales.app, change(order));
            if (look) await released;
            else if (cardHeld && !ofIts) await released;
            else await expect(released).rejects.toThrow(cardHeld ? 'flag of its own' : 'changed');
            if (!look && cardHeld && !ofIts) [found, cardHeld] = ['fine', false];
            look = false;
          } else if (step === 'card stolen' && !warned) {
            await sales.sql`
              UPDATE orders SET fraud_warned_at = clock_timestamp() WHERE id = ${orderId}
            `;
            warned = true;
          } else if (step === 'refund leaves' && !refund) {
            refund = { ...(await sales.refund(order, { status: 'pending' })), back: false };
          } else if (step === 'refund arrives' && !refund?.back) {
            if (refund) await sales.sentBack(refund, 'succeeded');
            refund = { ...(refund ?? (await sales.refund(order))), back: true };
          } else if (step === 'refund comes back' && refund) {
            await sales.sentBack(refund);
            refund = null;
          } else if (step === 'bank decides for us' && !bank) {
            await sales.dispute(order, { status: 'won', taken: false });
            bank = true;
          } else if (step === 'card released' && ofIts) {
            await decide(own(order), 'release');
            [found, cardHeld] = ['fine', false];
          } else if (step === 'card confirmed' && ofIts) {
            await decide(own(order), 'confirm');
            found = 'stolen';
            if (credited) cardHeld = true;
          } else if (step === 'own purchase found' && credited && !corrected) {
            await sales.app.begin((tx) => foundOwnPurchase(tx, orderId, ['card'], sales.now));
            sale = 'own';
          } else if (step === 'credited' && !credited) {
            await credit(order);
            if (sale === 'fraud' && warned) found = 'fine';
            [sale, corrected] = ['credited', true];
            settled();
          } else if (step === 'taken back: fraud' && credited) {
            await takeBack(order, 'stolen_card');
            [sale, corrected, look, cardHeld] = ['fraud', true, false, false];
          } else if (step === 'taken back: own' && credited) {
            await takeBack(order, 'own_purchase');
            [sale, corrected, look] = ['own', true, false];
          } else continue;
          const heard = HEARD.some((one) => one === step);
          if (heard) await sales.settle(order);
          if (heard) settled();
          const where = steps.slice(0, index + 1).join(', ');
          // What a founder does is true at once, and settling the order again changes nothing about it.
          for (const again of heard ? [false] : [false, true]) {
            if (sale !== 'credited' || refund) break;
            if (again) await sales.settle(order);
            expect(await waits(), where).toBe(look || cardHeld);
            // Somebody is asked about whatever holds it, unless they have answered that it was fraud.
            if (look) expect(await isOpen(streamer), where).toBe(true);
            if (cardHeld && found === null) expect(await isOpen(own(order)), where).toBe(true);
          }
        }
        // It clears if nobody has to answer anything about it any more, and not before.
        expect((await clearSales(sales.app, sales.now)).failed).toEqual([]);
        const [row] = await sales.sql<{ cleared: boolean }[]>`
          SELECT cleared_at IS NOT NULL AS cleared FROM orders WHERE id = ${orderId}
        `;
        const free = sale === 'credited' && !refund && !look && !cardHeld;
        expect(row?.cleared, steps.join(', ')).toBe(free);
      };

      it('in any order', async () => {
        const property = fc.asyncProperty(
          fc.array(fc.constantFrom(...STEPS), { minLength: 4, maxLength: 12 }),
          run,
        );
        await fc.assert(property, {
          numRuns: 40,
          // Always, since few of the others come to these.
          examples: [
            [['founder holds', 'own purchase found', 'streamer released', 'credited']],
            [['founder holds', 'own purchase found', 'streamer confirmed', 'credited']],
            [['founder holds', 'taken back: own', 'credited', 'streamer released']],
            [['card stolen', 'founder holds', 'refund arrives', 'refund comes back']],
            [['taken back: fraud', 'credited', 'card stolen', 'card released']],
            [['card stolen', 'taken back: own', 'refund arrives', 'credited']],
            [['card stolen', 'card confirmed', 'bank decides for us', 'page releases']],
          ],
        });
      }, 120_000);

      it('a flag about it that was decided before the warning says nothing about its card', async () => {
        const order = await sold();
        await flag(own(order));
        await decide(own(order), 'release');
        minute();
        await sales.sql`
          UPDATE orders SET fraud_warned_at = ${sales.now} WHERE id = ${order.orderId}
        `;
        await sales.settle(order);
        expect([await waits(), await isOpen(own(order))]).toEqual([true, true]);
      });

      it('what was held before a stolen card had a reason of its own is held for it since the same day', async () => {
        const since = new Map<string, Date>();
        const placed = async ({ orderId }: SeededOrder, actor: string) => {
          minute();
          since.set(orderId, sales.now);
          const hold = { reason: 'fraud_review', actor, now: sales.now } as const;
          await sales.app.begin((tx) => placeHold(tx, { orderId }, hold));
        };
        // For its card alone, open or found to be stolen, and with a founder who looks into its streamer.
        const [open, confirmed] = [await sold(), await sold()];
        for (const order of [open, confirmed]) {
          await placed(order, 'system:settlement');
          await flag(own(order));
        }
        await sales.sql.begin(async (tx) => {
          // As a founder's decision left it then, which `decide` does not any more.
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`
            UPDATE founder_queue_items SET status = 'resolved', resolution = 'confirm',
              resolved_by = ${founderId}, resolved_at = ${sales.now}
            WHERE subject = ${own(confirmed)}
          `;
        });
        maya = await sales.streamer();
        const [both, looked] = [await sold(), await sold()];
        for (const order of [both, looked]) await placed(order, `founder:${founderId}`);
        await flag(`creator:${maya.creatorId}`);
        await flag(own(both));

        const file = readFileSync(join(MIGRATIONS_DIR, '0292_stolen_card_holds.sql'), 'utf8');
        await sales.sql.unsafe(file.split('--> statement-breakpoint').at(-1) ?? '');
        const stands = async ({ orderId }: SeededOrder) => {
          const rows = await sales.sql<{ reason: string; at: Date }[]>`
            SELECT reason, at FROM (
              SELECT DISTINCT ON (reason) reason, action, created_at AS at FROM hold_events
              WHERE order_id = ${orderId} ORDER BY reason, created_at DESC, id DESC
            ) last WHERE action = 'place' ORDER BY reason
          `;
          for (const { at: day } of rows) expect(day).toEqual(since.get(orderId));
          return rows.map(({ reason }) => reason);
        };
        expect(await stands(open)).toEqual(['stolen_card']);
        expect(await stands(confirmed)).toEqual(['stolen_card']);
        expect(await stands(both)).toEqual(['fraud_review', 'stolen_card']);
        expect(await stands(looked)).toEqual(['fraud_review']);
      });
    });

    // Creator Terms 27.13: the founder does as the flag says, on the page of the streamer's sales.
    it('a sale that a founder took back holds nobody up, and its own flag is decided with it', async () => {
      const order = await stolen();
      sales.later(1);
      await takeSalesBack(sales.app, queue, {
        ...{ ...change(order), why: 'stolen_card' },
        notice: (): NoticeText => ({ kind: 'review', subject: 'Taken back', body: 'Taken.' }),
      });
      expect(await flags(`order:${order.orderId}`)).toEqual([]);
      const [item] = await sales.sql`
        SELECT status, resolution, resolved_by FROM founder_queue_items
        WHERE subject = ${`order:${order.orderId}`}
      `;
      expect(item).toEqual({ status: 'resolved', resolution: 'confirm', resolved_by: founderId });
      expect(await last(order)).toBe('release');
      // Another flag about it, confirmed: nobody earns on it, so there is nothing to hold.
      await flag(`order:${order.orderId}`);
      await decide(`order:${order.orderId}`, 'confirm');
      expect(await last(order)).toBe('release');
      await flag(`creator:${maya.creatorId}`);
      await decide(`creator:${maya.creatorId}`, 'confirm');
      expect(await onMaya()).toEqual([]);
    });

    it('nor does one that turned out to be their own purchase while it was held', async () => {
      const order = await sales.sale({ code: maya.code });
      await holdSales(sales.app, change(order));
      const found = sales.app.begin((tx) =>
        foundOwnPurchase(tx, order.orderId, ['card'], sales.now),
      );
      expect(await found).toBe(true);
      sales.later(1);
      await decide(`creator:${maya.creatorId}`, 'confirm');
      expect(await onMaya()).toEqual([]);
    });
  });
});
