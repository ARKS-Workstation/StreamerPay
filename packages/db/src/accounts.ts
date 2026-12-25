import { canonicalEmail, normalizeEmail, sameMailbox } from '@sp/domain';
import type postgres from 'postgres';

type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * Every account that streamers have had, to read as a table of `creator_id` and `user_id`: the one they
 * have, and those they deleted before they came back (Creator Terms 30.7). Whatever was bought or paid
 * for on any of them, one person did it.
 */
export const accountsOfCreators = (sql: Sql): postgres.PendingQuery<postgres.Row[]> => sql`(
  SELECT id AS creator_id, user_id FROM creators
  UNION ALL
  SELECT creator_id, closed_user_id FROM creator_closures WHERE closed_user_id IS NOT NULL
)`;

/**
 * The simplified address of an account (a row of `users`, by its alias). `email_normalized` has the tag
 * of an address as well where `makeAccountAt` had to keep two people apart; an advantage that somebody
 * gets once is still given once for both.
 */
export const simplifiedAddress = (
  sql: Sql,
  account: string,
): postgres.PendingQuery<postgres.Row[]> => sql`
  regexp_replace(${sql(account)}.email_normalized, '^([^+@]+)[+][^@]*@', '\\1@')
`;

/** Where an account gets its email; null once the account is emptied. */
export async function accountEmail(sql: postgres.Sql, userId: string): Promise<string | null> {
  const [user] = await sql<
    { email: string | null }[]
  >`SELECT email FROM users WHERE id = ${userId}`;
  return user?.email ?? null;
}

/**
 * What `users.email_normalized` can say of the account at an address: the address as it is written, where
 * `makeAccountAt` had to keep two people apart, else its simplified form. Throws for what is no address.
 */
export const accountKeys = (address: string): [written: string, simplified: string] => [
  canonicalEmail(address),
  normalizeEmail(address),
];

/**
 * How the addresses are spelled that we write to and that count as this one: Resend's own list has them
 * so, whatever spelling somebody answers from.
 */
export async function addressesWeWriteTo(sql: Sql, address: string): Promise<string[]> {
  const keys = accountKeys(address);
  const rows = await sql<{ email: string }[]>`
    SELECT email FROM users WHERE email_normalized = ANY (${keys}) AND deleted_at IS NULL
    UNION SELECT email FROM leads WHERE email_normalized = ${keys[1]}
    UNION SELECT email FROM notify_signups WHERE email_normalized = ${keys[1]}
    ORDER BY email
  `;
  return rows.map(({ email }) => email);
}

/**
 * The open account whose mailbox this address is; null when nobody has one, and for what is no address.
 * An address that only counts as the account's, `maya+x@` as `maya@`, is another person's mailbox at some
 * providers (`sameMailbox`), so it opens nothing of that account and is not its owner's voice.
 */
export async function accountAt(
  sql: Sql,
  address: string,
): Promise<{ id: string; email: string } | null> {
  let keys: string[];
  try {
    keys = accountKeys(address);
  } catch {
    return null;
  }
  const near = await sql<{ id: string; email: string }[]>`
    SELECT id, email FROM users WHERE email_normalized = ANY (${keys}) AND deleted_at IS NULL
  `;
  return near.map((one) => ({ ...one })).find(({ email }) => sameMailbox(email, address)) ?? null;
}

/**
 * Makes an account at an address, unless somebody has one there by now. `users.email_normalized` keeps
 * one account for each simplified address. Where another person's mailbox has that already, each of the
 * two is known by its address as it is written instead: the one without a tag has the simplified form.
 */
export async function makeAccountAt(tx: postgres.TransactionSql, address: string): Promise<void> {
  const email = canonicalEmail(address);
  const simplified = normalizeEmail(email);
  const [other] = await tx<{ id: string; email: string }[]>`
    SELECT id, email FROM users
    WHERE email_normalized = ${simplified} AND email <> ${email} AND deleted_at IS NULL
  `;
  const taken = other !== undefined && !sameMailbox(other.email, email);
  if (taken && email === simplified) {
    await tx`
      UPDATE users SET email_normalized = email
      WHERE id = ${other.id} AND email_normalized = ${simplified} AND deleted_at IS NULL
    `;
  }
  await tx`
    INSERT INTO users (email, email_normalized)
    VALUES (${email}, ${taken ? email : simplified})
    ON CONFLICT (email_normalized) WHERE deleted_at IS NULL DO NOTHING
  `;
}
