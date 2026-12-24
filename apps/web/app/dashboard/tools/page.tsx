import styles from '../../../dashboard-ui/dashboard.module.css';
import { EmptySection } from '../../../dashboard-ui/empty-section';
import { dashboardCreator } from '../../../lib/dashboard-viewer';
import { privatePageMetadata } from '../../../lib/metadata';

export const metadata = privatePageMetadata('Tools');

/** Dashboard Tools (plan 9.4): chat commands, the overlay and the in-game badge. */
export default async function ToolsPage() {
  await dashboardCreator();
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Tools</h1>
      <EmptySection section="tools" />
    </div>
  );
}
