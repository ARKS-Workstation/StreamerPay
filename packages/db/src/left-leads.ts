import { addressHashCandidates, hashAddress, type Keyring } from '@sp/domain';
import type postgres from 'postgres';

import type { OldRows } from './forgetting';

/**
 * Streamers from the form who joined and then deleted their account (Privacy Policy 23.2). Our record of
 * them went with it, while a newer export of the form still has their row. What we keep is a keyed hash
 * of their simplified address, by which the import knows not to invite them again (6.5).
 */

/** Hashes the addresses that closings wrote down since the last run (migration 0260). Says how many. */
export async function hashLeftLeads(sql: postgres.Sql, keys: Keyring): Promise<number> {
  const rows = await sql<{ id: string; address: string }[]>`
    SELECT id, address FROM left_leads WHERE address IS NOT NULL ORDER BY id
  `;
  for (const { id, address } of rows) {
    const { hash, keyVersion } = hashAddress(keys, address);
    await sql`
      UPDATE left_leads SET address = NULL, address_hash = ${hash}, key_version = ${keyVersion}
      WHERE id = ${id}
    `;
  }
  return rows.length;
}

/** Which of some simplified addresses are of somebody who left. */
export async function addressesThatLeft(
  sql: postgres.Sql,
  keys: Keyring,
  addresses: readonly string[],
): Promise<ReadonlySet<string>> {
  const rows = await sql<{ name: string }[]>`
    SELECT coalesce(address, address_hash) AS name FROM left_leads
  `;
  const left = new Set(rows.map(({ name }) => name));
  const names = (address: string) => [
    address,
    ...addressHashCandidates(keys, address).map(({ hash }) => hash),
  ];
  return new Set(
    left.size === 0
      ? []
      : addresses.filter((address) => names(address).some((name) => left.has(name))),
  );
}

/** Forgets them once we would have forgotten them as a lead. */
export async function forgetLeftLeads(
  sql: postgres.Sql,
  { before, limit }: OldRows,
): Promise<number> {
  const gone = await sql`
    DELETE FROM left_leads WHERE id IN (
      SELECT id FROM left_leads WHERE left_at < ${before} ORDER BY left_at, id LIMIT ${limit}
    )
  `;
  return gone.count;
}
