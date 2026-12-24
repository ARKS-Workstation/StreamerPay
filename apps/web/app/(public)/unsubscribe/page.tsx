import { recipientState } from '@sp/db';
import { maskEmail, PREFERENCES_PATH, sendPolicy } from '@sp/domain';
import { Button } from '@sp/ui/components';
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';

import { webSql } from '../../../lib/db';
import { tokenParam, tokenQuery, unsubscribeEmail } from '../../../lib/unsubscribe';
import { InvalidLink } from './invalid-link';
import styles from './unsubscribe.module.css';

export const metadata: Metadata = {
  title: 'Unsubscribe · StreamerPay',
  robots: { index: false, follow: false },
};

/**
 * The footer link's page (plan 3.7, design 7.3): one sentence and one "Unsubscribe" button. Opening
 * it changes nothing, so a link scanner can't unsubscribe anyone; the button posts. An address
 * that is already unsubscribed goes straight to its preferences, unless it has signed up for a
 * launch email since, which the button stops too.
 */
export default async function UnsubscribePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const token = tokenParam((await searchParams).t);
  const email = unsubscribeEmail(token);
  if (!token || !email) return <InvalidLink />;
  const state = await recipientState(webSql(), email);
  if (state.suppression && !sendPolicy('launch', state).send) {
    redirect(`${PREFERENCES_PATH}${tokenQuery(token)}`);
  }

  return (
    <div className={styles.column} data-unsubscribe="confirm">
      <div className={styles.intro}>
        <h1 className="t-h2">Unsubscribe</h1>
        <p className={`t-body-lg ${styles.muted}`}>
          Stop news, invitations, tips and recaps to{' '}
          <span className={styles.address}>{maskEmail(email)}</span>?
        </p>
      </div>
      <form method="post" action="/unsubscribe/confirm" className={styles.form}>
        <input type="hidden" name="t" value={token} />
        <Button type="submit" variant="primary" size="lg">
          Unsubscribe
        </Button>
      </form>
    </div>
  );
}
