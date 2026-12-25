import { CopyBlock } from '@sp/ui/components';

import styles from '../../../dashboard-ui/dashboard.module.css';
import { EmptySection } from '../../../dashboard-ui/empty-section';
import { InviteCard } from '../../../dashboard-ui/invite-card';
import { dashboardCreator, hidePrivate } from '../../../lib/dashboard-viewer';
import { creatorInvite } from '../../../lib/invites';
import { privatePageMetadata } from '../../../lib/metadata';
import { invitedView, moneyFromInvited } from '../../../lib/money';
import { readerDateContext } from '../../../lib/reader';

export const metadata = privatePageMetadata('Invite');

/**
 * Dashboard Invite (plan 9.4, 12.7, T49): locked until the creator has gone live with their link;
 * then their invite link, what those who came with it bring them (12.6), and the texts that go with
 * it, in a message and where others can read it.
 */
export default async function InvitePage() {
  const creator = await dashboardCreator();
  const [invite, money, dates, hide] = await Promise.all([
    creatorInvite(creator),
    moneyFromInvited(creator.creatorId),
    readerDateContext(),
    hidePrivate(),
  ]);
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Invite</h1>
      {invite ? (
        <>
          <InviteCard invite={invite} invited={invitedView(money, { dates, hide })} />
          <section className={styles.section} aria-labelledby="invite-texts">
            <div className={styles.heading}>
              <h2 id="invite-texts" className="t-h4">
                Text to paste
              </h2>
              <p className={`t-body ${styles.quiet}`}>
                Send it to streamers you know, and make it sound like you. Promise nothing about
                what they will earn.
              </p>
            </div>
            <ul className={styles.links}>
              <li className={styles.kitPart} data-invite-text="message">
                <span className={styles.heading}>
                  <span className="t-label">Message</span>
                  <span className={`t-body-sm ${styles.quiet}`}>
                    For a DM. Your invite link is already in it.
                  </span>
                </span>
                <CopyBlock label="Message for a DM" value={invite.message} />
              </li>
              <li className={styles.kitPart} data-invite-text="disclosure">
                <span className={styles.heading}>
                  <span className="t-label">Referral line</span>
                  <span className={`t-body-sm ${styles.quiet}`}>
                    Goes with your link wherever others can read it.
                  </span>
                </span>
                <CopyBlock label="Referral line" value={invite.disclosure} />
              </li>
            </ul>
          </section>
        </>
      ) : (
        <EmptySection section="invite" />
      )}
    </div>
  );
}
