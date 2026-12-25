import { Skeleton } from '@sp/ui/components';

import styles from './dashboard.module.css';
import money from './money.module.css';

/** The shape of the Money page while the books are being read (design 7.2 Sale list). */
export function MoneySkeleton() {
  return (
    <>
      <div className={money.ready} aria-busy="true" data-money-loading="">
        <span className="sp-visually-hidden">Loading your money</span>
        <Skeleton className={money.shapeDisplay} />
        <Skeleton className={money.shapeWords} />
      </div>
      <div className={`${styles.section} ${money.shapeRows}`} aria-hidden="true">
        {Array.from({ length: 6 }, (_, at) => (
          <Skeleton key={at} />
        ))}
      </div>
    </>
  );
}
