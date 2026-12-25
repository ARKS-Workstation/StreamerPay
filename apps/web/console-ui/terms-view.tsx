import type { TermsAnnouncement } from '@sp/db';
import Link from 'next/link';

import { ruleName, standWords, termsDay, toldWords } from '../chrome/terms-copy';
import type { TermsStand } from '../lib/terms-notice';
import lists from './answers.module.css';
import styles from './console.module.css';
import { LongText } from './long-text';
import notices from './person-history.module.css';
import { StandLine, TermsForm, type TermsRuleChoice } from './terms-form';

/**
 * New Creator Terms (29.2 to 29.9): where the version on the site stands with those who agreed to
 * an earlier one, the form that announces it, and what was announced, word for word.
 */
export function TermsView({
  stand,
  rules,
  max,
  announced,
  when,
}: {
  stand: TermsStand;
  /** The kinds of change to choose from, while it can be announced. */
  rules: readonly TermsRuleChoice[];
  /** The longest that each of the founder's texts gets. */
  max: number;
  /** The newest first. */
  announced: readonly TermsAnnouncement[];
  when: (at: Date) => string;
}) {
  return (
    <>
      <div className={styles.section}>
        <h1 className="t-h2">New Creator Terms</h1>
        <StandLine state={stand.state}>{standWords(stand)}</StandLine>
        <p className={`t-body ${styles.muted}`}>
          Every creator who agreed to an earlier version hears about a new one before it starts, by
          email and on their dashboard. <Link href="/terms/creator">Read the text on the site</Link>
        </p>
      </div>
      {stand.state === 'ready' ? (
        <section className={styles.section} aria-labelledby="announce">
          <h2 className="t-h3" id="announce">
            Announce version {stand.version}
          </h2>
          <TermsForm rules={rules} max={max} />
        </section>
      ) : null}
      {announced.length > 0 ? (
        <section className={styles.section} aria-labelledby="announced">
          <h2 className="t-h3" id="announced">
            Announced
          </h2>
          <ul className={lists.list} aria-labelledby="announced">
            {announced.map((one) => (
              <li key={one.version} className={lists.entry} data-version={one.version}>
                <div className={lists.head}>
                  <h3 className="t-label">
                    Version {one.version}, from {termsDay(one.startsOn)}
                  </h3>
                </div>
                <p className="t-body-sm">
                  {ruleName(one.rule)}. {toldWords(one)}
                </p>
                <p className={`t-body-sm ${styles.muted}`} data-when="">
                  Announced {when(one.announcedAt)} by {one.announcedBy ?? 'a former founder'}
                </p>
                <details className={lists.more}>
                  <summary>
                    <span className="t-label">What they were told</span>
                  </summary>
                  <LongText
                    label={`What they were told about version ${one.version}`}
                    className={notices.text}
                    role="group"
                  >
                    {`${one.subject}\n\n${one.body}`}
                  </LongText>
                </details>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
