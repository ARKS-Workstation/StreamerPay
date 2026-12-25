import { terms } from '@sp/config';
import { isUuid } from '@sp/domain';
import type postgres from 'postgres';

import { withAudit, writeAudit } from './audit';
import type { EvidenceSection } from './queue-kinds';

/**
 * Message variants and their approval (plan 11.6, T34, P25; design 7.2 Variant review): up to
 * three founder-approved variants per step, drafts beside them, each change by a founder with a
 * reason and an audit row. What a variant may say is checked before approval by `checkVariant` in
 * @sp/emails; the database holds the shape (migrations 0010, 0026).
 */

type Sql = postgres.Sql | postgres.TransactionSql;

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
  /** Of those, how many got a fast signal (T34), a reply or a sign-in, and did no harm. */
  fastSignals: number;
  /** Of those, how many led to an unsubscribe or a complaint (P25 harm). */
  harms: number;
  /** Of those, how many led a creator to pause our emails (P25). */
  pauses: number;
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
}

interface VariantResultsDb extends VariantRowDb {
  sends: number;
  fast_signals: number;
  harms: number;
  pauses: number;
}

const toVariant = (row: VariantResultsDb): Variant => ({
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
  pauses: row.pauses,
});

/**
 * What became of the emails sent from variants, a row for each (11.6): it did harm, a creator
 * paused our emails after it, or it was answered, by a reply or a sign-in. A complaint names its
 * email; the rest was written down against it within the 72 hours that it counts for (T34,
 * `recordReaction`).
 */
export const variantEmails = (sql: Sql) => sql`
  SELECT m.variant_id, m.sent_at,
         EXISTS (
           SELECT 1 FROM message_reactions r
           WHERE r.message_id = m.id AND r.reaction = 'unsubscribed'
         ) OR EXISTS (
           SELECT 1 FROM email_harm h
           WHERE h.provider_id = m.provider_id AND h.reason = 'complaint'
         ) AS harmed,
         EXISTS (
           SELECT 1 FROM message_reactions r
           WHERE r.message_id = m.id AND r.reaction = 'paused'
         ) AS paused,
         EXISTS (
           SELECT 1 FROM message_reactions r
           WHERE r.message_id = m.id AND r.reaction IN ('replied', 'signed_in')
         ) AS answered
  FROM messages m
  WHERE m.variant_id IS NOT NULL AND m.sent_at IS NOT NULL
`;

/**
 * Every variant with its results, or one by ID. An answer that came with a request to stop is no
 * success: that email counts as harm alone.
 */
async function selectVariants(sql: Sql, id: string | null): Promise<Variant[]> {
  const rows = await sql<VariantResultsDb[]>`
    SELECT v.id, v.step, v.slot, v.subject_template, v.preheader_template, v.body_template,
           v.signature, v.status, v.approved_by, v.approved_at, v.created_at,
           count(e.variant_id)::int AS sends,
           count(*) FILTER (WHERE e.answered AND NOT e.harmed)::int AS fast_signals,
           count(*) FILTER (WHERE e.harmed)::int AS harms,
           count(*) FILTER (WHERE e.paused)::int AS pauses
    FROM message_variants v
    LEFT JOIN (${variantEmails(sql)}) e ON e.variant_id = v.id
    WHERE ${id}::uuid IS NULL OR v.id = ${id}::uuid
    GROUP BY v.id
    ORDER BY v.step, v.created_at, v.id
  `;
  return rows.map(toVariant);
}

/** Every variant, by step and age, with its results (design 7.2 Variant review). */
export const listVariants = (sql: postgres.Sql): Promise<Variant[]> => selectVariants(sql, null);

/** One variant with its results, or null. */
export async function getVariant(sql: Sql, id: string): Promise<Variant | null> {
  return isUuid(id) ? ((await selectVariants(sql, id))[0] ?? null) : null;
}

