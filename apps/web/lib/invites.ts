import { terms } from '@sp/config';
import { inviteWorks } from '@sp/db';
import { invitePath, inviteTexts, type InviteTexts } from '@sp/domain';

import type { DashboardCreator } from './creator';
import { webSql } from './db';
import { webPublicOrigin } from './env';

/** The creator's invite, or null while they cannot invite anybody yet (T49). */
export async function creatorInvite({
  creatorId,
  code,
}: Pick<DashboardCreator, 'creatorId' | 'code'>): Promise<InviteTexts | null> {
  if (!(await inviteWorks(webSql(), creatorId))) return null;
  return inviteTexts(`${webPublicOrigin()}${invitePath(code)}`, terms);
}
