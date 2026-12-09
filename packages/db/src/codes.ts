import { codeCandidates, neutralDigits, type CodePlatform } from '@sp/domain';
import type postgres from 'postgres';

/** What issuing a creator's code gave: their primary code, and whether it was made just now. */
export interface IssuedCode {
  code: string;
  issued: boolean;
}

/**
 * Gives a creator their code at sign-up (plan 9.1 P13, T8): their channel's name, or the first
 * free variant of it (`codeCandidates`), as their primary code. Once only: a creator who already
 * has a primary code gets it back, so a repeated sign-up callback issues nothing new. The creator
 * is locked while it runs; codes are unique however written (`lower(code)`), so two creators
 * asking for the same name at once get it and its next variant. Records `creator.code_issued`,
 * the funnel's sign-up (11.7, S2).
 */
export async function issueCreatorCode(
  sql: postgres.Sql,
  input: {
    creatorId: string;
    channelName: string;
    platform: CodePlatform;
    now: Date;
    /** Digits for a neutral code (a profane or reserved name); random by default. */
    neutral?: string;
  },
): Promise<IssuedCode> {
  return sql.begin(async (tx) => {
    const [creator] = await tx<{ id: string }[]>`
      SELECT id FROM creators WHERE id = ${input.creatorId} FOR UPDATE
    `;
    if (!creator) throw new Error(`no creator ${input.creatorId}`);
    const [primary] = await tx<{ code: string }[]>`
      SELECT code FROM creator_codes WHERE creator_id = ${input.creatorId} AND is_primary
    `;
    if (primary) return { code: primary.code, issued: false };
    for (const candidate of codeCandidates(
      input.channelName,
      input.platform,
      input.neutral ?? neutralDigits(),
    )) {
      const [row] = await tx<{ code: string }[]>`
        INSERT INTO creator_codes (code, creator_id, is_primary)
        VALUES (${candidate}, ${input.creatorId}, true)
        ON CONFLICT ((lower(code))) DO NOTHING
        RETURNING code
      `;
      if (!row) continue;
      await tx`
        INSERT INTO funnel_events (subject_id, event, occurred_at, source)
        VALUES (${input.creatorId}, 'creator.code_issued', ${input.now}, 'sign_up')
      `;
      return { code: row.code, issued: true };
    }
    throw new Error(`no free code for "${input.channelName}"`);
  });
}
