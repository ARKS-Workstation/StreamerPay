import { SIGN_IN_CODE_SECONDS, SIGN_IN_CODE_TRIES } from '@sp/config';
import { canonicalEmail, normalizeEmail } from '@sp/domain';
import type postgres from 'postgres';

import { queueMessage, type TransactionalQueue } from './messages';

/**
 * Signing in with a code from an email (plan 6.1 step 2, 3.10, P5; Buyer Terms 4.2 to 4.9). Whoever
 * types the code reads that mailbox, and that is all we ask of a buyer: where the address has no
 * account yet, its first code makes one. Asking for a code says nothing about whether it has.
 */

/** The email with the code, as the worker knows it (`messages.template_id`). */
export const SIGN_IN_CODE_TEMPLATE_ID = 'sign-in-code';

export interface NewSignInCode {
  /** Made by the caller, whose code comes from it. */
  id: string;
  /** As it was typed. */
  email: string;
  codeHash: string;
  requestId: string;
  now: Date;
}

/**
 * Stores a code and queues its email, together or not at all. Where the address has an account the
 * code goes to the address of that account, which may be written another way: `maya+x@` counts as
 * `maya@` (Buyer Terms 4.5), and at many providers it is another person's mailbox, who would
 * otherwise be let in.
 */
export async function addSignInCode(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  input: NewSignInCode,
): Promise<void> {
  const typed = canonicalEmail(input.email);
  const normalized = normalizeEmail(typed);
  await sql.begin(async (tx) => {
    // The one at the very address that was typed, if two people have such addresses (`makeAccountAt`).
    const [account] = await tx<{ email: string; key: string }[]>`
      SELECT email, email_normalized AS key FROM users
      WHERE email_normalized IN (${normalized}, ${typed}) AND deleted_at IS NULL
      ORDER BY email = ${typed} DESC LIMIT 1
    `;
    const email = account?.email ?? typed;
    await tx`
      INSERT INTO sign_in_codes (id, email, email_normalized, code_hash, created_at)
      VALUES (${input.id}, ${email}, ${account?.key ?? normalized}, ${input.codeHash}, ${input.now})
    `;
    await queueMessage(tx, queue, {
      kind: 'sign_in_code',
      recipient: email,
      templateId: SIGN_IN_CODE_TEMPLATE_ID,
      idempotencyKey: `sign_in_code:${input.id}`,
      signInCodeId: input.id,
      requestId: input.requestId,
      now: input.now,
    });
  });
}

/** A code that was sent. */
export interface SentSignInCode {
  email: string;
  emailNormalized: string;
  codeHash: string;
  wrongTries: number;
  /** It can still be typed: it was not used, a try is left, and its time is not over. */
  live: boolean;
}

/**
 * Reads a code; null when there is none by this ID. Its ten minutes count from when its email went,
 * as the email says, or from when it was asked for while that waits. `lock` holds it until the
 * transaction ends, so that two tries at once are taken one after the other.
 */
export async function readSentCode(
  sql: postgres.Sql | postgres.TransactionSql,
  id: string,
  now: Date,
  { lock = false }: { lock?: boolean } = {},
): Promise<SentSignInCode | null> {
  const [row] = await sql<(Omit<SentSignInCode, 'live'> & { usedAt: Date | null; since: Date })[]>`
    SELECT c.email, c.email_normalized AS "emailNormalized", c.code_hash AS "codeHash",
           c.wrong_tries AS "wrongTries", c.used_at AS "usedAt",
           coalesce(
             (SELECT max(m.sent_at) FROM messages m WHERE m.sign_in_code_id = c.id), c.created_at
           ) AS since
    FROM sign_in_codes c WHERE c.id = ${id}
    ${lock ? sql`FOR UPDATE OF c` : sql``}
  `;
  if (!row) return null;
  const { usedAt, since, ...code } = row;
  const inTime = now.getTime() < since.getTime() + SIGN_IN_CODE_SECONDS * 1000;
  return { ...code, live: usedAt === null && code.wrongTries < SIGN_IN_CODE_TRIES && inTime };
}

/** What the worker makes the email's code from; null once the code was deleted. */
export async function signInCodeHash(
  sql: postgres.Sql | postgres.TransactionSql,
  id: string,
): Promise<string | null> {
  const [row] = await sql<{ codeHash: string }[]>`
    SELECT code_hash AS "codeHash" FROM sign_in_codes WHERE id = ${id}
  `;
  return row?.codeHash ?? null;
}

export type SignInCodeResult =
  /** Its owner's account, made by this code when they had none (`newAccount`). */
  | { status: 'signed_in'; userId: string; newAccount: boolean }
  | { status: 'wrong'; triesLeft: number }
  /** There is no such code, or it can no longer be typed: a new one has to be asked for. */
  | { status: 'ended' };

/**
 * Takes a try at a code. The right one is used up and gives its account in one transaction, so a
 * second press, or the same code in another tab, finds it used. A wrong one costs a try, and the
 * last of them ends the code.
 */
export async function redeemSignInCode(
  sql: postgres.Sql,
  { id, isCode, now }: { id: string; isCode: (codeHash: string) => boolean; now: Date },
): Promise<SignInCodeResult> {
  return sql.begin(async (tx): Promise<SignInCodeResult> => {
    const code = await readSentCode(tx, id, now, { lock: true });
    if (!code?.live) return { status: 'ended' };
    if (!isCode(code.codeHash)) {
      await tx`UPDATE sign_in_codes SET wrong_tries = wrong_tries + 1 WHERE id = ${id}`;
      const triesLeft = SIGN_IN_CODE_TRIES - code.wrongTries - 1;
      return triesLeft > 0 ? { status: 'wrong', triesLeft } : { status: 'ended' };
    }
    await tx`UPDATE sign_in_codes SET used_at = ${now} WHERE id = ${id}`;
    const [made] = await tx<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${code.email}, ${code.emailNormalized})
      ON CONFLICT (email_normalized) WHERE deleted_at IS NULL DO NOTHING
      RETURNING id
    `;
    if (made) return { status: 'signed_in', userId: made.id, newAccount: true };
    // An account that was made since the code went may write its address another way. The code did
    // not go to that mailbox, so it does not open that account; the next one goes there.
    const [known] = await tx<{ id: string; email: string }[]>`
      SELECT id, email FROM users
      WHERE email_normalized = ${code.emailNormalized} AND deleted_at IS NULL
    `;
    return known?.email === code.email
      ? { status: 'signed_in', userId: known.id, newAccount: false }
      : { status: 'ended' };
  });
}

/**
 * Deletes codes once they are most of a day old, used or not, with the emails that brought them
 * (Privacy Policy 8.1). An account that one of them made stays.
 */
export async function forgetSignInCodes(sql: postgres.Sql): Promise<number> {
  const [row] = await sql<{ count: number }[]>`SELECT forget_sign_in_codes() AS count`;
  return row?.count ?? 0;
}
