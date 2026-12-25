import { readCreatorCode, signInReturn } from '@sp/domain';
import { ButtonLink } from '@sp/ui/components';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { LeadOn } from '../../../../chrome/lead-on';
import {
  joinLead,
  joinPage,
  joinProvider,
  oneParam,
  pressedHere,
  PROVIDER_NAME,
  signInStart,
} from '../../../../lib/join';
import styles from '../join.module.css';

export const metadata: Metadata = {
  title: 'Signing in · StreamerPay',
  robots: { index: false, follow: false },
  referrer: 'same-origin',
};

/**
 * Where a `/join` press lands (plan 11.2): our own page, which moves straight on to the platform's
 * sign-in (`LeadOn`), carrying the lead token and the code of who invited them. There is no moment
 * in which "Continue" could add an entry of its own to the history. It records nothing: the press
 * was recorded when it was posted.
 *
 * An invite without a press before it leads to `/join`, as at the sign-in's start: this page moves
 * on by itself, and would make any link to it look like a press.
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
  const carried = {
    token: token && joinLead(token) ? token : null,
    ref: readCreatorCode(oneParam(query.ref)),
    returnTo: signInReturn(query.back),
  };
  const requestHeaders = await headers();
  if (carried.ref && !pressedHere(requestHeaders)) redirect(joinPage(carried));
  const target = signInStart(provider, carried);
  return (
    <div className={styles.column}>
      <LeadOn to={target} nonce={requestHeaders.get('x-nonce')} />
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
