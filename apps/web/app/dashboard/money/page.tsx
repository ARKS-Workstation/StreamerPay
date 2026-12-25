import { Suspense } from 'react';

import Link from 'next/link';

import { BalanceSummary } from '../../../dashboard-ui/balance-summary';
import content from '../../../dashboard-ui/content.module.css';
import styles from '../../../dashboard-ui/dashboard.module.css';
import { EmptySection } from '../../../dashboard-ui/empty-section';
import { HoldList } from '../../../dashboard-ui/hold-list';
import { InvitedMoney } from '../../../dashboard-ui/invited-money';
import { MoneySkeleton } from '../../../dashboard-ui/money-skeleton';
import { OwnPurchases } from '../../../dashboard-ui/own-purchases';
import { PayoutBar } from '../../../dashboard-ui/payout-bar';
import { SaleList } from '../../../dashboard-ui/sale-list';
import { pageNumber } from '../../../lib/content';
import type { DashboardCreator } from '../../../lib/creator';
import { creatorLink, dashboardCreator, hidePrivate } from '../../../lib/dashboard-viewer';
import { webCompany } from '../../../lib/env';
import { privatePageMetadata } from '../../../lib/metadata';
import {
  balanceView,
  creatorMoney,
  holdsView,
  invitedView,
  ownPurchasesView,
  payoutBarView,
  saleRowView,
  seenView,
} from '../../../lib/money';
import { readerDateContext } from '../../../lib/reader';

export const metadata = privatePageMetadata('Money');

/** Rows on a page. */
const PAGE = 20;
const address = (page: number) => `/dashboard/money${page > 1 ? `?page=${page}` : ''}`;

/**
 * Dashboard Money (plan 5.6, 9.4, 9.10; design 7.2): what a creator's money is doing, how far it is to
 * the next payout, what is on hold and why, every sale with their code, what the streamers they
 * invited bring them, and the orders that count as their own.
 */
export default async function MoneyPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string | string[] }>;
}) {
  // Asked before anything is sent: a visitor who is not signed in goes on to `/join`.
  const creator = await dashboardCreator();
  const page = pageNumber((await searchParams).page);
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Money</h1>
      <Suspense key={page} fallback={<MoneySkeleton />}>
        <TheirMoney creator={creator} page={page} />
      </Suspense>
    </div>
  );
}

async function TheirMoney({ creator, page }: { creator: DashboardCreator; page: number }) {
  const { creatorId, handle } = creator;
  const [money, dates, hide] = await Promise.all([
    creatorMoney(creatorId, { skip: (page - 1) * PAGE, limit: PAGE }),
    readerDateContext(),
    hidePrivate(),
  ]);
  const reader = { dates, hide };
  const { rows, more } = money.sales;
  const invited = invitedView(money, reader);
  const seen = seenView(money.seen, reader);
  return (
    <>
      <BalanceSummary balance={balanceView(money.balances, reader)} handle={handle} seen={seen} />
      <PayoutBar bar={payoutBarView(money, reader)} handle={handle} seen={seen} />
      <HoldList holds={holdsView(money.balances, reader)} />
      <section className={styles.section} aria-labelledby="sales">
        <div className={styles.heading}>
          <h2 id="sales" className="t-h4">
            Sales
          </h2>
          {rows.length > 0 ? (
            <p className={`t-body ${styles.quiet}`}>
              Every sale with your code and what it brings you, the newest first. Who bought stays
              private, for you too.
            </p>
          ) : null}
        </div>
        {rows.length > 0 ? (
          <SaleList rows={rows.map((row) => saleRowView(row, reader))} label="Your sales" />
        ) : page > 1 ? (
          <p className={`t-body ${styles.quiet}`}>Nothing older.</p>
        ) : (
          <EmptySection section="money" link={creatorLink(handle)} />
        )}
        {page > 1 || more ? (
          <nav className={content.pages} aria-label="Pages">
            {page > 1 ? (
              <Link href={address(page - 1)} className="t-body sp-tap">
                Newer
              </Link>
            ) : null}
            {more ? (
              <Link href={address(page + 1)} className="t-body sp-tap">
                Older
              </Link>
            ) : null}
          </nav>
        ) : null}
      </section>
      {invited ? (
        <section className={styles.section} aria-labelledby="invited">
          <h2 id="invited" className="t-h4">
            From streamers you invited
          </h2>
          <InvitedMoney invited={invited} />
        </section>
      ) : null}
      <OwnPurchases own={ownPurchasesView(money.own, reader)} contact={webCompany().contactEmail} />
    </>
  );
}
