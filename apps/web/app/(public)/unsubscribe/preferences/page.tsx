import { recipientState } from '@sp/db';
import { maskEmail, type PreferenceCategory } from '@sp/domain';
import { Button, ButtonLink, Switch } from '@sp/ui/components';
import { CircleCheck } from 'lucide-react';
import type { Metadata } from 'next';

import { webSql } from '../../../../lib/db';
import { tokenParam, unsubscribeEmail } from '../../../../lib/unsubscribe';
import { InvalidLink } from '../invalid-link';
import styles from '../unsubscribe.module.css';

export const metadata: Metadata = {
  title: 'Email preferences · StreamerPay',
  robots: { index: false, follow: false },
};

/** The switches (design 7.3), in the order the page shows them. */
const SWITCHES: { name: PreferenceCategory; label: string; note: string }[] = [
  {
    name: 'lead_mail',
    label: 'Lead and launch mail',
    note: 'Invitations, launch news and playtest builds.',
  },
  { name: 'nudges', label: 'Nudges', note: 'Reminders about your code, links and invites.' },
  { name: 'recaps', label: 'Recaps', note: 'How a stream went, after it ends.' },
];

/**
 * Email preferences (plan 3.7, 11.2; design 7.3), reached by the same signed link. After an
 * unsubscribe: "You're unsubscribed. Receipts and payout notices still arrive." and the switches,
 * all off, with "Save". An address stopped for a bounce, a complaint or by us has no switches:
 * only we can start that mail again.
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
  const { suppression, preferences } = await recipientState(webSql(), email);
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

  // What each switch means now: a choice made, or the default (off after an unsubscribe).
  const on = (name: PreferenceCategory): boolean =>
    preferences[name] ?? suppression !== 'unsubscribe';
  const allOff = SWITCHES.every(({ name }) => !on(name));
  const saved = params.saved === '1';

  return (
    <div className={styles.column} data-unsubscribe="preferences">
      <div className={styles.intro}>
        <h1 className="t-h2">{allOff ? 'You’re unsubscribed.' : 'Email preferences'}</h1>
        <p className={`t-body-lg ${styles.muted}`}>Receipts and payout notices still arrive.</p>
      </div>
      <form method="post" action="/unsubscribe/preferences/save" className={styles.form}>
        <input type="hidden" name="t" value={token} />
        <fieldset className={styles.switches}>
          <legend className={`t-label ${styles.legend}`}>
            Mail to <span className={styles.address}>{masked}</span>
          </legend>
          {SWITCHES.map(({ name, label, note }) => (
            <Switch key={name} name={name} label={label} note={note} defaultChecked={on(name)} />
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
