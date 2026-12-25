import type { Page } from '@playwright/test';
import { seedOrder, seedRefundRequest } from '@sp/db/fixtures';

import { withAdmin } from './db';

/**
 * How far a buyer has got with a refund of the horror game (design 7.2 Refund flow): what our rules
 * offer, once they took it, what they are asked for first, a no, telling us what is wrong, and the
 * library while a person has their request.
 */
export type RefundStep = 'offered' | 'approved' | 'sync' | 'declined' | 'telling' | 'requested';
export const REFUND_STEPS: readonly RefundStep[] = [
  ...(['offered', 'approved', 'sync', 'declined', 'telling', 'requested'] as const),
];

/** Fixed, so that a picture says the same tomorrow. */
const BOUGHT = new Date('2025-09-02T10:00:00Z');

/** The buyer's order for a step, if they have none yet. A long window ends on a fixed day too. */
export async function orderToRefund(userId: string, step: RefundStep): Promise<void> {
  await withAdmin(async (sql) => {
    const [earlier] = await sql`SELECT 1 FROM orders WHERE buyer_user_id = ${userId}`;
    if (earlier) return;
    const order = { buyer: { userId }, at: BOUGHT };
    if (step === 'requested') {
      await seedRefundRequest(sql, order);
      return;
    }
    const open = step === 'offered' || step === 'approved' || step === 'sync';
    const { entitlementId } = await seedOrder(sql, {
      ...order,
      ...(open ? { terms: { refundWindowDays: 3650 } } : {}),
    });
    if (step === 'sync' && entitlementId) await activated(entitlementId, 'Office PC');
  });
}

/** Puts a copy on a computer that has not told us anything since, and can still play offline. */
export const activated = (entitlementId: string, name: string): Promise<string> =>
  withAdmin(async (sql) => {
    const [device] = await sql<{ install: string }[]>`
      INSERT INTO devices (entitlement_id, user_id, game_id, install_id, platform, device_name,
                           first_seen, last_seen)
      SELECT id, user_id, game_id, gen_random_uuid(), 'windows', ${name},
             now() - interval '5 days', now() - interval '3 days'
      FROM entitlements WHERE id = ${entitlementId}
      RETURNING install_id AS install
    `;
    await sql`
      INSERT INTO licence_tokens (jti, kid, entitlement_id, install_id, issued_at, expires_at)
      VALUES (gen_random_uuid(), 'browser-checks', ${entitlementId}, ${device?.install ?? ''},
              now() - interval '5 days', now() + interval '25 days')
    `;
    return device?.install ?? '';
  });

/** As if they had never asked: every look at a step asks for itself. */
const startOver = (userId: string) =>
  withAdmin((sql) =>
    sql.begin(async (tx) => {
      // What went back stays back, by the database's own rules.
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        DELETE FROM refunds WHERE order_id IN (SELECT id FROM orders WHERE buyer_user_id = ${userId})
      `;
      await tx`
        UPDATE entitlements SET status = 'active', revoked_at = NULL WHERE user_id = ${userId}
      `;
      await tx`UPDATE orders SET status = 'paid' WHERE buyer_user_id = ${userId}`;
    }),
  );

/** Before the page is opened for a step. */
export const beforeRefund = async (userId: string, step: RefundStep): Promise<void> => {
  if (step !== 'requested') await startOver(userId);
};

/** Takes the open dialog to a step. */
export async function refundUntil(page: Page, step: RefundStep): Promise<void> {
  if (step === 'requested') return;
  const dialog = page.getByRole('dialog');
  const answer = (name: string) => dialog.locator(`[data-refund-answer="${name}"]`).waitFor();
  switch (step) {
    case 'sync':
      return answer('sync');
    case 'offered':
      return answer('refund');
    case 'approved':
      await answer('refund');
      await dialog.getByRole('button', { name: /^Refund \$/ }).click();
      return answer('approved');
    default:
      await answer('decline');
      if (step === 'declined') return;
      await dialog.getByRole('button', { name: 'The game doesn’t work' }).click();
      return dialog.getByRole('textbox', { name: 'What goes wrong?' }).waitFor();
  }
}
