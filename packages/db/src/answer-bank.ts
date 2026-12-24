import { isUuid, uuidv7, type AnswerTopic } from '@sp/domain';
import type postgres from 'postgres';

import { withAudit } from './audit';

/**
 * The founders' answer bank (plan 11.3, P22): what the model may draft an answer to a question
 * from. A founder approves each entry; an approved one never changes, so new wording for it is a
 * draft that takes its place once it is approved itself. Every change has its audit row. What an
 * answer may say is checked before approval by `checkDraft` in @sp/emails; the database holds the
 * rest (migration 0063).
 */

export type BankStatus = 'draft' | 'approved' | 'retired';

export interface BankAnswer {
  id: string;
  topic: AnswerTopic;
  question: string;
  /** With a slot for every figure. */
  answer: string;
  status: BankStatus;
  /** The approved answer whose place it takes. */
  replaces: string | null;
  /** The address of the founder who approved it, while their account exists. */
  approvedBy: string | null;
  approvedAt: Date | null;
  createdAt: Date;
}

/** Every approved answer goes with each question to the model, so their number has an end. */
export const BANK_ANSWERS_MAX = 60;

type Sql = postgres.Sql | postgres.TransactionSql;

const answerColumns = (sql: Sql) => sql`
  b.id, b.topic, b.question, b.answer, b.status, b.replaces,
  (SELECT u.email FROM users u WHERE u.id = b.approved_by AND u.deleted_at IS NULL)
    AS "approvedBy",
  b.approved_at AS "approvedAt", b.created_at AS "createdAt"
`;

/** Every entry, by topic, then the oldest first. */
export async function bankAnswers(sql: Sql): Promise<BankAnswer[]> {
  return sql<BankAnswer[]>`
    SELECT ${answerColumns(sql)} FROM answer_bank b ORDER BY b.topic, b.created_at, b.id
  `;
}

export async function getBankAnswer(sql: Sql, id: string): Promise<BankAnswer | null> {
  if (!isUuid(id)) return null;
  const [row] = await sql<BankAnswer[]>`
    SELECT ${answerColumns(sql)} FROM answer_bank b WHERE b.id = ${id}
  `;
  return row ?? null;
}

/** What the model may draft from, always in the same order, so that its instructions are cached. */
export async function approvedAnswers(
  sql: Sql,
): Promise<Pick<BankAnswer, 'id' | 'topic' | 'question' | 'answer'>[]> {
  return sql<Pick<BankAnswer, 'id' | 'topic' | 'question' | 'answer'>[]>`
    SELECT id, topic, question, answer FROM answer_bank WHERE status = 'approved'
    ORDER BY created_at, id
  `;
}

export type AnswerBankErrorCode =
  | 'not_found'
  /** Only a draft can be edited or approved. */
  | 'not_draft'
  | 'retired'
  /** The answer it would replace is not in use (any more). */
  | 'not_approved'
  /** It says something else than what the founder read. */
  | 'changed'
  | 'full';

/** A change that an entry's state does not allow; nothing was changed. */
export class AnswerBankError extends Error {
  constructor(
    readonly code: AnswerBankErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AnswerBankError';
  }
}

export interface BankChange {
  founderId: string;
  /** Whatever the founder says about it, for the audit log. */
  reason: string | null;
  now?: Date;
}

/** An entry as its audit row shows it. */
const audited = (row: BankAnswer) => ({
  topic: row.topic,
  status: row.status,
  question: row.question,
  answer: row.answer,
  ...(row.replaces ? { replaces: row.replaces } : {}),
});

/** An entry, held for the change. */
async function lockAnswer(tx: postgres.TransactionSql, id: string): Promise<BankAnswer> {
  const locked = isUuid(id)
    ? await tx`SELECT 1 FROM answer_bank WHERE id = ${id} FOR UPDATE`
    : { length: 0 };
  const row = locked.length > 0 ? await getBankAnswer(tx, id) : null;
  if (!row) throw new AnswerBankError('not_found', 'There is no such answer.');
  return row;
}

const entry = (change: BankChange, action: string, id: string) => ({
  actor: `founder:${change.founderId}`,
  action: `answer_bank.${action}`,
  entity: `answer_bank:${id}`,
  reason: change.reason,
  ...(change.now ? { now: change.now } : {}),
});

/**
 * Writes a draft: a new question, new wording for a draft (`id`), or a draft that replaces an
 * approved answer (`replaces`). An answer in use has one replacement in the works at a time: asking
 * for another gives that one the new wording.
 */
