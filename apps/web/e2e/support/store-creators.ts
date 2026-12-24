import type postgres from 'postgres';

/** The streamers whose codes the store's checks use, by handle, their primary code first (6.2). */
export const STORE_CREATORS = {
  maya: { codes: ['MAYA', 'MAYA_OLD'], status: 'active' },
  alex: { codes: ['ALEX'], status: 'active' },
  sam: { codes: ['SAM'], status: 'suspended' },
} as const;

export type StoreCreator = keyof typeof STORE_CREATORS;

/**
 * Makes `STORE_CREATORS` with their codes, each having agreed to the Creator Terms, and says who
 * they are.
 */
export async function seedStoreCreators(
  sql: postgres.Sql,
  terms = '1.0',
): Promise<Record<StoreCreator, { userId: string; creatorId: string }>> {
  const made: Partial<Record<StoreCreator, { userId: string; creatorId: string }>> = {};
  for (const handle of Object.keys(STORE_CREATORS) as StoreCreator[]) {
    const { codes, status } = STORE_CREATORS[handle];
    const email = `${handle}@example.test`;
    const [user] = await sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const userId = user?.id ?? '';
    const [creator] = await sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle, status) VALUES (${userId}, ${handle}, ${status})
      RETURNING id
    `;
    const creatorId = creator?.id ?? '';
    for (const [index, code] of codes.entries()) {
      await sql`
        INSERT INTO creator_codes (code, creator_id, is_primary)
        VALUES (${code}, ${creatorId}, ${index === 0})
      `;
    }
    await sql`
      INSERT INTO terms_acceptances (user_id, document, version)
      VALUES (${userId}, 'creator', ${terms})
    `;
    made[handle] = { userId, creatorId };
  }
  return made as Record<StoreCreator, { userId: string; creatorId: string }>;
}
