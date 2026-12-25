import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';

import { LEGAL_PLACES } from '../../../lib/legal';
import { privatePageMetadata } from '../../../lib/metadata';
import { currentViewer } from '../../../lib/viewer';
import styles from './goodbye.module.css';

export const metadata = privatePageMetadata('Goodbye');

/**
 * What somebody sees who has just closed their account in Settings (plan 9.4): that it is done, and
 * what happens now. Nobody who is signed in has done so, whatever link brought them here.
 */
export default async function GoodbyePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if ((await currentViewer(await headers())).signedIn) redirect('/');
  const creatorOnly = (await searchParams).closed === 'creator';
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
