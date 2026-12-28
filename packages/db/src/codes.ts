import { codeCandidates, neutralDigits, type CodePlatform } from '@sp/domain';
import type postgres from 'postgres';

import { pagePartDown } from './page-takedowns';
import { creatorHasAgreed } from './terms';

/** What issuing a creator's code gave: their primary code, and whether it was made just now. */
export interface IssuedCode {
  code: string;
  issued: boolean;
}

/**
 * Gives a creator their code at sign-up (plan 9.1 P13, T8): their channel's name, or the first
 * free variant of it (`codeCandidates`), as their primary code, and records `creator.code_issued`,
 * the funnel's sign-up (11.7, S2). One code per streamer, issued once:
 * - a creator with a primary code gets it back, so a repeated sign-in issues nothing;
 * - a creator whose primary was moved away but who still holds another code gets that one made
 *   primary, not a new one;
 * - a creator whose code a founder reassigned (P13: a well-known name taken by someone else) gets
 *   a neutral code, never a new variant of the name, and the sign-up is not counted again.
 * The creator is locked while it runs; codes are unique however written (`lower(code)`), so two
 * creators asking for one name at once get it and its next variant. When every variant is taken,
 * neutral codes are tried with new digits.
 */
export function issueCreatorCode(sql: postgres.Sql, input: IssueCodeInput): Promise<IssuedCode> {
  return sql.begin((tx) => issueCodeIn(tx, input));
}

export interface IssueCodeInput {
  creatorId: string;
  channelName: string;
  platform: CodePlatform;
  now: Date;
  /** Digits for a neutral code (a name with nothing to write in a code); random by default. */
  neutral?: string;
}

/** `issueCreatorCode` inside a transaction that also makes what the code is for. */
export async function issueCodeIn(
  tx: postgres.TransactionSql,
  input: IssueCodeInput,
): Promise<IssuedCode> {
  const [creator] = await tx<{ id: string }[]>`
    SELECT id FROM creators WHERE id = ${input.creatorId} FOR UPDATE
  `;
  if (!creator) throw new Error(`no creator ${input.creatorId}`);
  // Locked, so a founder's reassignment of one of them (`reassign_code`) finishes first and a
  // code it moved away is no longer read as this creator's.
  const held = await tx<{ id: string; code: string; is_primary: boolean }[]>`
    SELECT id, code, is_primary FROM creator_codes
    WHERE creator_id = ${input.creatorId}
    ORDER BY is_primary DESC, created_at DESC, id DESC
    FOR UPDATE
  `;
  const [before] = await tx`
    SELECT 1 FROM funnel_events
    WHERE subject_id = ${input.creatorId} AND event = 'creator.code_issued'
    LIMIT 1
  `;
  // A creator whose first code came from a founder's reassignment signed up all the same.
  const signedUp = async () => {
    if (before) return;
    await tx`
      INSERT INTO funnel_events (subject_id, event, occurred_at, source)
      VALUES (${input.creatorId}, 'creator.code_issued', ${input.now}, 'sign_up')
    `;
  };
  const primary = held.find((c) => c.is_primary);
  if (primary) {
    await signedUp();
    return { code: primary.code, issued: false };
  }
  const kept = held[0];
  if (kept) {
    await tx`
      UPDATE creator_codes SET is_primary = true
      WHERE id = ${kept.id} AND creator_id = ${input.creatorId}
    `;
    await signedUp();
    return { code: kept.code, issued: false };
  }
  const claim = async (code: string) => {
    const [row] = await tx<{ code: string }[]>`
      INSERT INTO creator_codes (code, creator_id, is_primary)
      VALUES (${code}, ${input.creatorId}, true)
      ON CONFLICT ((lower(code))) DO NOTHING
      RETURNING code
    `;
    return row?.code ?? null;
  };
  // A creator whose code was taken back gets a neutral one: its name stays with the founder's
  // choice.
  const name = before ? '' : input.channelName;
  for (let round = 0; round < 20; round += 1) {
    const neutral = round === 0 && input.neutral ? input.neutral : neutralDigits();
    for (const candidate of codeCandidates(name, input.platform, neutral)) {
      const code = await claim(candidate);
      if (!code) continue;
      await signedUp();
      return { code, issued: true };
    }
  }
  throw new Error('no free code: every candidate is taken');
}

/** A creator code a buyer can use now (plan 6.2). */
export interface UsableCode {
  id: string;
  /** As issued, in capitals. */
  code: string;
  creatorId: string;
}

/**
 * Those of `codes` a buyer can use now, however they are written (`lower(code)` is unique): they
 * exist, their streamer has agreed to the terms (`creatorHasAgreed`), is not suspended and has not
 * closed their account, after which no order is theirs (Creator Terms 8.1, 30.3). A code never
 * expires (T8), so an old one counts, and so does one of a streamer who paused their emails. Buying
 * with one's own code is refused where the buyer is known, at checkout (6.2).
 */
export async function usableCodes(
  sql: postgres.Sql | postgres.TransactionSql,
  codes: readonly string[],
): Promise<UsableCode[]> {
  if (codes.length === 0) return [];
  return sql<UsableCode[]>`
    SELECT c.id, c.code, c.creator_id AS "creatorId"
    FROM creator_codes c JOIN creators ON creators.id = c.creator_id
    WHERE lower(c.code) = ANY(${codes.map((code) => code.toLowerCase())}::text[])
      AND creators.status IN ('active', 'paused') AND ${creatorHasAgreed(sql)}
  `;
}

/**
 * The streamer that a person is, whose codes they cannot buy with (plan 6.2); null for everybody
 * else. Codes are compared by whose they are, so an old one of theirs is no way round it.
 */
export async function creatorOf(
  sql: postgres.Sql | postgres.TransactionSql,
  userId: string,
): Promise<string | null> {
  const [row] = await sql<{ id: string }[]>`SELECT id FROM creators WHERE user_id = ${userId}`;
  return row?.id ?? null;
}

/**
 * Of `orders o` and its code, in the row `code`: it is of whoever has the code now. A founder can give a
 * code to the channel whose name it is (P13; Creator Terms 6.7), and what was fraud or its former owner's
 * own purchase stays on it. One that is credited is always theirs: a code with such an order never moves.
 */
export const ofItsOwner = (sql: postgres.Sql | postgres.TransactionSql, code = 'k') => sql`(
  o.attribution = 'credited' OR ${sql(code)}.owned_since IS NULL OR o.paid_at >= ${sql(code)}.owned_since
)`;

/**
 * SQL that is true for a streamer (a row of `creators`, under that name) who has a page of their
 * own (`/c/<handle>`, plan 9.9): not for one who has not agreed to the terms or is suspended, whose
 * code never applies either (6.2), not for a closed account, and not while a founder has taken the
 * page down (Creator Terms 24.5).
 */
export const hasPage = (sql: postgres.Sql | postgres.TransactionSql) => sql`(
  creators.status IN ('active', 'paused') AND ${creatorHasAgreed(sql)}
  AND NOT ${pagePartDown(sql, 'page')}
)`;

/** The code a streamer's own page applies: their primary one. Null when there is no such page. */
export async function creatorPageCode(
  sql: postgres.Sql | postgres.TransactionSql,
  handle: string,
): Promise<UsableCode | null> {
  const [row] = await sql<UsableCode[]>`
    SELECT c.id, c.code, c.creator_id AS "creatorId"
    FROM creators JOIN creator_codes c ON c.creator_id = creators.id AND c.is_primary
    WHERE creators.handle = ${handle} AND ${hasPage(sql)}
  `;
  return row ?? null;
}
