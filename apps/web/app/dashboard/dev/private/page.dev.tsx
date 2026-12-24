import { Money, PrivateText } from '@sp/ui/components';

import styles from '../../../../dashboard-ui/dashboard.module.css';
import { hidePrivate } from '../../../../lib/dashboard-viewer';

/**
 * Every kind of private value, and what stays beside it (development only): the checks of
 * streamer-safe mode read this page's source (design 8.1).
 */
export default async function PrivateValuesPreview() {
  const hide = await hidePrivate();
  return (
    <div className={styles.page} data-private-values="">
      <h1 className="t-h2">Private values</h1>
      <ul className={styles.links}>
        <li>
          <span>Cleared</span>
          <Money cents={hide(987_654n)} size="mono-display" countUp="preview:cleared" />
        </li>
        <li>
          <span>Pending</span>
          <Money cents={hide(4321n)} size="mono-lg" />
        </li>
        <li>
          <span>Account email</span>
          <PrivateText label="Account email" value={hide('maya.account@example.test')} />
        </li>
        <li>
          <span>Bank account</span>
          <PrivateText label="Bank account" value={hide('•••• 4821')} />
        </li>
        <li>
          <span>Sales</span>
          <span data-count="">17</span>
        </li>
      </ul>
    </div>
  );
}
