import type postgres from 'postgres';

/** Runs `body` as the application role inside a transaction that is always rolled back. */
export async function asApp<T>(
  sql: postgres.Sql,
  body: (tx: postgres.TransactionSql) => Promise<T>,
): Promise<T> {
  let result: T | undefined;
  const rollback = new Error('rollback');
  try {
    await sql.begin(async (tx) => {
      await tx`SET LOCAL ROLE sp_app`;
      result = await body(tx);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  return result as T;
}

/** Inserts a user and creator, returning their IDs. */
export async function seedCreator(
  sql: postgres.Sql | postgres.TransactionSql,
  handle: string,
): Promise<{ userId: string; creatorId: string }> {
  const [user] = await sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized)
    VALUES (${`${handle}@example.com`}, ${`${handle}@example.com`})
    RETURNING id
  `;
  const [creator] = await sql<{ id: string }[]>`
    INSERT INTO creators (user_id, handle) VALUES (${user?.id ?? ''}, ${handle}) RETURNING id
  `;
  return { userId: user?.id ?? '', creatorId: creator?.id ?? '' };
}
