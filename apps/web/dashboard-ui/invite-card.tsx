import { CopyButton, CopyField } from '@sp/ui/components';
import { Lock, UserPlus } from 'lucide-react';

import type { Invite } from '../lib/invites';
import type { InvitedView } from '../lib/money';
import { invitePitch } from '../storefront/pitch';
import styles from './dashboard.module.css';
import { InvitedMoney } from './invited-money';

/**
 * The invite card (plan 9.4, 12.7, T49; design 7.2), always on Home: locked until the creator has
 * gone live with their own link, and then with their invite link, a message to send, and what they
 * get for it. Once somebody has signed up with it, it says what those bring them, all together.
 */
export function InviteCard({
  invite,
  invited,
}: {
  invite: Pick<Invite, 'link' | 'message'> | null;
  invited: InvitedView | null;
}) {
  const Glyph = invite ? UserPlus : Lock;
  return (
    <section
      className={styles.card}
      aria-labelledby="invite-title"
      data-invite-card={invite ? 'unlocked' : 'locked'}
    >
      <span className={styles.tile} aria-hidden="true">
        <Glyph size={20} />
      </span>
      <div className={styles.cardText}>
        <h2 id="invite-title" className="t-h4">
          Invite a streamer
        </h2>
        <p className={`t-body ${styles.quiet}`}>
          {invite ? invitePitch() : 'Go live with your own link once to unlock invites.'}
        </p>
      </div>
      {invite ? (
        <div className={styles.cardBody}>
          <CopyField label="Invite link" value={invite.link} />
          <div>
            <CopyButton value={invite.message}>Copy a ready-to-send DM</CopyButton>
          </div>
        </div>
      ) : null}
      {invited ? (
        <div className={styles.cardBody}>
          <InvitedMoney invited={invited} />
        </div>
      ) : null}
    </section>
  );
}
