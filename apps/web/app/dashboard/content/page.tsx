import styles from '../../../dashboard-ui/dashboard.module.css';
import { EmptySection } from '../../../dashboard-ui/empty-section';
import { dashboardCreator } from '../../../lib/dashboard-viewer';
import { privatePageMetadata } from '../../../lib/metadata';

export const metadata = privatePageMetadata('Content');

/** Dashboard Content (plan 9.4): the creator's streams and videos with one of our games. */
export default async function ContentPage() {
  await dashboardCreator();
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Content</h1>
      <EmptySection section="content" />
    </div>
  );
}
