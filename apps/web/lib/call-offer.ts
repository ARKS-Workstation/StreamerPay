import { offersCall } from '@sp/db';

import { webSql } from './db';
import { founderCallUrl } from './env';

/** Where a creator books a call with a founder, for those we offer one (plan 9.1, P35); else null. */
export async function callOffer(creatorId: string): Promise<string | null> {
  const url = founderCallUrl();
  return url && (await offersCall(webSql(), creatorId)) ? url : null;
}
