import styles from '../../../dashboard-ui/dashboard.module.css';
import { EmptySection } from '../../../dashboard-ui/empty-section';
import { creatorLink, dashboardCreator } from '../../../lib/dashboard-viewer';
import { privatePageMetadata } from '../../../lib/metadata';

export const metadata = privatePageMetadata('Money');

/** Dashboard Money (plan 9.4): balances by state and the sale list. */
export default async function MoneyPage() {
  const { handle } = await dashboardCreator();
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Money</h1>
      <EmptySection section="money" link={creatorLink(handle)} />
    </div>
  );
}
