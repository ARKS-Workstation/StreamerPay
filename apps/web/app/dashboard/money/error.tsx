'use client';

import { Banner, Button } from '@sp/ui/components';
import { RotateCw } from 'lucide-react';

import styles from '../../../dashboard-ui/dashboard.module.css';

/** The Money page while the books cannot be read (design 7.2 Sale list): that, and Retry. */
export default function MoneyError({ retry }: { retry: () => void }) {
  return (
    <div className={styles.page} data-money-error="">
      <h1 className="t-h2">Money</h1>
      <div className={styles.section}>
        <Banner
          inColumn
          level="danger"
          message="We couldn’t load your sales. Nothing happened to your money."
        />
        <div>
          <Button variant="secondary" icon={RotateCw} onClick={retry}>
            Retry
          </Button>
        </div>
      </div>
    </div>
  );
}
