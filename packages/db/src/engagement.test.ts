import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { recordJoinClick } from './engagement';
import { useMigratedDatabase } from './test-helpers';

/** A press of a `/join` sign-in button (plan 11.2, 11.7, T34), as the app role. */
describe('join clicks', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  const NOW = new Date('2027-01-10T12:00:00Z');

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  /** A lead with E1 sent from the seeded E1 variant, approved. */
  async function leadWithE1(email: string, status = 'in_sequence') {
    const [lead] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
      VALUES (${email}, ${email}, gen_random_uuid(), true, ${status}) RETURNING id
    `;
    const [variant] = await db.sql<{ id: string }[]>`
      SELECT id FROM message_variants WHERE step = 'e1' ORDER BY created_at LIMIT 1
    `;
    const [message] = await db.sql<{ id: string }[]>`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, variant_id,
                            idempotency_key, sent_at)
      VALUES (${email}, ${lead?.id ?? ''}, 'sequence', 1, 'lead.e1', ${variant?.id ?? null},
              ${`sequence:${lead?.id ?? ''}:1`}, ${new Date('2027-01-09T09:00:00Z')})
      RETURNING id
    `;
    return { leadId: lead?.id ?? '', messageId: message?.id ?? '', variantId: variant?.id ?? '' };
  }

  const events = (leadId: string) =>
    db.sql<{ event: string; source: string; variant_id: string | null; occurred_at: Date }[]>`
      SELECT event, source, variant_id, occurred_at FROM funnel_events
      WHERE subject_id = ${leadId} AND event = 'lead.engaged'
    `;

  it('engages the lead once, credited to its email’s variant, and stops its sequence', async () => {
    const { leadId, messageId, variantId } = await leadWithE1('click@example.com');
    expect(await recordJoinClick(app, { leadId, messageId, now: NOW })).toBe('recorded');
    expect(await events(leadId)).toEqual([
      { event: 'lead.engaged', source: 'join_click', variant_id: variantId, occurred_at: NOW },
    ]);
    const [lead] = await db.sql<{ status: string; stop: string | null }[]>`
      SELECT status, lead_sequence_stop(id) AS stop FROM leads WHERE id = ${leadId}
    `;
    expect(lead).toEqual({ status: 'engaged', stop: 'engaged' });
    // A second press, or two at once, records nothing more.
    const again = await Promise.all([
      recordJoinClick(app, { leadId, messageId, now: NOW }),
      recordJoinClick(app, { leadId, messageId, now: NOW }),
    ]);
    expect(again).toEqual(['already_engaged', 'already_engaged']);
    expect(await events(leadId)).toHaveLength(1);
  });

  it('records two presses at once as one', async () => {
    const { leadId, messageId } = await leadWithE1('race@example.com');
    const results = await Promise.all([
      recordJoinClick(app, { leadId, messageId, now: NOW }),
      recordJoinClick(app, { leadId, messageId, now: NOW }),
    ]);
    expect(results.sort()).toEqual(['already_engaged', 'recorded']);
    expect(await events(leadId)).toHaveLength(1);
  });

  it('keeps a stopped lead’s status, and ignores a message that is not the lead’s', async () => {
    const stopped = await leadWithE1('gone@example.com', 'unsubscribed');
    const other = await leadWithE1('other@example.com');
    expect(
      await recordJoinClick(app, { leadId: stopped.leadId, messageId: other.messageId, now: NOW }),
    ).toBe('recorded');
    const [lead] = await db.sql<{ status: string }[]>`
      SELECT status FROM leads WHERE id = ${stopped.leadId}
    `;
    expect(lead?.status).toBe('unsubscribed');
    expect((await events(stopped.leadId))[0]?.variant_id).toBeNull();
  });

  it('says so for a lead that does not exist', async () => {
    expect(
      await recordJoinClick(app, {
        leadId: '01900000-0000-7000-8000-000000000999',
        messageId: '01900000-0000-7000-8000-000000000998',
        now: NOW,
      }),
    ).toBe('unknown_lead');
  });
});
