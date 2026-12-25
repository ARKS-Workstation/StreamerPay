import { terms } from '@sp/config';
import { inviteWorks } from '@sp/db';
import { inviteDisclosure, inviteMessage, invitePath } from '@sp/domain';
import { formatShare } from '@sp/emails';

import type { DashboardCreator } from './creator';
import { webSql } from './db';
import { webPublicOrigin } from './env';

/** What a creator invites another streamer with (plan 12.7). */
export interface Invite {
  link: string;
  /** To send with it, the link already in it. */
  message: string;
  /** What goes with the link wherever others can read it (Creator Terms 36.32). */
  disclosure: string;
}

/** The creator's invite, or null while they cannot invite anybody yet (T49). */
export async function creatorInvite({
  creatorId,
  code,
}: Pick<DashboardCreator, 'creatorId' | 'code'>): Promise<Invite | null> {
  if (!(await inviteWorks(webSql(), creatorId))) return null;
  const link = `${webPublicOrigin()}${invitePath(code)}`;
  const shares = {
    commission: formatShare(terms.creator_bps),
    referral: formatShare(terms.referral_bps),
  };
  return { link, message: inviteMessage({ link, shares }), disclosure: inviteDisclosure(shares) };
}
