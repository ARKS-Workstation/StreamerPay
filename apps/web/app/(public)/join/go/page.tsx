import { ButtonLink } from '@sp/ui/components';
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';

import {
  joinLead,
  joinProvider,
  oneParam,
  PROVIDER_NAME,
  referralCode,
  signInStart,
} from '../../../../lib/join';
import styles from '../join.module.css';

export const metadata: Metadata = {
  title: 'Signing in · StreamerPay',
  robots: { index: false, follow: false },
  referrer: 'same-origin',
};

/**
 * Where a `/join` press lands (plan 11.2): our own page, so the form's submission ends with us
 * (CSP form-action 'self'), which moves straight on to the platform's sign-in with a meta refresh,
 * carrying the lead token and the referral code. The refresh replaces this page in the history, so
 * Back from the platform returns to `/join`. If the refresh does not run, the link does the same.
 * It records nothing: the press was recorded when it was posted.
 */
export default async function JoinGoPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = await searchParams;
  const provider = joinProvider(oneParam(query.provider));
  if (!provider) redirect('/join');
  const token = oneParam(query.t);
  const target = signInStart(provider, {
    token: token && joinLead(token) ? token : null,
    ref: referralCode(oneParam(query.ref)),
  });
  return (
    <div className={styles.column}>
      <meta httpEquiv="refresh" content={`0;url=${target}`} />
      <section className={styles.pitch} aria-labelledby="go-title">
        <h1 id="go-title" className="t-h2">
          {`Taking you to ${PROVIDER_NAME[provider]}`}
        </h1>
        <p className={`t-body ${styles.more}`}>Sign in there and you’ll come straight back.</p>
      </section>
      <ButtonLink variant="primary" href={target}>
        {`Continue to ${PROVIDER_NAME[provider]}`}
      </ButtonLink>
    </div>
  );
}
