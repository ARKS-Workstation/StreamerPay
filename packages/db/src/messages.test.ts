import { randomUUID } from 'node:crypto';

import { terms } from '@sp/config';
import { describe, expect, it } from 'vitest';

import { asApp, seedCreator, useMigratedDatabase } from './test-helpers.js';

describe('leads and messages (plan 4.1, 4.2, T31, T32, T34)', () => {
  const db = useMigratedDatabase();

  async function lead(name: string): Promise<string> {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, name, import_batch_id, mx_ok)
      VALUES (${`${name}@lead.test`}, ${`${name}@lead.test`}, ${name}, ${randomUUID()}, true)
      RETURNING id
    `;
    return row?.id ?? '';
  }

  async function founder(name: string): Promise<string> {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${`${name}@group.test`}, ${`${name}@group.test`})
      RETURNING id
    `;
    return row?.id ?? '';
  }

  describe('nudges (T32)', () => {
    const nudge = (creatorId: string, sentAt: string, key: string) => db.sql`
      INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key, sent_at)
      VALUES ('streamer@example.test', ${creatorId}, 'nudge', 'nudge.missing_link', ${key}, ${sentAt})
    `;

    it('rejects a second nudge to a creator within 14 days and allows one at day 14', async () => {
      const { creatorId } = await seedCreator(db.sql, 'nudge_gap');
      await nudge(creatorId, '2027-01-01T12:00:00Z', 'nudge:gap1');
      await expect(nudge(creatorId, '2027-01-14T12:00:00Z', 'nudge:gap2')).rejects.toThrow(
        /messages_one_nudge_per_gap/,
      );
      await expect(nudge(creatorId, '2026-12-25T12:00:00Z', 'nudge:gap0')).rejects.toThrow(
        /messages_one_nudge_per_gap/,
      );
      await nudge(creatorId, '2027-01-15T12:00:00Z', 'nudge:gap3');
      // Another creator is not affected.
      const other = await seedCreator(db.sql, 'nudge_other');
      await nudge(other.creatorId, '2027-01-02T12:00:00Z', 'nudge:other');
    });

    it('sets the gate from the sent time itself, whatever the application sends', async () => {
      const { creatorId } = await seedCreator(db.sql, 'nudge_gate');
      const [row] = await db.sql<{ days: number }[]>`
        INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key, sent_at, gate_until)
        VALUES ('s@example.test', ${creatorId}, 'nudge', 'nudge.stall', 'nudge:gate', '2027-02-01T00:00:00Z',
          '2027-02-02T00:00:00Z')
        RETURNING extract(day FROM gate_until - sent_at)::int AS days
      `;
      expect(row?.days).toBe(terms.nudge_min_gap_days);
      // A queued nudge (not yet sent) holds no gate.
      await db.sql`
        INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key)
        VALUES ('s@example.test', ${creatorId}, 'nudge', 'nudge.stall', 'nudge:queued')
      `;
    });

    it('keeps the gap equal to nudge_min_gap_days in @sp/config', async () => {
      const [row] = await db.sql<{ days: number }[]>`SELECT nudge_min_gap_days() AS days`;
      expect(row?.days).toBe(terms.nudge_min_gap_days);
    });
  });

  describe('pre-engagement emails (T31)', () => {
    const sequence = (leadId: string, step: number) => db.sql`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key)
      VALUES ('lead@lead.test', ${leadId}, 'sequence', ${step}, ${`e${step}`}, ${`sequence:${leadId}:${step}:${randomUUID()}`})
    `;

    it("AT-47 (database half) rejects a fourth email in a lead's sequence and any step twice", async () => {
      const leadId = await lead('seq_four');
      for (const step of [1, 2, 3]) await sequence(leadId, step);
      await expect(sequence(leadId, 4)).rejects.toThrow(/messages_sequence_step_check/);
      await expect(sequence(leadId, 2)).rejects.toThrow(/messages_lead_id_sequence_step_key/);
      expect(terms.pre_engagement_max_emails).toBe(3);
    });

    it('ties a sequence email to a lead and every other message to a creator', async () => {
      const leadId = await lead('seq_shape');
      await expect(
        db.sql`
          INSERT INTO messages (recipient, lead_id, kind, template_id, idempotency_key)
          VALUES ('lead@lead.test', ${leadId}, 'service', 'welcome', 'service:x')
        `,
      ).rejects.toThrow(/messages_check/);
      await expect(
        db.sql`
          INSERT INTO messages (recipient, kind, sequence_step, template_id, idempotency_key)
          VALUES ('lead@lead.test', 'sequence', 1, 'e1', 'sequence:none')
        `,
      ).rejects.toThrow(/messages_check/);
    });
  });

  describe('message variants (T34)', () => {
    const variant = (step: string, slot: number) => db.sql<{ id: string }[]>`
      INSERT INTO message_variants (step, slot, subject_template, body_template)
      VALUES (${step}, ${slot}, 'Subject', 'Body {{per_sale_example}}') RETURNING id
    `;

    it('rejects a fourth approved variant for a step', async () => {
      const f = await founder('variants');
      const ids: string[] = [];
      for (const slot of [1, 2, 3]) {
        const [row] = await variant('e1', slot);
        ids.push(row?.id ?? '');
      }
      for (const id of ids) {
        await db.sql`UPDATE message_variants SET status = 'approved', approved_by = ${f}, approved_at = now() WHERE id = ${id}`;
      }
      // A fourth slot does not exist, and a second approved variant cannot share a slot.
      await expect(variant('e1', 4)).rejects.toThrow(/message_variants_slot_check/);
      const [extra] = await variant('e1', 1);
      await expect(
        db.sql`UPDATE message_variants SET status = 'approved', approved_by = ${f}, approved_at = now() WHERE id = ${extra?.id ?? ''}`,
      ).rejects.toThrow(/message_variants_one_approved_per_slot/);
      expect(terms.max_variants_per_step).toBe(3);
    });

    it("fixes an approved variant's wording and keeps a retired one retired", async () => {
      const f = await founder('frozen');
      const [row] = await variant('e2', 1);
      const id = row?.id ?? '';
      await db.sql`UPDATE message_variants SET body_template = 'Draft edit' WHERE id = ${id}`;
      await db.sql`UPDATE message_variants SET status = 'approved', approved_by = ${f}, approved_at = now() WHERE id = ${id}`;
      await expect(
        db.sql`UPDATE message_variants SET body_template = 'Changed' WHERE id = ${id}`,
      ).rejects.toThrow(/approved variant's wording is fixed/);
      await db.sql`UPDATE message_variants SET status = 'retired' WHERE id = ${id}`;
      await expect(
        db.sql`UPDATE message_variants SET status = 'approved' WHERE id = ${id}`,
      ).rejects.toThrow(/a retired variant stays retired/);
      await expect(
        asApp(db.sql, (tx) => tx`DELETE FROM message_variants WHERE id = ${id}`),
      ).rejects.toThrow(/permission denied/);
    });
  });

  it('keeps a sent message as a record, except its provider ID', async () => {
    const { creatorId } = await seedCreator(db.sql, 'sent_rec');
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key, sent_at)
      VALUES ('s@example.test', ${creatorId}, 'service', 'welcome', 'service:sent', now()) RETURNING id
    `;
    const id = row?.id ?? '';
    await db.sql`UPDATE messages SET provider_id = 'resend_123' WHERE id = ${id}`;
    await expect(
      db.sql`UPDATE messages SET provider_id = 'other' WHERE id = ${id}`,
    ).rejects.toThrow(/a sent message is a record/);
    await expect(
      db.sql`UPDATE messages SET recipient = 'x@example.test' WHERE id = ${id}`,
    ).rejects.toThrow(/a sent message is a record/);
    await expect(asApp(db.sql, (tx) => tx`DELETE FROM messages WHERE id = ${id}`)).rejects.toThrow(
      /permission denied/,
    );
  });

  it('never lets the application lift a suppression', async () => {
    await asApp(db.sql, async (tx) => {
      await tx`INSERT INTO suppressions (email_normalized, reason, source) VALUES ('gone@lead.test', 'unsubscribe', 'unsubscribe_link')`;
    });
    await db.sql`INSERT INTO suppressions (email_normalized, reason, source) VALUES ('gone@lead.test', 'bounce', 'resend:evt_1')`;
    await expect(asApp(db.sql, (tx) => tx`DELETE FROM suppressions`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      asApp(db.sql, (tx) => tx`UPDATE suppressions SET reason = 'manual'`),
    ).rejects.toThrow(/permission denied/);
  });

  it('records funnel events that are never changed', async () => {
    const leadId = await lead('funnel');
    await asApp(db.sql, async (tx) => {
      await tx`
        INSERT INTO funnel_events (subject_id, event, occurred_at, source)
        VALUES (${leadId}, 'lead.imported', now(), 'csv_import')
      `;
    });
    await db.sql`INSERT INTO funnel_events (subject_id, event, occurred_at, source) VALUES (${leadId}, 'lead.engaged', now(), 'reply_classifier')`;
    await expect(
      db.sql`INSERT INTO funnel_events (subject_id, event, occurred_at, source) VALUES (${leadId}, 'engaged', now(), 'x')`,
    ).rejects.toThrow(/funnel_events_event_check/);
    await expect(asApp(db.sql, (tx) => tx`DELETE FROM funnel_events`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(db.sql`UPDATE funnel_events SET source = 'x'`).rejects.toThrow(/append-only/);
    await expect(db.sql`DELETE FROM funnel_events`).rejects.toThrow(/append-only/);
  });

  it('keeps one lead per address and links a signed-up lead to its creator', async () => {
    await lead('dup');
    await expect(lead('dup')).rejects.toThrow(/leads_email_normalized_key/);
    const leadId = await lead('converts');
    await expect(
      db.sql`UPDATE leads SET status = 'signed_up' WHERE id = ${leadId}`,
    ).rejects.toThrow(/leads_check/);
    const { creatorId } = await seedCreator(db.sql, 'converts_c');
    await db.sql`UPDATE leads SET status = 'signed_up', creator_id = ${creatorId} WHERE id = ${leadId}`;
  });

  it('stores reply bodies only encrypted, with their key version', async () => {
    const leadId = await lead('reply');
    await asApp(db.sql, async (tx) => {
      await tx`
        INSERT INTO inbound_replies (sender, lead_id, provider_message_id, body_encrypted, body_key_version)
        VALUES ('reply@lead.test', ${leadId}, 'msg_1', ${Buffer.from([1, 2, 3])}, 1)
      `;
    });
    const columns = await db.sql<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'inbound_replies' AND column_name LIKE 'body%'
      ORDER BY column_name
    `;
    expect(columns.map((c) => c.column_name)).toEqual(['body_encrypted', 'body_key_version']);
  });
});
