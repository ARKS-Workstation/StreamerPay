import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { seedOrder } from './fixtures';
import { queueMessage, type TransactionalQueue } from './messages';
import { asApp, seedCreator, useMigratedDatabase } from './test-helpers';

const queue: TransactionalQueue = { send: async () => 'job' };

describe('an email about an order (0111)', () => {
  const db = useMigratedDatabase();
  const buyerOf = async (orderId: string) => {
    const [buyer] = await db.sql<{ email: string }[]>`
      SELECT u.email FROM users u JOIN orders o ON o.buyer_user_id = u.id WHERE o.id = ${orderId}
    `;
    return buyer?.email ?? '';
  };
  const receipt = (orderId: string, recipient: string) => ({
    kind: 'receipt' as const,
    recipient,
    templateId: 'receipt',
    idempotencyKey: `receipt:${orderId}`,
    orderId,
    requestId: 'request',
  });

  it('goes to its buyer, once, and to nobody else', async () => {
    const { orderId } = await seedOrder(db.sql);
    const other = await seedOrder(db.sql);
    await asApp(db.sql, async (tx) => {
      const mail = receipt(orderId, await buyerOf(orderId));
      const first = await queueMessage(tx, queue, mail);
      expect(first.queued).toBe(true);
      expect(await queueMessage(tx, queue, mail)).toEqual({ id: first.id, queued: false });
      expect(
        await tx`SELECT kind, order_id, creator_id FROM messages WHERE id = ${first.id}`,
      ).toEqual([{ kind: 'service', order_id: orderId, creator_id: null }]);
    });
    const strangers = ['someone.else@buyer.test', await buyerOf(other.orderId)];
    for (const stranger of strangers) {
      await expect(
        asApp(db.sql, (tx) => queueMessage(tx, queue, receipt(orderId, stranger))),
      ).rejects.toThrow('own address');
    }
  });

  it('still goes to somebody who deleted their account, until we have no address', async () => {
    const { orderId, buyerUserId } = await seedOrder(db.sql);
    const mail = receipt(orderId, await buyerOf(orderId));
    await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${buyerUserId}`;
    await asApp(db.sql, (tx) => queueMessage(tx, queue, mail));
    await db.sql`UPDATE users SET email = NULL, email_normalized = NULL WHERE id = ${buyerUserId}`;
    await expect(
      asApp(db.sql, (tx) =>
        queueMessage(tx, queue, { ...mail, idempotencyKey: `late:${orderId}` }),
      ),
    ).rejects.toThrow('own address');
  });

  it('is never filed under a streamer, and is no lead mail', async () => {
    const { orderId } = await seedOrder(db.sql);
    const { creatorId } = await seedCreator(db.sql, 'order_mail');
    const mail = receipt(orderId, await buyerOf(orderId));
    await expect(
      asApp(db.sql, (tx) => queueMessage(tx, queue, { ...mail, creatorId })),
    ).rejects.toThrow('messages_order');
    await expect(
      asApp(db.sql, (tx) => queueMessage(tx, queue, { ...mail, kind: 'launch' })),
    ).rejects.toThrow('messages_order');
    // And a service message still has to be about something.
    await expect(
      asApp(db.sql, (tx) => queueMessage(tx, queue, { ...mail, orderId: null })),
    ).rejects.toThrow('messages_check2');
  });

  it('stays about that order once it is sent', async () => {
    const { orderId, buyerUserId } = await seedOrder(db.sql, { game: 'horror' });
    const other = await seedOrder(db.sql, { game: 'cozy', buyer: { userId: buyerUserId } });
    await asApp(db.sql, async (tx) => {
      const { id } = await queueMessage(tx, queue, receipt(orderId, await buyerOf(orderId)));
      await tx`UPDATE messages SET sent_at = now() WHERE id = ${id}`;
      await expect(
        tx.savepoint((sp) => sp`UPDATE messages SET order_id = ${other.orderId} WHERE id = ${id}`),
      ).rejects.toThrow('is a record');
    });
  });
});

describe('a second payment for the same game (0111)', () => {
  const db = useMigratedDatabase();
  /** An order that stands, and one of the same buyer that ran out. */
  const pair = async () => {
    const stands = await seedOrder(db.sql);
    const other = await seedOrder(db.sql, {
      status: 'expired',
      buyer: { userId: stands.buyerUserId },
    });
    return { stands: stands.orderId, other: other.orderId };
  };
  const change = (id: string, set: (tx: postgres.TransactionSql) => postgres.Fragment) =>
    asApp(db.sql, (tx) => tx`UPDATE orders SET ${set(tx)} WHERE id = ${id} RETURNING status`);

  it('names the order that stands and what Stripe charged, and is never paid itself', async () => {
    const { stands, other } = await pair();
    const payment = (tx: postgres.TransactionSql) => tx`
      total_cents = 2999, tax_cents = 0, stripe_payment_intent_id = 'pi_second'
    `;
    await change(other, (tx) => tx`${payment(tx)}, duplicate_of = ${stands}`);
    const refused: ((tx: postgres.TransactionSql) => postgres.Fragment)[] = [
      // Without what was charged, or of itself.
      (tx) => tx`duplicate_of = ${stands}`,
      (tx) => tx`${payment(tx)}, duplicate_of = ${other}`,
      // Paid, or worth something to share.
      (tx) => tx`${payment(tx)}, duplicate_of = ${stands}, status = 'paid', paid_at = now()`,
      (tx) => tx`${payment(tx)}, duplicate_of = ${stands}, fee_cents = 174, n_cents = 2825`,
    ];
    for (const set of refused) await expect(change(other, set)).rejects.toThrow('orders_duplicate');
  });

  it('stays one', async () => {
    const { stands, other } = await pair();
    await db.sql`
      UPDATE orders SET total_cents = 2999, tax_cents = 0, stripe_payment_intent_id = 'pi_second_2',
        duplicate_of = ${stands} WHERE id = ${other}
    `;
    await expect(change(other, (tx) => tx`duplicate_of = NULL`)).rejects.toThrow('stays one');
    const third = await seedOrder(db.sql);
    await expect(change(other, (tx) => tx`duplicate_of = ${third.orderId}`)).rejects.toThrow(
      'stays one',
    );
  });

  it('or any other keeps the payment that its amounts are of', async () => {
    const { orderId } = await seedOrder(db.sql);
    const open = await seedOrder(db.sql, { status: 'created' });
    for (const column of ['stripe_payment_intent_id', 'stripe_charge_id']) {
      const set = (value: string | null) => (tx: postgres.TransactionSql) =>
        tx`${tx(column)} = ${value}`;
      await expect(change(orderId, set(`other_${column}`))).rejects.toThrow('keeps the payment');
      await expect(change(orderId, set(null))).rejects.toThrow('keeps the payment');
      // Until there is one, it may still be told.
      expect(await change(open.orderId, set(`first_${column}`))).toHaveLength(1);
    }
  });
});
