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
import { useSales } from './test-sales';

const SIGNER = 'licence-1a2b3c4d5e6f';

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
    expect(await follow(order)).toEqual({ leaving: false, refunded: false });
    const { id } = await sales.refund(order, { status: 'pending' });
    const decidedAt = sales.later(1);
    expect(await follow(order)).toEqual({ leaving: true, refunded: false });
    expect(await stands(order)).toEqual(['paid', 'revoked', decidedAt]);
    sales.later(1);
    await sales.sql`UPDATE refunds SET status = 'succeeded' WHERE id = ${id}`;
    expect(await follow(order)).toEqual({ leaving: true, refunded: true });
    expect(await follow(order)).toEqual({ leaving: true, refunded: false });
    // It ended when it ended.
    expect(await stands(order)).toEqual(['refunded', 'revoked', decidedAt]);
  });

  it('stays when only a part goes back, or somebody only asked for it', async () => {
    const [part, asked, refused] = [await sales.sale(), await sales.sale(), await sales.sale()];
    await sales.refund(part, { cents: 2998n });
    await sales.refund(asked, { status: 'requested' });
    await sales.refund(refused, { status: 'declined' });
    for (const order of [part, asked, refused]) {
      expect(await follow(order)).toEqual({ leaving: false, refunded: false });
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
});
