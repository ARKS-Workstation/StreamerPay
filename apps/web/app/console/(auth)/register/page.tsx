import { Wordmark } from '@sp/ui/components';
import type { Metadata } from 'next';

import styles from '../../../../console-ui/console.module.css';
import { RegisterForm } from '../../../../console-ui/register-form';

export const metadata: Metadata = {
  title: 'Set up a passkey · Console · StreamerPay',
  referrer: 'no-referrer',
};

/**
 * Registering a passkey through a one-time invite or recovery link (plan 3.9, M0.24b): the link is
 * `/console/register#<token>`; the form reads the token in the browser.
 */
export default function RegisterPage() {
  return (
    <div className={styles.card}>
      <span className={styles.brand}>
        <Wordmark size="sm" /> <span className={`t-label ${styles.muted}`}>Console</span>
      </span>
      <h1 className="t-h3">Set up a passkey</h1>
      <p className={`t-body ${styles.muted}`}>
        This link works once. The passkey you make here signs you in to the console from now on.
      </p>
      <RegisterForm />
    </div>
  );
}
