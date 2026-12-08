import { terms } from '@sp/config';
import type postgres from 'postgres';

import { withAudit } from './audit';

/**
 * Message variants and their approval (plan 11.6, T34, P25; design 7.2 Variant review): up to
 * three founder-approved variants per step, drafts beside them, each change by a founder with a
 * reason and an audit row. What a variant may say is checked before approval by `checkVariant` in
 * @sp/emails; the database holds the shape (migrations 0010, 0026).
 */

export type VariantStatus = 'draft' | 'approved' | 'retired';

export interface Variant {
  id: string;
  step: string;
  slot: number;
  subject: string;
  preheader: string | null;
  body: string;
  signature: string | null;
  status: VariantStatus;
  approvedBy: string | null;
  approvedAt: Date | null;
  createdAt: Date;
  /** Sent messages that used it. */
  sends: number;
  /** Of those, how many got a fast signal (T34): engagement or a code within the window. */
  fastSignals: number;
  /** Of those, how many led to an unsubscribe or a complaint within the window (P25 harm). */
  harms: number;
}

interface VariantRowDb {
  id: string;
  step: string;
  slot: number;
  subject_template: string;
  preheader_template: string | null;
  body_template: string;
  signature: string | null;
  status: VariantStatus;
  approved_by: string | null;
  approved_at: Date | null;
  created_at: Date;
  sends: number;
  fast_signals: number;
  harms: number;
}

const toVariant = (row: VariantRowDb): Variant => ({
  id: row.id,
  step: row.step,
  slot: row.slot,
  subject: row.subject_template,
  preheader: row.preheader_template,
  body: row.body_template,
  signature: row.signature,
  status: row.status,
  approvedBy: row.approved_by,
  approvedAt: row.approved_at,
  createdAt: row.created_at,
  sends: row.sends,
  fastSignals: row.fast_signals,
  harms: row.harms,
});

/**
 * Every variant with its results, or one by ID. A send counts toward the fast-signal rate when its
 * lead or creator engaged or got a code within `fast_signal_hours` of it (T34), and toward the harm
 * rate when its recipient unsubscribed or complained in that window (P25).
 */
async function selectVariants(
  sql: postgres.Sql | postgres.TransactionSql,
  id: string | null,
  windowHours: number,
): Promise<Variant[]> {
  const rows = await sql<VariantRowDb[]>`
    WITH sent AS (
      SELECT m.id, m.variant_id, m.sent_at, m.lead_id, m.creator_id,
             coalesce(l.email_normalized, u.email_normalized, m.recipient) AS email_normalized
      FROM messages m
      LEFT JOIN leads l ON l.id = m.lead_id
      LEFT JOIN creators c ON c.id = m.creator_id
      LEFT JOIN users u ON u.id = c.user_id
      WHERE m.sent_at IS NOT NULL AND m.variant_id IS NOT NULL
        AND (${id}::uuid IS NULL OR m.variant_id = ${id}::uuid)
    )
    SELECT v.id, v.step, v.slot, v.subject_template, v.preheader_template, v.body_template,
           v.signature, v.status, v.approved_by, v.approved_at, v.created_at,
           count(s.id)::int AS sends,
           count(s.id) FILTER (WHERE EXISTS (
             SELECT 1 FROM funnel_events f
             WHERE f.subject_id IN (s.lead_id, s.creator_id)
               AND f.event IN ('lead.engaged', 'creator.code_issued')
               AND f.occurred_at >= s.sent_at
               AND f.occurred_at < s.sent_at + make_interval(hours => ${windowHours})
           ))::int AS fast_signals,
           count(s.id) FILTER (WHERE EXISTS (
             SELECT 1 FROM suppressions x
             WHERE x.email_normalized = s.email_normalized
               AND x.reason IN ('unsubscribe', 'complaint')
               AND x.created_at >= s.sent_at
               AND x.created_at < s.sent_at + make_interval(hours => ${windowHours})
           ))::int AS harms
    FROM message_variants v
    LEFT JOIN sent s ON s.variant_id = v.id
    WHERE ${id}::uuid IS NULL OR v.id = ${id}::uuid
    GROUP BY v.id
    ORDER BY v.step, v.created_at, v.id
  `;
  return rows.map(toVariant);
}

