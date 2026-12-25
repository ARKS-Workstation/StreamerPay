import type { SeenMoney } from '@sp/db';
import Link from 'next/link';

import type { BalanceView, PayoutBarView, SaleRowView } from '../lib/money';
import { BalanceSummary } from './balance-summary';
import styles from './dashboard.module.css';
import money from './money.module.css';
import { PayoutBar } from './payout-bar';
import { SaleList } from './sale-list';

/**
 * A creator's money on Home (design 7.3): what it is doing, how far it is to the next payout, and
 * their latest sales.
 */
export function LatestMoney({
  balance,
  bar,
  rows,
  handle,
  seen,
}: {
  balance: BalanceView;
  bar: PayoutBarView;
  rows: readonly SaleRowView[];
  handle: string;
  seen: SeenMoney;
}) {
  return (
    <section className={money.latest} aria-labelledby="your-money">
      <h2 id="your-money" className="t-h4">
        Your money
      </h2>
      <BalanceSummary balance={balance} handle={handle} seen={seen} />
      <PayoutBar bar={bar} handle={handle} seen={seen} />
      {rows.length > 0 ? (
        <>
          <SaleList rows={rows} label="Your latest sales" />
          <p>
            <Link href="/dashboard/money" className="t-body sp-tap">
              All your sales
            </Link>
          </p>
        </>
      ) : (
        <p className={`t-body ${styles.quiet}`}>
          No sales yet. Your first one shows up here the moment it happens.
        </p>
      )}
    </section>
  );
}
