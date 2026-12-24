import { openChannelCheck } from '@sp/db';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { ChannelCheck } from '../../../../join-ui/channel-check';
import { channelCheckView } from '../../../../lib/channel-check';
import { currentCreator } from '../../../../lib/creator';
import { webSql } from '../../../../lib/db';
import { afterSignIn } from '../../../../lib/sign-in';
import styles from '../join.module.css';

export const metadata: Metadata = {
  title: 'Your YouTube channel · StreamerPay',
  robots: { index: false, follow: false },
};

/**
 * The YouTube channel check (plan 9.1, T35, design 7.3), after a Google sign-in and before the
 * terms: paste the channel's link, put the code it gives in the channel's description, press
 * Check. An open check is picked up where it was left, on any device. A visitor goes to `/join`,
 * and a creator who has a code already goes on.
 */
export default async function ChannelCheckPage() {
  const creator = await currentCreator(await headers());
  if (!creator) redirect('/join');
  if (creator.code) redirect(afterSignIn(creator.code));
  const open = await openChannelCheck(webSql(), creator.creatorId, new Date());
  return (
    <div className={styles.column}>
      <ChannelCheck initial={open ? channelCheckView(open) : null} />
    </div>
  );
}
