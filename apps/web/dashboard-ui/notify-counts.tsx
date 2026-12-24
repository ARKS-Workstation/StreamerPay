import type { NotifyCount } from '@sp/db';

import styles from './dashboard.module.css';

/**
 * The notify-me counters (plan 9.5, design 7.2): for each game that is not out yet, how many people
 * confirmed that they want to hear of its launch, through this creator's code. Never who they are.
 */
export function NotifyCounts({ counts }: { counts: readonly NotifyCount[] }) {
  if (counts.length === 0) return null;
  const none = counts.every(({ signups }) => signups === 0);
  return (
    <section className={styles.section} aria-labelledby="notify-counts">
      <div className={styles.heading}>
        <h2 id="notify-counts" className="t-h4">
          Notify-me sign-ups
        </h2>
        <p className={`t-body ${styles.quiet}`}>
          {none
            ? 'Drop your link in chat and watch this move.'
            : 'People who came through your link and asked to hear when a game launches.'}
        </p>
      </div>
      <ul className={styles.counts}>
        {counts.map(({ slug, title, signups }) => (
          <li key={slug} data-notify-count={slug}>
            <span className={styles.linkName}>
              <span className={styles.dot} data-game={slug} aria-hidden="true" />
              <span className="t-body">{title}</span>
            </span>
            <span className="t-mono-xl">{signups.toLocaleString('en-US')}</span>
            <span className={`t-body-sm ${styles.quiet}`}>
              {signups === 1 ? 'confirmed sign-up' : 'confirmed sign-ups'}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