/** Every variant, by step and age, with its results (design 7.2 Variant review). */
export function listVariants(
  sql: postgres.Sql,
  windowHours: number = terms.fast_signal_hours,
): Promise<Variant[]> {
  return selectVariants(sql, null, windowHours);
}

/** One variant with its results, or null. */
export async function getVariant(
  sql: postgres.Sql | postgres.TransactionSql,
  id: string,
  windowHours: number = terms.fast_signal_hours,
): Promise<Variant | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  return (await selectVariants(sql, id, windowHours))[0] ?? null;
}

/** A change a variant's state does not allow. */
export class VariantStateError extends Error {
  constructor(
    readonly code: 'not_found' | 'not_draft' | 'full' | 'retired',
    message: string,
  ) {
    super(message);
    this.name = 'VariantStateError';
  }
}

export interface VariantChange {
  founderId: string;
  reason: string;
  now?: Date;
}

/** A variant as its audit row shows it. */
const audited = (v: Variant | VariantRowDb) =>
  'subject_template' in v
    ? {
        step: v.step,
        slot: v.slot,
        status: v.status,
        subject: v.subject_template,
        preheader: v.preheader_template,
        body: v.body_template,
        signature: v.signature,
      }
    : {
        step: v.step,
        slot: v.slot,
        status: v.status,
        subject: v.subject,
        preheader: v.preheader,
        body: v.body,
        signature: v.signature,
      };

/** Takes the step's lock, so two approvals of one step are decided one after the other. */
const lockStep = (tx: postgres.TransactionSql, step: string) =>
  tx`SELECT pg_advisory_xact_lock(hashtext(${`message_variants:${step}`}))`;

/**
 * Saves a draft: a new one for `step` when no ID is given (a founder's rewrite), or new wording for
 * an existing draft. An approved or retired variant never changes; write a new draft instead.
 */
export async function saveVariantDraft(
  sql: postgres.Sql,
  input: { id?: string; step: string; subject: string; preheader: string; body: string },
  change: VariantChange,
): Promise<Variant> {
  const id = await withAudit<string>(
    sql,
    {
      actor: `founder:${change.founderId}`,
      action: input.id ? 'message_variant.edit_draft' : 'message_variant.new_draft',
      entity: input.id ? `message_variant:${input.id}` : `message_variant:${input.step}`,
      reason: change.reason,
      ...(change.now ? { now: change.now } : {}),
    },
    async (tx) => {
      if (!input.id) {
        const [row] = await tx<VariantRowDb[]>`
          INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
          VALUES (${input.step}, 1, ${input.subject}, ${input.preheader}, ${input.body})
          RETURNING id, step, slot, subject_template, preheader_template, body_template, signature,
                    status, approved_by, approved_at, created_at, 0 AS sends, 0 AS fast_signals, 0 AS harms
        `;
        if (!row) throw new Error('the draft was not written');
        return { before: null, after: audited(row), result: row.id };
      }
      const [before] = await tx<VariantRowDb[]>`
        SELECT id, step, slot, subject_template, preheader_template, body_template, signature,
               status, approved_by, approved_at, created_at, 0 AS sends, 0 AS fast_signals, 0 AS harms
        FROM message_variants WHERE id = ${input.id} FOR UPDATE
      `;
      if (!before) throw new VariantStateError('not_found', 'There is no such variant.');
      if (before.status !== 'draft') {
        throw new VariantStateError(
          'not_draft',
          'Only a draft can be edited. Copy this one to a new draft instead.',
        );
      }
      const [after] = await tx<VariantRowDb[]>`
        UPDATE message_variants
        SET subject_template = ${input.subject}, preheader_template = ${input.preheader},
            body_template = ${input.body}
        WHERE id = ${input.id}
        RETURNING id, step, slot, subject_template, preheader_template, body_template, signature,
                  status, approved_by, approved_at, created_at, 0 AS sends, 0 AS fast_signals, 0 AS harms
      `;
      if (!after) throw new Error('the draft was not written');
      return { before: audited(before), after: audited(after), result: after.id };
    },
  );
  const saved = await getVariant(sql, id);
  if (!saved) throw new Error('the saved draft is gone');
  return saved;
}

