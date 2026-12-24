import { Lock } from 'lucide-react';

import styles from './dashboard.module.css';

/**
 * The invite card on Home (plan 9.4, T49; design 7.2): always there, and locked until the creator
 * has gone live with their own link.
 */
export function InviteCard() {
  return (
    <section className={styles.card} aria-labelledby="invite-title" data-invite-card="locked">
      <span className={styles.tile} aria-hidden="true">
        <Lock size={20} />
      </span>
      <div className={styles.cardText}>
        <h2 id="invite-title" className="t-h4">
          Invite a streamer
        </h2>
        <p className={`t-body ${styles.quiet}`}>
          Go live with your own link once to unlock invites.
        </p>
      </div>
    </section>
  );
}
