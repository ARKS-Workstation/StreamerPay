import { readCreatorCode, signInReturn } from '@sp/domain';
import { ButtonLink } from '@sp/ui/components';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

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
 * Where a `/join` press lands (plan 11.2): our own page, so the form's submission ends with us
 * (CSP form-action 'self'), which moves straight on to the platform's sign-in, carrying the lead
 * token and the code of who invited them. A script with this request's nonce replaces the page in
 * the history as soon as it is read, so Back from the platform returns to `/join`, and there is no
 * moment in which "Continue" could add an entry of its own. Without JavaScript, the meta refresh
 * (at the page's load) and then the link do the same. It records nothing: the press was recorded
 * when it was posted.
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
  const nonce = requestHeaders.get('x-nonce') ?? undefined;
  // The target is our own path with an encoded query; `<` is escaped all the same.
  const replace = `location.replace(${JSON.stringify(target).replace(/</g, '\\u003c')})`;
  return (
    <div className={styles.column}>
      <script nonce={nonce} dangerouslySetInnerHTML={{ __html: replace }} />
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