/**
 * Approves a draft, signed with the founder's first name, into the step's first free slot (T34:
 * at most `max_variants_per_step` approved per step). Throws `VariantStateError` with `full` when
 * every slot is taken: retire one first.
 */
export async function approveVariant(
  sql: postgres.Sql,
  id: string,
  change: VariantChange & { signature: string },
): Promise<Variant> {
  await withAudit<string>(
    sql,
    {
      actor: `founder:${change.founderId}`,
      action: 'message_variant.approve',
      entity: `message_variant:${id}`,
      reason: change.reason,
      ...(change.now ? { now: change.now } : {}),
    },
    async (tx, now) => {
      const [found] = await tx<
        { step: string }[]
      >`SELECT step FROM message_variants WHERE id = ${id}`;
      if (!found) throw new VariantStateError('not_found', 'There is no such variant.');
      await lockStep(tx, found.step);
      const [before] = await tx<VariantRowDb[]>`
        SELECT id, step, slot, subject_template, preheader_template, body_template, signature,
               status, approved_by, approved_at, created_at, 0 AS sends, 0 AS fast_signals, 0 AS harms
        FROM message_variants WHERE id = ${id} FOR UPDATE
      `;
      if (!before) throw new VariantStateError('not_found', 'There is no such variant.');
      if (before.status !== 'draft') {
        throw new VariantStateError('not_draft', 'Only a draft can be approved.');
      }
      const taken = await tx<{ slot: number }[]>`
        SELECT slot FROM message_variants WHERE step = ${before.step} AND status = 'approved'
      `;
      const used = new Set(taken.map((row) => row.slot));
      const slot = Array.from({ length: terms.max_variants_per_step }, (_, i) => i + 1).find(
        (candidate) => !used.has(candidate),
      );
      if (slot === undefined) {
        throw new VariantStateError(
          'full',
          `Retire one first: at most ${terms.max_variants_per_step} approved per step.`,
        );
      }
      const [after] = await tx<VariantRowDb[]>`
        UPDATE message_variants
        SET slot = ${slot}, signature = ${change.signature}, status = 'approved',
            approved_by = ${change.founderId}, approved_at = ${now}
        WHERE id = ${id}
        RETURNING id, step, slot, subject_template, preheader_template, body_template, signature,
                  status, approved_by, approved_at, created_at, 0 AS sends, 0 AS fast_signals, 0 AS harms
      `;
      if (!after) throw new Error('the approval was not written');
      return { before: audited(before), after: audited(after), result: id };
    },
  );
  const approved = await getVariant(sql, id);
  if (!approved) throw new Error('the approved variant is gone');
  return approved;
}

/** Retires a draft or an approved variant; it is never sent again and stays as a record. */
export async function retireVariant(
  sql: postgres.Sql,
  id: string,
  change: VariantChange,
): Promise<Variant> {
  await withAudit<string>(
    sql,
    {
      actor: `founder:${change.founderId}`,
      action: 'message_variant.retire',
      entity: `message_variant:${id}`,
      reason: change.reason,
      ...(change.now ? { now: change.now } : {}),
    },
    async (tx) => {
      const [before] = await tx<VariantRowDb[]>`
        SELECT id, step, slot, subject_template, preheader_template, body_template, signature,
               status, approved_by, approved_at, created_at, 0 AS sends, 0 AS fast_signals, 0 AS harms
        FROM message_variants WHERE id = ${id} FOR UPDATE
      `;
      if (!before) throw new VariantStateError('not_found', 'There is no such variant.');
      if (before.status === 'retired') {
        throw new VariantStateError('retired', 'This variant is already retired.');
      }
      await tx`UPDATE message_variants SET status = 'retired' WHERE id = ${id}`;
      return {
        before: audited(before),
        after: { ...audited(before), status: 'retired' },
        result: id,
      };
    },
  );
  const retired = await getVariant(sql, id);
  if (!retired) throw new Error('the retired variant is gone');
  return retired;
}
