import styles from '../../../dashboard-ui/dashboard.module.css';
import { EmptySection } from '../../../dashboard-ui/empty-section';
import { dashboardCreator } from '../../../lib/dashboard-viewer';
import { privatePageMetadata } from '../../../lib/metadata';

export const metadata = privatePageMetadata('Invite');

/** Dashboard Invite (plan 9.4, T49): locked until the creator has gone live with their link. */
export default async function InvitePage() {
  await dashboardCreator();
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Invite</h1>
      <EmptySection section="invite" />
    </div>
  );
}
