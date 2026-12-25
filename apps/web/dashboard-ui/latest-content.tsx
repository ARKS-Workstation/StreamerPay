import type { DateContext } from '@sp/ui/format';
import Link from 'next/link';

import type { ContentRow } from '../lib/content';
import { ContentRows } from './content-rows';
import styles from './dashboard.module.css';

/** The creator's latest streams and videos on Home (design 7.3), once there are any. */
export function LatestContent({
  rows,
  dates,
}: {
  rows: readonly ContentRow[];
  dates: DateContext;
}) {
  if (rows.length === 0) return null;
  return (
    <section className={styles.section} aria-labelledby="latest-content">
      <h2 id="latest-content" className="t-h4">
        Latest content
      </h2>
      <ContentRows rows={rows} dates={dates} label="Your latest streams and videos" />
      <p>
        <Link href="/dashboard/content" className="t-body sp-tap">
          All your content
        </Link>
      </p>
    </section>
  );
}
