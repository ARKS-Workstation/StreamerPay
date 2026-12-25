import type postgres from 'postgres';

/** Where an account gets its email; null once the account is emptied. */
export async function accountEmail(sql: postgres.Sql, userId: string): Promise<string | null> {
  const [user] = await sql<
    { email: string | null }[]
  >`SELECT email FROM users WHERE id = ${userId}`;
  return user?.email ?? null;
}
