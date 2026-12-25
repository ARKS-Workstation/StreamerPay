import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  approveActivation,
  consumeActivation,
  pollActivation,
  startActivation,
} from './activation';
import { giveDownload } from './downloads';
import type { SeededOrder } from './fixtures';
import { giveFirstLicence, readTokenLicence, refreshLicence, type GivenLicence } from './licences';
import { followOrder } from './order-state';
import { recordSecondPayment } from './second-payments';
import { useSales } from './test-sales';

const SIGNER = 'licence-1a2b3c4d5e6f';

/** What following an order says when nothing changed, by whether the game came with it. */
const HAS_IT = { hasGame: true, change: null, pages: [] };
const HAS_NONE = { hasGame: false, change: null, pages: [] };

describe('what a buyer has of an order whose money goes back (Refund Policy 11)', () => {
  const sales = useSales();

  const follow = ({ orderId }: SeededOrder) =>
    sales.app.begin(async (tx) => {
      await tx`SELECT FROM orders WHERE id = ${orderId} FOR NO KEY UPDATE`;
      return followOrder(tx, orderId, sales.now);
    });
  const stands = async ({ orderId }: SeededOrder) => {
    const [row] = await sales.sql<{ status: string; licence: string; ended: Date | null }[]>`
      SELECT o.status, e.status AS licence, e.revoked_at AS ended
      FROM orders o JOIN entitlements e ON e.order_id = o.id WHERE o.id = ${orderId}
    `;
    return [row?.status, row?.licence, row?.ended];
  };

  /** Starts the game on a computer of the buyer's (plan 8.2). */
  async function activate({ buyerUserId: userId }: SeededOrder): Promise<GivenLicence> {
    const installId = randomUUID();
    const install = { installId, platform: 'windows', deviceName: 'PC' } as const;
    const { app, now } = sales;
    const codes = await app.begin((tx) => startActivation(tx, { game: 'horror', ...install }, now));
    const [asked] = await sales.sql<{ id: string }[]>`
      SELECT id FROM device_codes WHERE user_code = ${codes?.userCode ?? ''} AND status = 'pending'
    `;
    await approveActivation(app, { activationId: asked?.id ?? '', userId }, now);
    return app.begin(async (tx) => {
      const poll = await pollActivation(
        tx,
        { deviceCode: codes?.deviceCode ?? '', installId },
        now,
      );
      if (poll.status !== 'approved') throw new Error(poll.status);
      const first = await giveFirstLicence(tx, poll.activation, SIGNER, now);
      if (first.status !== 'given') throw new Error(first.status);
      await consumeActivation(tx, poll.activation.id);
      return first.licence;
    });
  }

  it('is gone as soon as it is decided, and the order is refunded once the money is there', async () => {
    const order = await sales.sale();
    expect(await follow(order)).toEqual(HAS_IT);
    const { id } = await sales.refund(order, { status: 'pending' });
    const decidedAt = sales.later(1);
    expect(await follow(order)).toEqual(HAS_NONE);
    expect(await stands(order)).toEqual(['paid', 'revoked', decidedAt]);
    sales.later(1);
    await sales.sql`UPDATE refunds SET status = 'succeeded' WHERE id = ${id}`;
    expect(await follow(order)).toEqual({ ...HAS_NONE, change: 'refunded' });
    expect(await follow(order)).toEqual(HAS_NONE);
    // It ended when it ended.
    expect(await stands(order)).toEqual(['refunded', 'revoked', decidedAt]);
  });

  it('AT-27 can be bought again from that moment, however long Stripe takes (M2 review)', async () => {
    const order = await sales.sale();
    const buyer = { userId: order.buyerUserId };
    const another = () => sales.sale({ buyer });
    const { id } = await sales.refund(order, { status: 'pending' });
    const second = { code: '23505', constraint_name: 'orders_one_open_per_buyer_and_game' };
    // Decided, but nobody has looked yet.
    await expect(another()).rejects.toMatchObject(second);
    const decidedAt = sales.later(1);
    await follow(order);
    sales.later(1);
    const again = await another();
    const gaveWay = async () => {
      const [row] = await sales.sql<{ at: Date | null }[]>`
        SELECT given_back_at AS at FROM orders WHERE id = ${order.orderId}
      `;
      return row?.at ?? null;
    };
    expect(await gaveWay()).toEqual(decidedAt);
    await expect(another()).rejects.toMatchObject(second);

    // The bank cannot accept it after all: they keep the one that they bought since, and only that.
    await sales.sql`UPDATE refunds SET status = 'failed' WHERE id = ${id}`;
    expect(await follow(order)).toEqual(HAS_NONE);
    expect(await stands(order)).toEqual(['paid', 'revoked', decidedAt]);
    expect(await stands(again)).toEqual(['paid', 'active', null]);
    expect(await gaveWay()).toEqual(decidedAt);
  });

  it('is theirs again, and cannot be bought again, once a refund on its way has failed', async () => {
    const order = await sales.sale();
    const { id } = await sales.refund(order, { status: 'pending' });
    await follow(order);
    await sales.sql`UPDATE refunds SET status = 'failed' WHERE id = ${id}`;
    expect(await follow(order)).toEqual({ ...HAS_IT, change: 'restored' });
    expect(await stands(order)).toEqual(['paid', 'active', null]);
    await expect(sales.sale({ buyer: { userId: order.buyerUserId } })).rejects.toMatchObject({
      constraint_name: 'orders_one_open_per_buyer_and_game',
    });
  });

  it('stays when only a part goes back, or somebody only asked for it', async () => {
    const [part, onItsWay] = [await sales.sale(), await sales.sale()];
    const [asked, refused] = [await sales.sale(), await sales.sale()];
    await sales.refund(part, { cents: 2998n });
    await sales.refund(onItsWay, { cents: 2998n, status: 'pending' });
    await sales.refund(asked, { status: 'requested' });
    await sales.refund(refused, { status: 'declined' });
    for (const order of [part, onItsWay, asked, refused]) {
      expect(await follow(order)).toEqual(HAS_IT);
    }
    expect(await stands(part)).toEqual(['partially_refunded', 'active', null]);
    for (const order of [onItsWay, asked, refused]) {
      expect(await stands(order)).toEqual(['paid', 'active', null]);
    }
  });

  it('is gone from the game too: no token of it is good, and no build can be fetched', async () => {
    const order = await sales.sale();
    const { tokenId, refreshToken, installId } = await activate(order);
    const what = async () => {
      const token = await readTokenLicence(sales.app, tokenId, sales.now);
      const next = await sales.app.begin((tx) =>
        refreshLicence(tx, { refreshToken, installId }, SIGNER, sales.now),
      );
      const wanted = { entitlementId: order.entitlementId ?? '', platform: 'windows' as const };
      const build = await sales.app.begin((tx) =>
        giveDownload(tx, null, { ...wanted, channel: 'stable' }, sales.now),
      );
      return [token?.status, next.status, build.status];
    };
    // No build is published here, which only somebody with a licence is told.
    expect(await what()).toEqual(['active', 'given', 'no_release']);
    await sales.refund(order);
    await follow(order);
    expect(await what()).toEqual(['ended', 'ended', 'ended']);
  });

  describe('when the money comes back to us (Refund Policy 9.6)', () => {
    it('AT-08 is theirs again, with the devices it was on', async () => {
      const order = await sales.sale();
      const { tokenId, refreshToken, installId } = await activate(order);
      const works = async () => {
        const token = await readTokenLicence(sales.app, tokenId, sales.now);
        const next = await sales.app.begin((tx) =>
          refreshLicence(tx, { refreshToken, installId }, SIGNER, sales.now),
        );
        return [token?.status, next.status];
      };
      const refund = await sales.refund(order);
      await follow(order);
      expect(await works()).toEqual(['ended', 'ended']);
      await sales.sentBack(refund);
      expect(await follow(order)).toEqual({ ...HAS_IT, change: 'restored' });
      expect(await follow(order)).toEqual(HAS_IT);
      expect(await stands(order)).toEqual(['paid', 'active', null]);
      expect(await works()).toEqual(['active', 'given']);
    });

    it('is theirs again also when it never arrived, or when a part of it stays with them', async () => {
      const [waited, part] = [await sales.sale(), await sales.sale()];
      const pending = await sales.refund(waited, { status: 'pending' });
      await follow(waited);
      await sales.sentBack(pending, 'canceled');
      expect(await follow(waited)).toEqual({ ...HAS_IT, change: 'restored' });
      expect(await stands(waited)).toEqual(['paid', 'active', null]);

      const first = await sales.refund(part, { cents: 1000n });
      await sales.refund(part, { cents: 1999n });
      expect(await follow(part)).toEqual({ ...HAS_NONE, change: 'refunded' });
      await sales.sentBack(first);
      expect(await follow(part)).toEqual({ ...HAS_IT, change: 'restored' });
      expect(await stands(part)).toEqual(['partially_refunded', 'active', null]);
    });

    it('closes the page on which they were about to buy it again', async () => {
      const order = await sales.sale();
      const refund = await sales.refund(order);
      await follow(order);
      const otherGame = await sales.paid({
        ...{ status: 'created', game: 'cozy', buyer: { userId: order.buyerUserId } },
      });
      const again = await sales.paid({ status: 'created', buyer: { userId: order.buyerUserId } });
      await sales.sentBack(refund);
      expect(await follow(order)).toEqual({
        ...{ hasGame: true, change: 'restored', pages: [again.checkoutId] },
      });
      const statuses = await sales.sql<{ status: string }[]>`
        SELECT status FROM orders WHERE id IN ${sales.sql([again.orderId, otherGame.orderId])}
        ORDER BY id
      `;
      expect(statuses.map(({ status }) => status)).toEqual(['created', 'expired']);
    });

    it('leaves them the one that they bought again since, and only that', async () => {
      const order = await sales.sale();
      const refund = await sales.refund(order);
      await follow(order);
      const endedAt = sales.now;
      sales.later(1);
      const again = await sales.sale({ buyer: { userId: order.buyerUserId } });
      await sales.sentBack(refund);
      expect(await follow(order)).toEqual(HAS_NONE);
      expect(await stands(order)).toEqual(['refunded', 'revoked', endedAt]);
      expect(await stands(again)).toEqual(['paid', 'active', null]);
    });

    it('gives no game to an account that was deleted since', async () => {
      const order = await sales.sale();
      const refund = await sales.refund(order);
      await follow(order);
      await sales.sql`UPDATE users SET deleted_at = ${sales.now} WHERE id = ${order.buyerUserId}`;
      const endedAt = sales.now;
      await sales.sentBack(refund);
      expect(await follow(order)).toEqual(HAS_NONE);
      expect(await stands(order)).toEqual(['paid', 'revoked', endedAt]);
    });
  });

  describe('while they dispute it at their bank (Refund Policy 14)', () => {
    it('is on hold, comes back when we win, and is gone when we lose', async () => {
      const [won, lost] = [await sales.sale(), await sales.sale()];
      const { tokenId, refreshToken, installId } = await activate(won);
      const works = async () => {
        const token = await readTokenLicence(sales.app, tokenId, sales.now);
        const next = await sales.app.begin((tx) =>
          refreshLicence(tx, { refreshToken, installId }, SIGNER, sales.now),
        );
        return [token?.status, next.status];
      };
      const ids = [await sales.dispute(won), await sales.dispute(lost)];
      for (const order of [won, lost]) {
        expect(await follow(order)).toEqual({ ...HAS_NONE, change: 'disputed' });
        expect(await follow(order)).toEqual(HAS_NONE);
        expect(await stands(order)).toEqual(['disputed', 'suspended', null]);
      }
      // What the game holds is not thrown away: it works again once the bank has decided for us.
      expect(await works()).toEqual(['suspended', 'suspended']);
      await sales.dispute(won, { id: ids[0] ?? '', status: 'won' });
      expect(await follow(won)).toEqual({ ...HAS_IT, change: 'restored' });
      expect(await stands(won)).toEqual(['paid', 'active', null]);
      expect(await works()).toEqual(['active', 'given']);

      const decidedAt = sales.later(30);
      await sales.dispute(lost, { id: ids[1] ?? '', status: 'lost' });
      expect(await follow(lost)).toEqual({ ...HAS_NONE, change: 'dispute_lost' });
      expect(await follow(lost)).toEqual(HAS_NONE);
      expect(await stands(lost)).toEqual(['dispute_lost', 'revoked', decidedAt]);
    });

    it('stays as it is while the bank only asks, or when nothing came of it', async () => {
      const order = await sales.sale();
      const id = await sales.dispute(order, { status: 'warning_needs_response', taken: false });
      for (const status of ['warning_needs_response', 'warning_under_review', 'warning_closed']) {
        await sales.dispute(order, { id, status, taken: false });
        expect(await follow(order)).toEqual(HAS_IT);
      }
      await sales.dispute(order, { id, status: 'prevented', taken: false });
      expect(await follow(order)).toEqual(HAS_IT);
      // A question that became a dispute, whose status we have not heard of yet.
      await sales.dispute(order, { id, status: 'warning_under_review' });
      expect(await follow(order)).toMatchObject({ change: 'disputed' });
    });

    it('is on hold too when it is about a part, or while the bank thinks again', async () => {
      const [part, appeal] = [await sales.sale(), await sales.sale()];
      await sales.dispute(part, { cents: 1000n });
      expect(await follow(part)).toMatchObject({ change: 'disputed' });
      const id = await sales.dispute(appeal, { status: 'lost' });
      expect(await follow(appeal)).toMatchObject({ change: 'dispute_lost' });
      await sales.dispute(appeal, { id, status: 'appeal_under_review' });
      expect(await follow(appeal)).toEqual({ ...HAS_NONE, change: 'disputed' });
      expect(await stands(appeal)).toEqual(['disputed', 'suspended', null]);
    });

    it('stays gone when we had given the money back ourselves', async () => {
      const [refunded, waiting] = [await sales.sale(), await sales.sale()];
      await sales.refund(refunded);
      await follow(refunded);
      const id = await sales.dispute(refunded, { taken: false });
      expect(await follow(refunded)).toEqual(HAS_NONE);
      await sales.dispute(refunded, { id, status: 'lost', taken: false });
      expect(await follow(refunded)).toEqual(HAS_NONE);
      expect(await stands(refunded)).toMatchObject(['refunded', 'revoked', expect.any(Date)]);

      // The bank was faster than our refund: now it is for the bank to say.
      const refund = await sales.refund(waiting, { status: 'pending' });
      await follow(waiting);
      const disputeId = await sales.dispute(waiting);
      expect(await follow(waiting)).toMatchObject({ change: 'disputed' });
      await sales.sentBack(refund);
      await sales.dispute(waiting, { id: disputeId, status: 'won', taken: false });
      expect(await follow(waiting)).toEqual({ ...HAS_IT, change: 'restored' });
    });

    it('goes back to an order of which a part was refunded', async () => {
      const order = await sales.sale();
      await sales.refund(order, { cents: 500n });
      await follow(order);
      const id = await sales.dispute(order, { cents: 2499n });
      expect(await follow(order)).toMatchObject({ change: 'disputed' });
      await sales.dispute(order, { id, cents: 2499n, status: 'won', taken: false });
      expect(await follow(order)).toMatchObject({ change: 'restored' });
      expect(await stands(order)).toEqual(['partially_refunded', 'active', null]);
    });

    it('is not given a second time to somebody who bought it again after we had lost', async () => {
      const order = await sales.sale();
      const id = await sales.dispute(order, { status: 'lost' });
      await follow(order);
      const again = await sales.sale({ buyer: { userId: order.buyerUserId } });
      await sales.dispute(order, { id, status: 'won', taken: false });
      expect(await follow(order)).toEqual(HAS_NONE);
      expect(await stands(order)).toMatchObject(['dispute_lost', 'revoked', expect.any(Date)]);
      expect(await stands(again)).toEqual(['paid', 'active', null]);
    });

    it('has nothing to do with a second payment that was disputed', async () => {
      const order = await sales.sale();
      const paymentIntentId = 'pi_second_disputed';
      await sales.app.begin((tx) =>
        recordSecondPayment(tx, {
          ...{ orderId: order.orderId, paymentIntentId, chargeId: 'ch_second_disputed' },
          ...{ totalCents: 2999n, taxCents: 0n, paidAt: sales.now },
        }),
      );
      await sales.dispute(order, { secondPaymentId: paymentIntentId, status: 'lost' });
      expect(await follow(order)).toEqual(HAS_IT);
    });
  });

  it('says nothing of an order that nobody paid', async () => {
    const open = await sales.paid({ status: 'created' });
    expect(await follow(open)).toEqual(HAS_NONE);
    expect(await follow({ ...open, orderId: randomUUID() })).toEqual(HAS_NONE);
  });
});
