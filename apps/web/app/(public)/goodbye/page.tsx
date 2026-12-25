import { LICENCE_TOKEN_DAYS } from '@sp/config';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';

import { LEGAL_PLACES } from '../../../lib/legal';
import { privatePageMetadata } from '../../../lib/metadata';
import { currentViewer } from '../../../lib/viewer';
import styles from './goodbye.module.css';

export const metadata = privatePageMetadata('Goodbye');

/**
 * What somebody sees who has just closed their account in Settings (plan 9.4), or deleted it on their
 * account's page (14.1): that it is done, and what happens now. Nobody who is signed in has done so,
 * whatever link brought them here.
 */
export default async function GoodbyePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if ((await currentViewer(await headers())).signedIn) redirect('/');
  const { closed } = await searchParams;
  if (closed === 'buyer') return <BuyersGoodbye />;
  const creatorOnly = closed === 'creator';
  return (
    <div className={styles.column} data-goodbye={creatorOnly ? 'creator' : 'account'}>
      <div className={styles.intro}>
        <h1 className="t-h2">
          {creatorOnly ? 'Your creator account is closed' : 'Your account is deleted'}
        </h1>
        <p className={`t-body-lg ${styles.quiet}`}>
          {creatorOnly
            ? 'You keep your games. Thanks for streaming with us.'
            : 'You’re signed out everywhere. Thanks for streaming with us.'}
        </p>
      </div>
      <p className="t-body">
        Your code no longer works for new orders, and your page is down. Sales from before still
        clear and get paid.
      </p>
      <p className="t-body">
        The rest of your data is gone within 30 days. If there’s money to settle, we keep your email
        address until that’s done. The <Link href={LEGAL_PLACES.privacy.path}>Privacy Policy</Link>{' '}
        says what we keep, and why.
      </p>
      <p className="t-body">
        Changed your mind? Sign in again with the same Twitch or Google account, and your code and
        page name are yours again. Something not right?{' '}
        <Link href={LEGAL_PLACES.contact.path}>Write to us</Link>.
      </p>
    </div>
  );
}

/** For somebody who had games here and did not stream (Buyer Terms 21.2 and 21.4). */
function BuyersGoodbye() {
  return (
    <div className={styles.column} data-goodbye="buyer">
      <div className={styles.intro}>
        <h1 className="t-h2">Your account is deleted</h1>
        <p className={`t-body-lg ${styles.quiet}`}>
          You’re signed out everywhere. Thanks for playing.
        </p>
      </div>
      <p className="t-body">
        Your library is closed. A computer that’s already activated can play on until its offline
        time is over, {LICENCE_TOKEN_DAYS} days at most.
      </p>
      <p className="t-body">
        The rest of your data is gone within 30 days. We keep your orders and receipts, as the law
        requires, and your email address only while a refund or dispute isn’t settled. The{' '}
        <Link href={LEGAL_PLACES.privacy.path}>Privacy Policy</Link> says what we keep, and why.
      </p>
      <p className="t-body">
        Something not right? <Link href={LEGAL_PLACES.contact.path}>Write to us</Link>, with your
        order ID if it’s about a payment.
      </p>
    </div>
  );
}
