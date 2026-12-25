import { Banner, Button, ButtonLink, Checkbox, CodeChip } from '@sp/ui/components';
import Link from 'next/link';

import { CLOSE_ACCOUNT_ID } from '../dashboard-ui/places';
import { EMAIL_SWITCHES } from '../lib/email-switches';
import { DASHBOARD_PATH } from '../lib/join';
import { LEGAL_PLACES, writtenDay } from '../lib/legal';
import type { LegalDocument } from '../lib/legal-document';
import { ReferredBy } from './referred-by';
import styles from './terms-step.module.css';
import { termsSummary } from './terms-summary';

/** Where "I agree" posts. */
export const AGREE_PATH = '/join/terms/agree';

/**
 * The last step of signing up (plan 9.1, design 7.3): the creator's new code, the terms in five
 * lines, who invited them if somebody did (their referral counts from here on, 36.6), whether we
 * may send tips (Creator Terms 26.3), "I agree". A creator who agreed to an
 * earlier version is told the terms changed instead; their code is nothing new, so it is not
 * revealed again, and what they chose about tips stands. They can also carry on without agreeing
 * (29.9), and are asked again at the next sign-in.
 */
export function TermsStep({
  code,
  terms,
  inviter,
  again,
  tips,
}: {
  code: string;
  terms: LegalDocument;
  /** What we call who invited them. */
  inviter: string | null;
  /** They agreed to an earlier version. */
  again: boolean;
  /** Whether tips are on for their address now. */
  tips: boolean;
}) {
  return (
    <div className={styles.step}>
      {again ? (
        <header className={styles.head}>
          <h1 className="t-h1">The Creator Terms have changed.</h1>
          <p className={`t-body-lg ${styles.quiet}`}>
            This version is from <span data-version="">{writtenDay(terms.updated)}</span>. Your code
            and your dashboard keep working while you decide.
          </p>
        </header>
      ) : (
        <header className={styles.head}>
          <h1 className="t-h1">This is your code.</h1>
          <p>
            <CodeChip code={code} reveal />
          </p>
          <p className={`t-body-lg ${styles.quiet}`}>
            Buyers type it on a game’s page or follow your link. The sale is then credited to you.
          </p>
        </header>
      )}
      <section className={styles.terms} aria-labelledby="terms">
        <h2 id="terms" className="t-h3">
          The terms in five lines
        </h2>
        {terms.status === 'draft' ? (
          <div className={styles.draft} data-draft="">
            <Banner
              level="warning"
              dismissible={false}
              message="DRAFT. A lawyer hasn’t approved the terms yet, and they can still change."
            />
          </div>
        ) : null}
        <ol className={`t-body ${styles.lines}`}>
          {termsSummary().map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ol>
        <p className="t-body">
          <Link href={LEGAL_PLACES.creator.path} className="sp-tap">
            Read the full terms
          </Link>
        </p>
      </section>
      {inviter && !again ? <ReferredBy name={inviter} /> : null}
      <form method="post" action={AGREE_PATH} className={styles.agree}>
        <input type="hidden" name="version" value={terms.version} />
        {again ? null : (
          <>
            {/* A form leaves out a box that is not ticked: this says it was there. */}
            <input type="hidden" name="tips" value="asked" />
            <Checkbox
              name="tips"
              value="on"
              defaultChecked={tips}
              label={`Email me ${EMAIL_SWITCHES.nudges.label.toLowerCase()}`}
              note={`${EMAIL_SWITCHES.nudges.note} You can change this in Settings.`}
            />
          </>
        )}
        <div className={styles.answers}>
          <Button type="submit" variant="primary" size="lg">
            I agree
          </Button>
          {again ? (
            <ButtonLink href={DASHBOARD_PATH} variant="ghost" size="lg">
              Not now
            </ButtonLink>
          ) : null}
        </div>
        <p className={`t-body-sm ${styles.quiet}`}>
          You agree to the Creator Terms, version <span data-version="">{terms.version}</span>. The{' '}
          <Link href={LEGAL_PLACES.privacy.path}>Privacy Policy</Link> says what we keep about you.
          {again ? (
            <>
              {' '}
              If you don’t want to agree at all, you can{' '}
              <Link href={`${DASHBOARD_PATH}/settings#${CLOSE_ACCOUNT_ID}`}>
                close your account
              </Link>
              . What you’ve earned stays under the terms you agreed to.
            </>
          ) : null}
        </p>
      </form>
    </div>
  );
}
