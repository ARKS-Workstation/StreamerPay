import { offersCall } from '@sp/db';
import type postgres from 'postgres';

import { webSql } from './db';
import { founderCallUrl } from './env';

/** Where a creator books a call with a founder, for those we offer one (plan 9.1, P35); else null. */
export async function callOffer(
  creatorId: string,
  {
    sql = webSql(),
    url = founderCallUrl(),
  }: { sql?: postgres.Sql; url?: string | null | undefined } = {},
): Promise<string | null> {
  return url && (await offersCall(sql, creatorId)) ? url : null;
}
