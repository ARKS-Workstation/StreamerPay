import { TYPED_FAR } from '@sp/config';
import type { NoticeText } from '@sp/domain';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { clearSales } from './clearing';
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
import { creatorNotices } from './notices';
import { foundOwnPurchase } from './own-purchases';
import { holdSales, releaseSales, takeSalesBack } from './sale-corrections';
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

    /** What was last done about the hold on an order. */
    const last = async ({ orderId }: Pick<SeededOrder, 'orderId'>) => {
      const [hold] = await sales.sql<{ action: string }[]>`
        SELECT action FROM hold_events WHERE order_id = ${orderId} AND reason = 'fraud_review'
        ORDER BY created_at DESC, id DESC LIMIT 1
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
