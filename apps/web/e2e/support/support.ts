import { randomUUID } from 'node:crypto';

import {
  endLicence,
  openQueueItems,
  planLicenceEnd,
  sendSupportRequest,
  storeReply,
  type LicenceChange,
} from '@sp/db';
import { seedOrder } from '@sp/db/fixtures';
import type { LicenceBreach, SupportTopic } from '@sp/domain';
import { endedNotice, plannedEndNotice } from '@sp/emails';

import { withAdmin } from './db';
import { sealing } from './replies';
import { OUR_SITE } from './server-env';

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

/** An email of a buyer's to a conversation, as the reply intake takes it in. */
export const writeAgain = (reference: string, text: string) =>
  withAdmin(async (sql) => {
    const [buyer] = await sql<{ email: string }[]>`
      SELECT u.email FROM users u JOIN support_threads t ON t.buyer_user_id = u.id
      WHERE t.reference = ${reference}
    `;
    const words = { subject: `Re: (#${reference})`, text, whole: false, attachments: 0 };
    await storeReply(
      sql,
      { queue: { send: async () => null }, sealing: sealing() },
      {
        ...{ providerMessageId: `e2e:${randomUUID()}`, sender: buyer?.email ?? '' },
        ...{ senderCheck: 'pass', automatic: null, receivedAt: new Date() },
        words: { ...words, quotedFor: [] },
      },
      { requestId: 'e2e', now: new Date() },
    );
  });

const NO_QUEUE = { send: async () => null };
const LICENCE_PLAYER = 'visual.licences@example.test';

/**
 * Somebody with three copies: one that we plan to end since October 2025, one that we ended before
 * that, and a review copy that nobody has anything against. Always the same, for the pictures of
 * their page in the console. Returns their account.
 */
export function personWithGames(founderId: string): Promise<string> {
  return withAdmin(async (sql) => {
    const at = (day: string) => new Date(`${day}T10:00:00Z`);
    const [known] = await sql<
      { id: string }[]
    >`SELECT id FROM users WHERE email = ${LICENCE_PLAYER}`;
    if (known) return known.id;
    const buyer = { email: LICENCE_PLAYER };
    const cozy = await seedOrder(sql, {
      ...{ buyer, game: 'cozy', at: at('2025-08-12'), id: '01989ba0-7a00-7d11-9c53-2f6b8e4a7d02' },
    });
    const userId = cozy.buyerUserId;
    const horror = await seedOrder(sql, {
      ...{ buyer: { userId }, at: at('2025-09-02'), id: '01990a1c-4c80-7b7e-8a44-61d0c92b5e13' },
    });
    await sql`UPDATE users SET created_at = ${at('2025-08-12')} WHERE id = ${userId}`;
    await sql`
      INSERT INTO entitlements (user_id, game_id, kind, created_at)
      SELECT ${userId}, id, 'review', ${at('2025-09-20')} FROM games WHERE slug = 'szr'
    `;
    const change = (licenceId: string, now: Date): LicenceChange => ({
      ...{ licenceId, founderId, reason: 'For the pictures', signature: 'Alex', now },
      ...{ queue: NO_QUEUE, sealing: sealing(), requestId: 'e2e' },
    });
    const plan = (licenceId: string, breach: LicenceBreach, facts: string, now: Date) =>
      planLicenceEnd(sql, {
        ...{ ...change(licenceId, now), breach, pause: false },
        letter: (told) =>
          plannedEndNotice({ ...told, breach, facts, paused: false, origin: OUR_SITE }),
      });
    const ended = cozy.entitlementId ?? '';
    await plan(ended, 'bypass', 'The game started with a changed file.', at('2025-08-20'));
    const [first] = await sql<{ id: string }[]>`
      SELECT id FROM licence_cases WHERE entitlement_id = ${ended}
    `;
    await endLicence(sql, {
      ...{ ...change(ended, at('2025-09-10')), caseId: first?.id ?? '', read: 1, reasons: false },
      letter: (told) => endedNotice({ ...told, words: '', origin: OUR_SITE }),
    });
    const facts = 'The copy with your order number is on a file site.';
    await plan(horror.entitlementId ?? '', 'copies', facts, at('2025-10-01'));
    // The numbers of our conversations are drawn, and stand in what they read.
    const threads = await sql<{ id: string }[]>`
      SELECT id FROM support_threads WHERE buyer_user_id = ${userId} ORDER BY created_at
    `;
    for (const [index, reference] of ['H4P2QX', 'M7T9WB'].entries()) {
      await sql`UPDATE support_threads SET reference = ${reference} WHERE id = ${threads[index]?.id ?? ''}`;
    }
    return userId;
  });
}