/** A variant's wording as the founder queue shows it, and whether it still goes out. */
export async function variantEvidence(sql: Sql, id: string): Promise<EvidenceSection[]> {
  const variant = await getVariant(sql, id);
  if (!variant) return [{ heading: 'The email', text: 'It is no longer here.' }];
  const { step, slot, status, subject, preheader, signature, body } = variant;
  return [
    {
      heading: 'The email',
      rows: [
        { label: 'Step', value: { code: step } },
        {
          label: 'Status',
          value: { text: status === 'approved' ? `Approved, slot ${slot}` : 'Retired' },
        },
        { label: 'Subject', value: { text: subject } },
        { label: 'Preheader', value: { text: preheader ?? 'None' } },
        { label: 'Signed', value: { text: signature ?? 'Nobody' } },
      ],
      text: body,
    },
  ];
}

/** A change a variant's state does not allow. */
export class VariantStateError extends Error {
  constructor(
    readonly code: 'not_found' | 'not_draft' | 'changed' | 'full' | 'retired',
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
                    status, approved_by, approved_at, created_at
        `;
        if (!row) throw new Error('the draft was not written');
        return { before: null, after: audited(row), result: row.id };
      }
      const [before] = await tx<VariantRowDb[]>`
        SELECT id, step, slot, subject_template, preheader_template, body_template, signature,
               status, approved_by, approved_at, created_at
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
                  status, approved_by, approved_at, created_at
      `;
      if (!after) throw new Error('the draft was not written');
      return { before: audited(before), after: audited(after), result: after.id };
    },
  );
  const saved = await getVariant(sql, id);
  if (!saved) throw new Error('the saved draft is gone');
  return saved;
}

/** The words of a variant: all that a founder approves, but for the name that signs it. */
export type VariantWording = Pick<Variant, 'subject' | 'preheader' | 'body'>;

/**
 * Approves a draft, signed with the founder's first name, into the step's first free slot (T34:
 * at most `max_variants_per_step` approved per step). `read` is the wording that the founder read
 * and the check passed: one that another founder has changed since is not approved (`changed`).
 * Throws `VariantStateError` with `full` when every slot is taken: retire one first.
 */
export async function approveVariant(
  sql: postgres.Sql,
  id: string,
  read: VariantWording,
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
               status, approved_by, approved_at, created_at
        FROM message_variants WHERE id = ${id} FOR UPDATE
      `;
      if (!before) throw new VariantStateError('not_found', 'There is no such variant.');
      if (before.status !== 'draft') {
        throw new VariantStateError('not_draft', 'Only a draft can be approved.');
      }
      if (
        before.subject_template !== read.subject ||
        before.preheader_template !== read.preheader ||
        before.body_template !== read.body
      ) {
        throw new VariantStateError(
          'changed',
          'Someone changed this draft. Close this and read it again.',
        );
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
                  status, approved_by, approved_at, created_at
      `;
      if (!after) throw new Error('the approval was not written');
      return { before: audited(before), after: audited(after), result: id };
    },
  );
  const approved = await getVariant(sql, id);
  if (!approved) throw new Error('the approved variant is gone');
  return approved;
}

/** Retires a variant and says what changed, or null when it was retired before. */
async function retire(tx: postgres.TransactionSql, id: string) {
  const [before] = await tx<VariantRowDb[]>`
    SELECT id, step, slot, subject_template, preheader_template, body_template, signature,
           status, approved_by, approved_at, created_at
    FROM message_variants WHERE id = ${id} FOR UPDATE
  `;
  if (!before) throw new VariantStateError('not_found', 'There is no such variant.');
  if (before.status === 'retired') return null;
  await tx`UPDATE message_variants SET status = 'retired' WHERE id = ${id}`;
  return { before: audited(before), after: { ...audited(before), status: 'retired' } };
}

/**
 * Retires a variant for a founder who decides so in the queue (P25), in the transaction of that
 * decision. One that was retired meanwhile stays so.
 */
export async function retireVariantWithin(
  tx: postgres.TransactionSql,
  id: string,
  { founderId, reason, now }: VariantChange & { now: Date },
): Promise<void> {
  const change = await retire(tx, id);
  if (!change) return;
  const actor = `founder:${founderId}`;
  const entity = `message_variant:${id}`;
  await writeAudit(tx, { actor, action: 'message_variant.retire', entity, ...change, reason }, now);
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
      const retired = await retire(tx, id);
      if (!retired) throw new VariantStateError('retired', 'This variant is already retired.');
      return { ...retired, result: id };
    },
  );
  const retired = await getVariant(sql, id);
  if (!retired) throw new Error('the retired variant is gone');
  return retired;
}
