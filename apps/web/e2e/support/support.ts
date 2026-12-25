import { randomUUID } from 'node:crypto';

import { openQueueItems, sendSupportRequest } from '@sp/db';
import { seedOrder } from '@sp/db/fixtures';
import type { SupportTopic } from '@sp/domain';

import { withAdmin } from './db';
import { sealing } from './replies';

/** Somebody who bought the horror game and may write to support (plan 14.1). */
export interface SupportBuyer {
  email: string;
  userId: string;
  orderId: string;
}

/**
 * The buyer with this address, who has the horror game since a fixed day, on two computers. One of
 * them has crashed, and the game sent no log with it. `id` is the order's, where a picture shows it.
 */
export function supportBuyer(email: string, id?: string): Promise<SupportBuyer> {
  return withAdmin(async (sql) => {
    const [known] = await sql<{ userId: string; orderId: string }[]>`
      SELECT o.buyer_user_id AS "userId", o.id AS "orderId"
      FROM orders o JOIN users u ON u.id = o.buyer_user_id WHERE u.email = ${email}
    `;
    // A server kept between local runs has them already.
    if (known) return { email, ...known };
    const at = new Date('2025-09-02T10:00:00Z');
    const order = await seedOrder(sql, { buyer: { email }, at, ...(id ? { id } : {}) });
    await sql`UPDATE users SET created_at = ${at} WHERE id = ${order.buyerUserId}`;
    for (const [name, day] of [
      ['Attic PC', '2025-09-05'],
      ['Laptop', '2025-09-03'],
    ] as const) {
      const installId = randomUUID();
      const seen = new Date(`${day}T18:00:00Z`);
      await sql`
        INSERT INTO devices (install_id, user_id, game_id, platform, entitlement_id, device_name,
                             first_seen, last_seen)
        VALUES (${installId}, ${order.buyerUserId}, ${order.gameId}, 'windows',
                ${order.entitlementId}, ${name}, ${at}, ${seen})
      `;
      if (name === 'Laptop') continue;
      await sql`
        INSERT INTO crash_reports (id, game_id, install_id, version, platform, signature_hash,
                                   occurred_at, created_at)
        VALUES (${randomUUID()}, ${order.gameId}, ${installId}, '1.0.2', 'windows',
                ${'5c'.repeat(32)}, ${seen}, ${seen})
      `;
    }
    return { email, userId: order.buyerUserId, orderId: order.orderId };
  });
}

/** Sends a message to support as the form does, and returns its item in the queue. */
export async function writeToSupport(
  { userId, orderId }: SupportBuyer,
  text: string,
  {
    topic = 'not_working',
    withDetails = false,
    now = new Date(),
    reference,
  }: {
    topic?: SupportTopic;
    withDetails?: boolean;
    now?: Date;
    /** The same in every picture. */
    reference?: string;
  } = {},
): Promise<{ itemId: string; threadId: string; reference: string }> {
  return withAdmin(async (sql) => {
    const key = randomUUID();
    const request = { userId, topic, about: orderId, text, withDetails, key };
    const sent = await sendSupportRequest(sql, sealing(), request, now);
    if (sent.status !== 'sent') throw new Error(sent.status);
    if (reference) {
      await sql`DELETE FROM support_threads WHERE reference = ${reference}`;
      await sql`UPDATE support_threads SET reference = ${reference} WHERE id = ${sent.threadId}`;
    }
    const { items } = await openQueueItems(sql, { limit: 1000 });
    const item = items.find(({ subject }) => subject === `support_thread:${sent.threadId}`);
    if (!item) throw new Error('no item');
    return { itemId: item.id, threadId: sent.threadId, reference: reference ?? sent.reference };
  });
}
