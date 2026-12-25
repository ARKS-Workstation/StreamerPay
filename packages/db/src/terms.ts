import type postgres from 'postgres';

/** The texts a person can agree to (`terms_acceptances`, plan 4.2). */
export type AgreedDocument = 'creator' | 'buyer' | 'privacy' | 'eula';

/**
 * Records that `userId` agreed to `version` of `document` at `now` (plan 9.1, T52). The record is
 * never changed or removed, and agreeing to the same version again keeps the first one. True when
 * this one is new.
 */
export async function agreeToTerms(
  sql: postgres.Sql | postgres.TransactionSql,
  agreed: { userId: string; document: AgreedDocument; version: string; now: Date },
): Promise<boolean> {
  const made = await sql`
    INSERT INTO terms_acceptances (user_id, document, version, accepted_at)
    VALUES (${agreed.userId}, ${agreed.document}, ${agreed.version}, ${agreed.now})
    ON CONFLICT (user_id, document, version, entitlement_id, install_id) DO NOTHING
    RETURNING id
  `;
  return made.length === 1;
}

/**
 * Records that the player accepted `version` of the licence agreement (EULA) in a game, with the
 * licence that install plays under and in the holder's name (plan 8.1). Each install asks for
 * itself. As above, the record stays as it was first made.
 */
export async function agreeToGameLicence(
  tx: postgres.TransactionSql,
  agreed: { entitlementId: string; installId: string; version: string; now: Date },
): Promise<boolean> {
  const made = await tx`
    INSERT INTO terms_acceptances (user_id, document, version, accepted_at, entitlement_id,
                                   install_id)
    SELECT user_id, 'eula', ${agreed.version}, ${agreed.now}, id, ${agreed.installId}
    FROM entitlements WHERE id = ${agreed.entitlementId}
    ON CONFLICT (user_id, document, version, entitlement_id, install_id) DO NOTHING
    RETURNING id
  `;
  return made.length === 1;
}

/**
 * SQL that is true for a creator (a row of `creators`, under that name) who has pressed "I agree"
 * to the Creator Terms, in whatever version. Until then no sale, sign-up or referral is theirs and
 * their page is not online (Creator Terms 1.7); a new version changes nothing until they agree
 * to it as well (29.9).
 */
export const creatorHasAgreed = (sql: postgres.Sql | postgres.TransactionSql) => sql`EXISTS (
  SELECT 1 FROM terms_acceptances t
  WHERE t.user_id = creators.user_id AND t.document = 'creator'
)`;

/** The version of `document` this person agreed to last, and when; null if they never did. */
export async function lastAgreed(
  sql: postgres.Sql,
  userId: string,
  document: AgreedDocument,
): Promise<{ version: string; at: Date } | null> {
  const [row] = await sql<{ version: string; at: Date }[]>`
    SELECT version, accepted_at AS at FROM terms_acceptances
    WHERE user_id = ${userId} AND document = ${document}
    ORDER BY accepted_at DESC, id DESC LIMIT 1
  `;
  return row ? { ...row } : null;
}

/** Every version of `document` this person has agreed to, the first one first. */
export async function agreedVersions(
  sql: postgres.Sql,
  userId: string,
  document: AgreedDocument,
): Promise<string[]> {
  const rows = await sql<{ version: string }[]>`
    SELECT version FROM terms_acceptances
    WHERE user_id = ${userId} AND document = ${document}
    ORDER BY accepted_at, id
  `;
  return rows.map((row) => row.version);
}