export async function saveBankDraft(
  sql: postgres.Sql,
  input: {
    id?: string;
    replaces?: string;
    topic: AnswerTopic;
    question: string;
    answer: string;
  },
  change: BankChange,
): Promise<BankAnswer> {
  const { topic, question, answer } = input;
  const newId = uuidv7();
  const id = await withAudit<string>(
    sql,
    entry(change, input.id ? 'edit_draft' : 'new_draft', input.id ?? input.replaces ?? newId),
    async (tx, now) => {
      let draft = input.id ? await lockAnswer(tx, input.id) : null;
      if (!input.id && input.replaces) {
        // The answer it replaces is held first, so two founders never start two replacements.
        const current = await lockAnswer(tx, input.replaces);
        if (current.status !== 'approved') {
          throw new AnswerBankError('not_approved', 'That answer is no longer in use.');
        }
        const [started] = await tx<{ id: string }[]>`
          SELECT id FROM answer_bank WHERE replaces = ${current.id} AND status = 'draft'
        `;
        if (started) draft = await lockAnswer(tx, started.id);
      }
      if (draft && draft.status !== 'draft') {
        throw new AnswerBankError('not_draft', 'Only a draft can be edited.');
      }
      const [saved] = draft
        ? await tx<{ id: string }[]>`
            UPDATE answer_bank SET topic = ${topic}, question = ${question}, answer = ${answer}
            WHERE id = ${draft.id} RETURNING id
          `
        : await tx<{ id: string }[]>`
            INSERT INTO answer_bank (id, topic, question, answer, replaces, created_at)
            VALUES (${newId}, ${topic}, ${question}, ${answer}, ${input.replaces ?? null}, ${now})
            RETURNING id
          `;
      const after = saved ? await getBankAnswer(tx, saved.id) : null;
      if (!after) throw new Error('the draft was not written');
      return {
        before: draft ? audited(draft) : null,
        after: { id: after.id, ...audited(after) },
        result: after.id,
      };
    },
  );
  const saved = await getBankAnswer(sql, id);
  if (!saved) throw new Error('the saved draft is gone');
  return saved;
}

/**
 * Approves a draft; an answer that it replaces goes out of use in the same moment. `read` is the
 * wording that the founder read and the check passed: one that another founder has changed since is
 * not approved.
 */
export async function approveBankAnswer(
  sql: postgres.Sql,
  id: string,
  read: Pick<BankAnswer, 'question' | 'answer'>,
  change: BankChange,
): Promise<BankAnswer> {
  await withAudit<null>(sql, entry(change, 'approve', id), async (tx, now) => {
    // One approval at a time, for the count.
    await tx`SELECT pg_advisory_xact_lock(hashtext('answer_bank'))`;
    // The answer it replaces is held before the draft, as `saveBankDraft` holds them.
    const replaces = (await getBankAnswer(tx, id))?.replaces;
    if (replaces) await lockAnswer(tx, replaces);
    const before = await lockAnswer(tx, id);
    if (before.status !== 'draft') {
      throw new AnswerBankError('not_draft', 'Only a draft can be approved.');
    }
    if (before.question !== read.question || before.answer !== read.answer) {
      throw new AnswerBankError(
        'changed',
        'Someone changed this answer. Close this and read it again.',
      );
    }
    if (replaces) {
      await tx`
        UPDATE answer_bank SET status = 'retired' WHERE id = ${replaces} AND status = 'approved'
      `;
    }
    const [used] = await tx<{ count: number }[]>`
      SELECT count(*)::int AS count FROM answer_bank WHERE status = 'approved'
    `;
    if ((used?.count ?? 0) >= BANK_ANSWERS_MAX) {
      throw new AnswerBankError(
        'full',
        `Retire one first: at most ${BANK_ANSWERS_MAX} answers are in use.`,
      );
    }
    await tx`
      UPDATE answer_bank
      SET status = 'approved', approved_by = ${change.founderId}, approved_at = ${now}
      WHERE id = ${id}
    `;
    return {
      before: audited(before),
      after: { ...audited(before), status: 'approved' },
      result: null,
    };
  });
  const approved = await getBankAnswer(sql, id);
  if (!approved) throw new Error('the approved answer is gone');
  return approved;
}

/** Takes an answer out of use, or throws a draft away. It stays as a record. */
export async function retireBankAnswer(
  sql: postgres.Sql,
  id: string,
  change: BankChange,
): Promise<BankAnswer> {
  await withAudit<null>(sql, entry(change, 'retire', id), async (tx) => {
    const before = await lockAnswer(tx, id);
    if (before.status === 'retired') {
      throw new AnswerBankError('retired', 'This answer is out of use already.');
    }
    await tx`UPDATE answer_bank SET status = 'retired' WHERE id = ${id}`;
    return {
      before: audited(before),
      after: { ...audited(before), status: 'retired' },
      result: null,
    };
  });
  const retired = await getBankAnswer(sql, id);
  if (!retired) throw new Error('the retired answer is gone');
  return retired;
}
