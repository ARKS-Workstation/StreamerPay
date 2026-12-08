import { Wordmark } from '@sp/ui/components';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import styles from '../../../../console-ui/console.module.css';
import { SignInForm } from '../../../../console-ui/sign-in-form';
import { consoleViewer } from '../../../../lib/console-viewer';

export const metadata: Metadata = { title: 'Sign in · Console · StreamerPay' };

/** Console sign-in with a passkey (plan 3.4 Auth, 3.9). A signed-in founder goes straight in. */
export default async function SignInPage() {
  if (await consoleViewer(await headers())) redirect('/console/queue');
  return (
    <div className={styles.card}>
      <span className={styles.brand}>
        <Wordmark size="sm" /> <span className={`t-label ${styles.muted}`}>Console</span>
      </span>
      <h1 className="t-h3">Sign in</h1>
      <p className={`t-body ${styles.muted}`}>
        Use the passkey on this device, or your security key.
      </p>
      <SignInForm />
      <p className={`t-body-sm ${styles.muted}`}>
        Lost your passkeys? Another owner can send you a recovery link.
      </p>
    </div>
  );
}
