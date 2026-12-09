import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { recordJoinClick, recordLeadEngaged } from './engagement';
import { useMigratedDatabase } from './test-helpers';

/** A press of a `/join` sign-in button and a lead's engagement (plan 11.2, 11.7, T34), as the app role. */
describe('join clicks and engagement', () => {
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

  const events = (leadId: string, event: string) =>
    db.sql<{ source: string; variant_id: string | null; occurred_at: Date }[]>`
      SELECT source, variant_id, occurred_at FROM funnel_events
      WHERE subject_id = ${leadId} AND event = ${event}
    `;
  const lead = async (leadId: string) => {
    const [row] = await db.sql<{ status: string; stop: string | null }[]>`
      SELECT status, lead_sequence_stop(id) AS stop FROM leads WHERE id = ${leadId}
    `;
    return row;
  };

  it('records a press once, with its email’s variant, and leaves the sequence running', async () => {
    const { leadId, messageId, variantId } = await leadWithE1('click@example.com');
    expect(await recordJoinClick(app, { leadId, messageId, now: NOW })).toBe('recorded');
    expect(await events(leadId, 'lead.join_clicked')).toEqual([
      { source: 'join_click', variant_id: variantId, occurred_at: NOW },
    ]);
    // A press is not yet engagement: a lead who turns back at the consent screen gets E2.
    expect(await events(leadId, 'lead.engaged')).toEqual([]);
    expect(await lead(leadId)).toEqual({ status: 'in_sequence', stop: null });
    const again = await Promise.all([
      recordJoinClick(app, { leadId, messageId, now: NOW }),
      recordJoinClick(app, { leadId, messageId, now: NOW }),
    ]);
    expect(again).toEqual(['already_recorded', 'already_recorded']);
    expect(await events(leadId, 'lead.join_clicked')).toHaveLength(1);
  });

  it('engages a lead once at a completed sign-in, credited and stopping its sequence', async () => {
    const { leadId, messageId, variantId } = await leadWithE1('signed.in@example.com');
    const results = await Promise.all([
      recordLeadEngaged(app, { leadId, messageId, source: 'oauth_callback', now: NOW }),
      recordLeadEngaged(app, { leadId, messageId, source: 'oauth_callback', now: NOW }),
    ]);
    expect(results.sort()).toEqual(['already_recorded', 'recorded']);
    expect(await events(leadId, 'lead.engaged')).toEqual([
      { source: 'oauth_callback', variant_id: variantId, occurred_at: NOW },
    ]);
    expect(await lead(leadId)).toEqual({ status: 'engaged', stop: 'engaged' });
    // A later reply changes nothing more.
    expect(await recordLeadEngaged(app, { leadId, source: 'reply_classifier', now: NOW })).toBe(
      'already_recorded',
    );
  });

  it('keeps a stopped lead’s status, and credits no variant for another lead’s email', async () => {
    const stopped = await leadWithE1('gone@example.com', 'unsubscribed');
    const other = await leadWithE1('other@example.com');
    expect(
      await recordLeadEngaged(app, {
        leadId: stopped.leadId,
        messageId: other.messageId,
        source: 'reply_classifier',
        now: NOW,
      }),
    ).toBe('recorded');
    expect((await lead(stopped.leadId))?.status).toBe('unsubscribed');
    expect((await events(stopped.leadId, 'lead.engaged'))[0]?.variant_id).toBeNull();
  });

  it('says so for a lead that does not exist', async () => {
    const missing = {
      leadId: '01900000-0000-7000-8000-000000000999',
      messageId: '01900000-0000-7000-8000-000000000998',
      now: NOW,
    };
    expect(await recordJoinClick(app, missing)).toBe('unknown_lead');
    expect(await recordLeadEngaged(app, { ...missing, source: 'oauth_callback' })).toBe(
      'unknown_lead',
    );
  });
});
