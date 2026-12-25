import { describe, expect, it } from 'vitest';

import {
  approveVariant,
  getVariant,
  listVariants,
  retireVariant,
  saveVariantDraft,
  VariantStateError,
} from './variants';
import { seedCreator, useMigratedDatabase } from './test-helpers';

describe('message variants and their approval (plan 11.6, T34, P25)', () => {
  const db = useMigratedDatabase();
  const founder = async (name: string) => {
    const { userId } = await seedCreator(db.sql, name);
    await db.sql`INSERT INTO founders (user_id) VALUES (${userId})`;
    return userId;
  };
  const draft = (step: string, subject = 'Subject') =>
    db.sql<{ id: string }[]>`
      INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
      VALUES (${step}, 1, ${subject}, 'Preheader', 'First.\n\nSecond.') RETURNING id
    `.then(([row]) => row?.id ?? '');
  /** Approves a draft as it stands, as a founder does who has just read it. */
  const approve = async (id: string, change: Parameters<typeof approveVariant>[3]) => {
    const read = await getVariant(db.sql, id);
    if (!read) throw new Error('no such draft');
    return approveVariant(db.sql, id, read, change);
  };
  const audit = (entity: string) =>
    db.sql<{ action: string; actor: string; reason: string; before: unknown; after: unknown }[]>`
      SELECT action, actor, reason, before, after FROM audit_log WHERE entity = ${entity} ORDER BY at, id
    `;

  it('lists the seeded E1 and E2 drafts', async () => {
    const variants = await listVariants(db.sql);
    expect(
      variants.filter((v) => ['e1', 'e2'].includes(v.step)).map((v) => [v.step, v.status]),
    ).toEqual([
      ['e1', 'draft'],
      ['e2', 'draft'],
    ]);
  });

  it('approves into the first free slot, signed and audited, and caps a step at three', async () => {
    const f = await founder('approver');
    const ids = [await draft('cap'), await draft('cap'), await draft('cap'), await draft('cap')];
    const slots: number[] = [];
    for (const id of ids.slice(0, 3)) {
      const approved = await approve(id, {
        founderId: f,
        signature: 'Alex',
        reason: 'Reads well',
      });
      expect(approved).toMatchObject({ status: 'approved', signature: 'Alex', approvedBy: f });
      slots.push(approved.slot);
    }
    expect(slots).toEqual([1, 2, 3]);
    await expect(
      approve(ids[3] ?? '', { founderId: f, signature: 'Alex', reason: 'One more' }),
    ).rejects.toMatchObject({
      code: 'full',
      message: 'Retire one first: at most 3 approved per step.',
    });

    // Retiring one frees its slot for the next approval.
    await retireVariant(db.sql, ids[1] ?? '', { founderId: f, reason: 'Weakest of the three' });
    const fourth = await approve(ids[3] ?? '', {
      founderId: f,
      signature: 'Sam',
      reason: 'Replaces the weakest',
    });
    expect(fourth.slot).toBe(2);

    const rows = await audit(`message_variant:${ids[0] ?? ''}`);
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'message_variant.approve',
        actor: `founder:${f}`,
        reason: 'Reads well',
        before: expect.objectContaining({ status: 'draft', signature: null }),
        after: expect.objectContaining({ status: 'approved', signature: 'Alex', slot: 1 }),
      }),
    ]);
  });

  it('decides two approvals of the last slot one after the other', async () => {
    const f = await founder('racer');
    const [a, b, c, d] = [
      await draft('race'),
      await draft('race'),
      await draft('race'),
      await draft('race'),
    ];
    for (const id of [a, b]) {
      await approve(id ?? '', { founderId: f, signature: 'Alex', reason: 'Go' });
    }
    const results = await Promise.allSettled([
      approve(c ?? '', { founderId: f, signature: 'Alex', reason: 'Race c' }),
      approve(d ?? '', { founderId: f, signature: 'Alex', reason: 'Race d' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find((r) => r.status === 'rejected');
    expect(failed?.status === 'rejected' ? failed.reason : null).toBeInstanceOf(VariantStateError);
  });

  it('approves the wording that the founder read, and no other', async () => {
    const f = await founder('reader');
    const id = await draft('read');
    const read = { subject: 'Subject', preheader: 'Preheader', body: 'First.\n\nSecond.' };
    const change = { founderId: f, signature: 'Alex', reason: 'Reads well' };
    // Another founder saved this in the meantime.
    const words = { subject: 'Subject', preheader: 'Preheader', body: 'First.\n\nThird.' };
    await saveVariantDraft(db.sql, { id, step: 'read', ...words }, { founderId: f, reason: 'No' });
    for (const other of [
      read,
      { ...words, subject: 'Another' },
      { ...words, preheader: null },
      { ...words, body: 'First.\n\nThird. ' },
    ]) {
      await expect(approveVariant(db.sql, id, other, change)).rejects.toMatchObject({
        code: 'changed',
        message: 'Someone changed this draft. Close this and read it again.',
      });
    }
    expect(await getVariant(db.sql, id)).toMatchObject({ status: 'draft', approvedBy: null });
    expect(await approveVariant(db.sql, id, words, change)).toMatchObject({ status: 'approved' });
  });

  it('edits only drafts, writes a founder’s rewrite as a new draft, and audits both', async () => {
    const f = await founder('editor');
    const id = await draft('edit');
    const edited = await saveVariantDraft(
      db.sql,
      { id, step: 'edit', subject: 'New subject', preheader: 'New line.', body: 'A.\n\nB.' },
      { founderId: f, reason: 'Tighter subject' },
    );
    expect(edited).toMatchObject({ subject: 'New subject', status: 'draft' });
    await approve(id, { founderId: f, signature: 'Alex', reason: 'Good' });
    await expect(
      saveVariantDraft(
        db.sql,
        { id, step: 'edit', subject: 'Too late', preheader: 'x', body: 'A.\n\nB.' },
        { founderId: f, reason: 'Change' },
      ),
    ).rejects.toMatchObject({ code: 'not_draft' });
    const rewrite = await saveVariantDraft(
      db.sql,
      { step: 'edit', subject: 'A rewrite', preheader: 'Line.', body: 'A.\n\nB.' },
      { founderId: f, reason: 'Try another angle' },
    );
    expect(rewrite).toMatchObject({ step: 'edit', status: 'draft', subject: 'A rewrite' });
    expect((await audit(`message_variant:${id}`)).map((r) => r.action)).toEqual([
      'message_variant.edit_draft',
      'message_variant.approve',
    ]);
    expect((await audit('message_variant:edit')).map((r) => r.action)).toEqual([
      'message_variant.new_draft',
    ]);
    await expect(
      retireVariant(db.sql, '01900000-0000-7000-8000-000000000000', { founderId: f, reason: 'x' }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('retires a draft that nobody approved, for good', async () => {
    const f = await founder('clearing');
    const id = await draft('unwanted');
    const change = { founderId: f, reason: 'We say it better elsewhere' };
    expect(await retireVariant(db.sql, id, change)).toMatchObject({
      ...{ status: 'retired', approvedBy: null, signature: null },
    });
    await expect(retireVariant(db.sql, id, change)).rejects.toMatchObject({ code: 'retired' });
    await expect(approve(id, { ...change, signature: 'Alex' })).rejects.toMatchObject({
      code: 'not_draft',
    });
  });

  it('counts what became of its emails (T34, P25)', async () => {
    const id = await draft('metrics');
    /** Sends one, and writes down what somebody did after it. */
    const send = async (name: string, reactions: readonly string[], complained = false) => {
      const email = `${name}@example.test`;
      const providerId = `resend-${name}`;
      await db.sql`
        WITH person AS (
          INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok)
          VALUES (${email}, ${email}, gen_random_uuid(), true) RETURNING id
        ), email AS (
          INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, variant_id,
                                idempotency_key, sent_at, provider_id)
          SELECT ${email}, id, 'sequence', 1, 'e1', ${id}, ${`sequence:metrics:${name}`}, now(),
                 ${providerId}
          FROM person RETURNING id
        )
        INSERT INTO message_reactions (message_id, reaction, at)
        SELECT id, reaction, now() FROM email, unnest(${[...reactions]}::text[]) AS reaction
      `;
      if (complained) {
        await db.sql`INSERT INTO email_harm VALUES (${providerId}, 'complaint', now())`;
      }
    };
    await send('quiet', []);
    await send('wrote', ['replied']);
    await send('joined', ['replied', 'signed_in']);
    await send('paused', ['signed_in', 'paused']);
    // An answer that comes with a goodbye is none, and whoever does both left once.
    await send('stop', ['replied', 'unsubscribed']);
    await send('spam', ['unsubscribed'], true);
    // A complaint counts by the email it names, also when the address had been stopped before.
    await send('spam_later', [], true);
    // That an email bounced says nothing about its wording.
    await send('bounced', []);
    await db.sql`INSERT INTO email_harm VALUES ('resend-bounced', 'bounce', now())`;
    // One that waits for its job is no send yet, and one that never went is none at all.
    await db.sql`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, variant_id,
                            idempotency_key, cancelled_at, cancel_reason)
      SELECT recipient, lead_id, kind, 2, 'e2', variant_id, 'sequence:e2:' || id::text,
             CASE WHEN recipient LIKE 'wrote@%' THEN now() END,
             CASE WHEN recipient LIKE 'wrote@%' THEN 'streamer_action' END
      FROM messages WHERE variant_id = ${id} AND recipient IN ('wrote@example.test', 'quiet@example.test')
    `;
    const expected = { sends: 8, fastSignals: 3, harms: 3, pauses: 1 };
    expect(await getVariant(db.sql, id)).toMatchObject(expected);
    expect((await listVariants(db.sql)).find((v) => v.id === id)).toMatchObject(expected);
    expect(await getVariant(db.sql, await draft('unsent'))).toMatchObject({
      ...{ sends: 0, fastSignals: 0, harms: 0, pauses: 0 },
    });
    expect(await getVariant(db.sql, 'not-a-uuid')).toBeNull();
  });
});
