import { creatorMail, invitedBy } from '@sp/db';
import { switchIsOn } from '@sp/domain';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { WrongAccount } from '../../../../join-ui/step-foot';
import { TermsStep } from '../../../../join-ui/terms-step';
import { currentCreator, streamerSignIn } from '../../../../lib/creator';
import { nextStep } from '../../../../lib/creator-terms';
import { webSql } from '../../../../lib/db';
import { TERMS_PATH } from '../../../../lib/join';
import { legalText } from '../../../../lib/legal';
import styles from '../join.module.css';

export const metadata: Metadata = {
  title: 'Your code · StreamerPay',
  robots: { index: false, follow: false },
};

/**
 * The terms screen (plan 9.1 step 2, T20, T52, design 7.3), after the sign-in and, for a YouTube
 * channel, after its check. A visitor goes to `/join`; a creator who has no code yet, or has
 * agreed to this version already, goes to the step they are at.
 */
export default async function TermsPage() {
  const from = await headers();
  const creator = await currentCreator(from);
  if (!creator) redirect(await streamerSignIn(from));
  const terms = legalText('creator');
  const step = nextStep(creator, terms.version);
  if (creator.code === null || step !== TERMS_PATH) redirect(step);
  const [mail, inviter] = await Promise.all([
    creatorMail(webSql(), creator.creatorId, new Date()),
    invitedBy(webSql(), creator.creatorId),
  ]);
  return (
    <div className={styles.column}>
      <TermsStep
        code={creator.code}
        terms={terms}
        inviter={inviter}
        again={creator.agreedTerms.length > 0}
        tips={switchIsOn('nudges', mail)}
      />
      <WrongAccount />
    </div>
  );
}
