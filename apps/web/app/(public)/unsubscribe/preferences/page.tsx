import { recipientState } from '@sp/db';
import {
  maskEmail,
  PREFERENCE_CATEGORIES,
  sendPolicy,
  switchIsOn,
  UNSUBSCRIBE_PAGE_PATH,
} from '@sp/domain';
import { Button, ButtonLink, Switch } from '@sp/ui/components';
import { CircleCheck } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';

import { webSql } from '../../../../lib/db';
import { EMAIL_SWITCHES } from '../../../../lib/email-switches';
import { tokenParam, tokenQuery, unsubscribeEmail } from '../../../../lib/unsubscribe';
import { InvalidLink } from '../invalid-link';
import styles from '../unsubscribe.module.css';

export const metadata: Metadata = {
  title: 'Email preferences · StreamerPay',
  robots: { index: false, follow: false },
};

/**
 * Email preferences (plan 3.7, 11.2; design 7.3), reached by the same signed link. After an
 * unsubscribe: "You're unsubscribed. Receipts and payout notices still arrive." and the switches,
 * all off, with "Save". Somebody who signed up for a launch email after turning the news off
 * still gets that one, so the page says so and how to stop it. An address stopped for a bounce, a
 * complaint or by us has no switches: only we can start that mail again.
 */
export default async function PreferencesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const token = tokenParam(params.t);
  const email = unsubscribeEmail(token);
  if (!token || !email) return <InvalidLink />;
  const state = await recipientState(webSql(), email);
  const { suppression } = state;
  const masked = maskEmail(email);

  if (suppression && suppression !== 'unsubscribe') {
    return (
      <div className={styles.column} data-unsubscribe="stopped">
        <div className={styles.intro}>
          <h1 className="t-h2">Email to this address is stopped.</h1>
          <p className={`t-body-lg ${styles.muted}`}>
            We send nothing to <span className={styles.address}>{masked}</span>, receipts included.
            To start again, contact us.
          </p>
        </div>
        <div>
          <ButtonLink href="/contact" variant="secondary">
            Contact us
          </ButtonLink>
        </div>
      </div>
    );
  }

  const switches = PREFERENCE_CATEGORIES.map((name) => ({
    name,
    ...EMAIL_SWITCHES[name],
    on: switchIsOn(name, state),
  }));
  const allOff = switches.every(({ on }) => !on);
  const launchOnly = sendPolicy('launch', state).send && !switchIsOn('lead_mail', state);
  const saved = params.saved === '1';

  return (
    <div className={styles.column} data-unsubscribe="preferences">
      <div className={styles.intro}>
        <h1 className="t-h2">
          {allOff && !launchOnly ? 'You’re unsubscribed.' : 'Email preferences'}
        </h1>
        <p className={`t-body-lg ${styles.muted}`}>
          Receipts and payout notices still arrive.
          {launchOnly ? (
            <>
              {' '}
              So does any launch email you signed up for. To stop that too,{' '}
              <Link href={`${UNSUBSCRIBE_PAGE_PATH}${tokenQuery(token)}`}>unsubscribe</Link>.
            </>
          ) : null}
        </p>
      </div>
      <form method="post" action="/unsubscribe/preferences/save" className={styles.form}>
        <input type="hidden" name="t" value={token} />
        <input
          type="hidden"
          name="was"
          value={switches.flatMap(({ name, on }) => (on ? [name] : [])).join(' ')}
        />
        <fieldset className={styles.switches}>
          <legend className={`t-label ${styles.legend}`}>
            Mail to <span className={styles.address}>{masked}</span>
          </legend>
          {switches.map(({ name, label, note, on }) => (
            <Switch key={name} name={name} label={label} note={note} defaultChecked={on} />
          ))}
        </fieldset>
        <div className={styles.actions}>
          <Button type="submit" variant="primary">
            Save
          </Button>
          {saved ? (
            <p role="status" className={`t-body-sm sp-fade-in ${styles.saved}`}>
              <CircleCheck aria-hidden size={16} className={`sp-check-in ${styles.savedIcon}`} />
              Saved.
            </p>
          ) : null}
        </div>
      </form>
    </div>
  );
}
