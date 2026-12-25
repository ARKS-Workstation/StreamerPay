import { randomUUID } from 'node:crypto';

import { terms } from '@sp/config';
import { describe, expect, it } from 'vitest';

import { asApp, seedCreator, useMigratedDatabase } from './test-helpers';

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
    /** A nudge sent `hours` from now (future times, since a send time cannot be backdated). */
    const nudge = (creatorId: string, hours: number, key: string) => db.sql`
      INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key, sent_at)
      VALUES ('streamer@example.test', ${creatorId}, 'nudge', 'nudge.missing_link', ${key},
        now() + make_interval(hours => ${hours}))
    `;

    it('rejects a second nudge to a creator within 14 days and allows one at day 14', async () => {
      const { creatorId } = await seedCreator(db.sql, 'nudge_gap');
      const base = 10 * 24;
      await nudge(creatorId, base, 'nudge:gap1');
      await expect(nudge(creatorId, base + 13 * 24 + 23, 'nudge:gap2')).rejects.toThrow(
        /messages_one_nudge_per_gap/,
      );
      await expect(nudge(creatorId, base - 9 * 24, 'nudge:gap0')).rejects.toThrow(
        /messages_one_nudge_per_gap/,
      );
      await nudge(creatorId, base + 14 * 24, 'nudge:gap3');
      // Another creator is not affected.
      const other = await seedCreator(db.sql, 'nudge_other');
      await nudge(other.creatorId, base + 24, 'nudge:other');
    });

    it('sets the gate from the sent time itself, whatever the application sends', async () => {
      const { creatorId } = await seedCreator(db.sql, 'nudge_gate');
      const [row] = await db.sql<{ hours: number }[]>`
        INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key, sent_at, gate_until)
        VALUES ('s@example.test', ${creatorId}, 'nudge', 'nudge.stall', 'nudge:gate', now(), now() + interval '1 day')
        RETURNING (extract(epoch FROM gate_until - sent_at) / 3600)::int AS hours
      `;
      expect(row?.hours).toBe(terms.nudge_min_gap_days * 24);
      // A queued nudge (not yet sent) holds no gate.
      await db.sql`
        INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key)
        VALUES ('s@example.test', ${creatorId}, 'nudge', 'nudge.stall', 'nudge:queued')
      `;
    });

    it('keeps 14 whole days whatever the session time zone and its daylight-saving changes', async () => {
      const { creatorId } = await seedCreator(db.sql, 'nudge_dst');
      // Next year's 20 March, a week before Europe's clocks go forward.
      const insert = (key: string, offset: string) =>
        db.sql.begin(async (tx) => {
          await tx`SET LOCAL TimeZone = 'Europe/Stockholm'`;
          await tx`
            INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key, sent_at)
            VALUES ('s@example.test', ${creatorId}, 'nudge', 'nudge.stall', ${key},
              make_timestamptz(extract(year FROM now())::int + 1, 3, 20, 12, 0, 0, 'UTC') + ${offset}::interval)
          `;
        });
      await insert('nudge:dst1', '0 hours');
      await expect(insert('nudge:dst2', '335 hours')).rejects.toThrow(/messages_one_nudge_per_gap/);
      await insert('nudge:dst3', '336 hours');
    });

    it('refuses a backdated nudge, and a provider ID without a send time', async () => {
      const { creatorId } = await seedCreator(db.sql, 'nudge_back');
      await expect(nudge(creatorId, -15 * 24, 'nudge:back')).rejects.toThrow(
        /cannot be in the past/,
      );
      await expect(
        db.sql`
          INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key, provider_id)
          VALUES ('s@example.test', ${creatorId}, 'nudge', 'nudge.stall', 'nudge:unsent', 're_abc')
        `,
      ).rejects.toThrow(/messages_check/);
    });

    it('records a cancelled queued nudge, which can then never be sent', async () => {
      const { creatorId } = await seedCreator(db.sql, 'nudge_cancel');
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key)
        VALUES ('s@example.test', ${creatorId}, 'nudge', 'nudge.stall', 'nudge:cancel') RETURNING id
      `;
      // A cancellation says why (0025).
      await expect(
        db.sql`UPDATE messages SET cancelled_at = now() WHERE id = ${row?.id ?? ''}`,
      ).rejects.toThrow(/messages_cancel_reason/);
      await expect(
        db.sql`
          UPDATE messages SET cancelled_at = now(), cancel_reason = 'lost_interest'
          WHERE id = ${row?.id ?? ''}
        `,
      ).rejects.toThrow(/messages_cancel_reason_check/);
      await db.sql`
        UPDATE messages SET cancelled_at = now(), cancel_reason = 'streamer_action'
        WHERE id = ${row?.id ?? ''}
      `;
      await expect(
        db.sql`UPDATE messages SET sent_at = now() WHERE id = ${row?.id ?? ''}`,
      ).rejects.toThrow(/a sent or cancelled message is a record/);
      // Its reason is part of the record.
      await expect(
        db.sql`UPDATE messages SET cancel_reason = 'refused' WHERE id = ${row?.id ?? ''}`,
      ).rejects.toThrow(/a sent or cancelled message is a record/);
    });

    it('sends launch emails to viewers, never filed under a creator', async () => {
      const { creatorId } = await seedCreator(db.sql, 'launch_c');
      await expect(
        db.sql`
          INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key)
          VALUES ('viewer@example.test', ${creatorId}, 'launch', 'launch.horror', 'launch:x')
        `,
      ).rejects.toThrow(/messages_check/);
      await db.sql`
        INSERT INTO messages (recipient, kind, template_id, idempotency_key)
        VALUES ('viewer@example.test', 'launch', 'launch.horror', 'launch:y')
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
      SELECT email, id, 'sequence', ${step}, ${`e${step}`}, ${`sequence:${leadId}:${step}:${randomUUID()}`}
      FROM leads WHERE id = ${leadId}
    `;

    it("AT-47 (database half) rejects a fourth email in a lead's sequence and any step twice", async () => {
      const leadId = await lead('seq_four');
      for (const step of [1, 2, 3]) await sequence(leadId, step);
      await expect(sequence(leadId, 4)).rejects.toThrow(/messages_sequence_step_check/);
      await expect(sequence(leadId, 2)).rejects.toThrow(/messages_lead_id_sequence_step_key/);
      expect(terms.pre_engagement_max_emails).toBe(3);
    });

    it('AT-47 (database half) lets a refused step be tried again, never a second one that goes', async () => {
      const leadId = await lead('seq_refused');
      await sequence(leadId, 1);
      await db.sql`
        UPDATE messages SET cancelled_at = now(), cancel_reason = 'refused'
        WHERE lead_id = ${leadId} AND sequence_step = 1
      `;
      // The refused try was never received: another try at the step is allowed.
      await sequence(leadId, 1);
      await expect(sequence(leadId, 1)).rejects.toThrow(/messages_lead_id_sequence_step_key/);
      // A step cancelled for any other reason still counts as the lead's.
      await sequence(leadId, 2);
      await db.sql`
        UPDATE messages SET cancelled_at = now(), cancel_reason = 'streamer_action'
        WHERE lead_id = ${leadId} AND sequence_step = 2
      `;
      await expect(sequence(leadId, 2)).rejects.toThrow(/messages_lead_id_sequence_step_key/);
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
      INSERT INTO message_variants (step, slot, subject_template, preheader_template,
                                    body_template, signature)
      VALUES (${step}, ${slot}, 'Subject', 'Preheader', 'Body {{per_sale.horror}}', 'Alex')
      RETURNING id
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
      ).rejects.toThrow(/approved variant's wording and approval are fixed/);
      await db.sql`UPDATE message_variants SET status = 'retired' WHERE id = ${id}`;
      await expect(
        db.sql`UPDATE message_variants SET status = 'approved' WHERE id = ${id}`,
      ).rejects.toThrow(/a retired variant stays retired/);
      await expect(
        asApp(db.sql, (tx) => tx`DELETE FROM message_variants WHERE id = ${id}`),
      ).rejects.toThrow(/permission denied/);
    });

    it('approves a variant only with its preheader and signature, which are then fixed (0026)', async () => {
      const f = await founder('signed');
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO message_variants (step, slot, subject_template, body_template)
        VALUES ('nudge_signed', 1, 'Subject', 'Body') RETURNING id
      `;
      const id = row?.id ?? '';
      const approve = () =>
        db.sql`UPDATE message_variants SET status = 'approved', approved_by = ${f}, approved_at = now() WHERE id = ${id}`;
      await expect(approve()).rejects.toThrow(/message_variants_approved_complete/);
      await db.sql`UPDATE message_variants SET preheader_template = 'One more line.' WHERE id = ${id}`;
      await expect(approve()).rejects.toThrow(/message_variants_approved_complete/);
      // A first name: letters, with spaces, dots, hyphens or apostrophes after the first.
      await expect(
        db.sql`UPDATE message_variants SET signature = '{{name}}' WHERE id = ${id}`,
      ).rejects.toThrow(/message_variants_signature_check/);
      for (const name of ['Björn', 'Åsa', 'Zoë', 'Anna-Lena', 'Jo O’Neil'.replace('’', "'")]) {
        await db.sql`UPDATE message_variants SET signature = ${name} WHERE id = ${id}`;
      }
      await expect(
        db.sql`UPDATE message_variants SET signature = 'Alex2' WHERE id = ${id}`,
      ).rejects.toThrow(/message_variants_signature_check/);
      await approve();
      for (const change of [
        db.sql`UPDATE message_variants SET signature = 'Alex' WHERE id = ${id}`,
        db.sql`UPDATE message_variants SET preheader_template = 'Another line.' WHERE id = ${id}`,
      ]) {
        await expect(change).rejects.toThrow(/wording and approval are fixed/);
      }
    });
  });

  describe('review of M0.15', () => {
    it('never lets an approved variant go back to draft or change its approval', async () => {
      const f = await founder('back_draft');
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO message_variants (step, slot, subject_template, preheader_template,
                                      body_template, signature, status, approved_by, approved_at)
        VALUES ('e3', 1, 'S', 'P', 'B', 'Alex', 'approved', ${f}, now()) RETURNING id
      `;
      const id = row?.id ?? '';
      await expect(
        db.sql`UPDATE message_variants SET status = 'draft', approved_by = NULL, approved_at = NULL WHERE id = ${id}`,
      ).rejects.toThrow(/cannot go back to draft/);
      const other = await founder('back_draft2');
      await expect(
        db.sql`UPDATE message_variants SET approved_by = ${other} WHERE id = ${id}`,
      ).rejects.toThrow(/wording and approval are fixed/);
    });

    it("keeps a sent message's idempotency key, so the same key cannot be sent again", async () => {
      const { creatorId } = await seedCreator(db.sql, 'rv_key');
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key, sent_at)
        VALUES ('s@example.test', ${creatorId}, 'recap', 'recap.daily', 'recap:rv:2027-05-01', now()) RETURNING id
      `;
      await expect(
        db.sql`UPDATE messages SET idempotency_key = 'recap:rv:old' WHERE id = ${row?.id ?? ''}`,
      ).rejects.toThrow(/a sent or cancelled message is a record/);
    });

    it("keeps one lead per address, fixes a lead's address, and sends a sequence only to it", async () => {
      const leadId = await lead('rv_addr');
      await expect(
        db.sql`
          INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok)
          VALUES ('rv_addr@lead.test', 'other-form@lead.test', ${randomUUID()}, true)
        `,
      ).rejects.toThrow(/leads_email_key/);
      await expect(
        asApp(
          db.sql,
          (tx) => tx`UPDATE leads SET email_normalized = 'zzz@old.test' WHERE id = ${leadId}`,
        ),
      ).rejects.toThrow(/permission denied/);
      await asApp(db.sql, (tx) => tx`UPDATE leads SET status = 'in_sequence' WHERE id = ${leadId}`);
      await expect(
        db.sql`
          INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key)
          VALUES ('someone-else@lead.test', ${leadId}, 'sequence', 1, 'e1', 'sequence:rv_addr:1')
        `,
      ).rejects.toThrow(/messages_sequence_recipient/);
    });

    it("stores a reply only as ciphertext and the classifier's fixed answer", async () => {
      const leadId = await lead('rv_reply');
      const reply = (key: string, body: Buffer, classification: unknown) => db.sql`
        INSERT INTO inbound_replies (sender, lead_id, provider_message_id, body_encrypted, body_key_version,
          classification, model)
        VALUES ('rv_reply@lead.test', ${leadId}, ${key}, ${body}, 1, ${db.sql.json(classification as never)}, 'claude-opus-5-5')
      `;
      await expect(reply('r1', Buffer.from('hi'), { category: 'other' })).rejects.toThrow(
        /inbound_replies_body_encrypted_check/,
      );
      await expect(
        reply('r2', Buffer.alloc(40, 1), { category: 'other', body: 'the full reply text' }),
      ).rejects.toThrow(/inbound_replies_classification_check/);
      await expect(
        reply('r3', Buffer.alloc(40, 1), { category: 'other', summary: 'x'.repeat(201) }),
      ).rejects.toThrow(/inbound_replies_classification_check/);
      await reply('r4', Buffer.alloc(40, 1), {
        category: 'interested',
        channel_urls: ['https://twitch.tv/x'],
        question_topics: [],
        needs_human: false,
        confidence: 'high',
        summary: 'Wants to join.',
      });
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
    ).rejects.toThrow(/a sent or cancelled message is a record/);
    await expect(
      db.sql`UPDATE messages SET recipient = 'x@example.test' WHERE id = ${id}`,
    ).rejects.toThrow(/a sent or cancelled message is a record/);
    await expect(asApp(db.sql, (tx) => tx`DELETE FROM messages WHERE id = ${id}`)).rejects.toThrow(
      /permission denied/,
    );
  });

  it('never lets the application lift a suppression without a record of why (0067)', async () => {
    await asApp(db.sql, async (tx) => {
      await tx`INSERT INTO suppressions (email_normalized, reason, source) VALUES ('gone@lead.test', 'unsubscribe', 'unsubscribe_link')`;
    });
    await db.sql`INSERT INTO suppressions (email_normalized, reason, source) VALUES ('gone@lead.test', 'bounce', 'resend:evt_1')`;
    await expect(asApp(db.sql, (tx) => tx`DELETE FROM suppressions`)).rejects.toThrow(
      /a block is lifted only on record, and an unsubscribe never/,
    );
    // Only an unsubscribe may become stricter (0019); a bounce stays a bounce.
    await expect(
      asApp(db.sql, (tx) => tx`UPDATE suppressions SET reason = 'manual'`),
    ).rejects.toThrow(/only moves from unsubscribe/);
    await expect(
      asApp(db.sql, (tx) => tx`UPDATE suppressions SET email_normalized = 'other@lead.test'`),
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
    await expect(lead('dup')).rejects.toThrow(/leads_email(_normalized)?_key/);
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
        VALUES ('reply@lead.test', ${leadId}, 'msg_1', ${Buffer.alloc(40, 7)}, 1)
      `;
    });
    const columns = await db.sql<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'inbound_replies' AND column_name LIKE 'body%'
      ORDER BY column_name
    `;
    expect(columns.map((c) => c.column_name)).toEqual(['body_encrypted', 'body_key_version']);
  });
});
