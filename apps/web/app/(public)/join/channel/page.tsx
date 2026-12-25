import { creatorChannels, openChannelCheck } from '@sp/db';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { ChannelCheck } from '../../../../join-ui/channel-check';
import { CheckLater, WrongAccount } from '../../../../join-ui/step-foot';
import { channelCheckView } from '../../../../lib/channel-check';
import { currentCreator, streamerSignIn } from '../../../../lib/creator';
import { nextStep } from '../../../../lib/creator-terms';
import { webSql } from '../../../../lib/db';
import styles from '../join.module.css';

export const metadata: Metadata = {
  title: 'Your YouTube channel · StreamerPay',
  robots: { index: false, follow: false },
};

/**
 * The YouTube channel check (plan 9.1, T35, design 7.3), after a Google sign-in and before the
 * terms: paste the channel's link, put the code it gives in the channel's description, press
 * Check. An open check is picked up where it was left, on any device. A creator who has a code
 * from Twitch adds their YouTube channel here too, from Settings or the first time they sign in
 * with Google, and can leave it for later. A visitor goes to `/join`, and a creator whose YouTube
 * channel we know goes on.
 */
export default async function ChannelCheckPage() {
  const from = await headers();
  const creator = await currentCreator(from);
  if (!creator) redirect(await streamerSignIn(from));
  const sql = webSql();
  const channels = await creatorChannels(sql, creator.creatorId);
  // Without a code they stay, whatever we know: the link of their own channel gives them one.
  if (creator.code !== null && channels.some((channel) => channel.platform === 'youtube')) {
    redirect(nextStep(creator));
  }
  const open = await openChannelCheck(sql, creator.creatorId, new Date());
  return (
    <div className={styles.column}>
      <ChannelCheck
        initial={open ? channelCheckView(open) : null}
        foot={creator.code === null ? <WrongAccount /> : <CheckLater next={nextStep(creator)} />}
      />
    </div>
  );
}
