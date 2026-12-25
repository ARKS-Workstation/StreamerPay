import { countCreatorSales, creatorSales, getCreator, SALE_VIEWS } from '@sp/db';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { SALE_VIEW_NAMES } from '../../../../../../chrome/sale-copy';
import styles from '../../../../../../console-ui/console.module.css';
import { CreatorSales } from '../../../../../../console-ui/creator-sales';
import imports from '../../../../../../console-ui/lead-import.module.css';
import { requireConsoleViewer } from '../../../../../../lib/console-viewer';
import { saleNotices, saleRow } from '../../../../../../lib/creator-sales';
import { webSql } from '../../../../../../lib/db';
import { webPublicOrigin } from '../../../../../../lib/env';
import { oneParam } from '../../../../../../lib/join';
import { readerDateContext } from '../../../../../../lib/reader';

export const metadata: Metadata = { title: 'Sales of a creator · Console · StreamerPay' };

const PAGE = 50;

/**
 * The sales with a creator's codes (plan 13, 14.2; Creator Terms 8.4, 8.6, 27.2), to look into some of
 * them, take back what was fraud, and credit what we had wrongly taken for their own purchase.
 */
export default async function CreatorSalesPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireConsoleViewer();
  const { id } = await params;
  const query = await searchParams;
  const view = SALE_VIEWS.find((one) => one === query.view) ?? 'credited';
  const before = oneParam(query.before) ?? null;
  const sql = webSql();
  const creator = await getCreator(sql, id, new Date());
  if (!creator) notFound();
  const [found, counts, dates] = await Promise.all([
    // One more than a page, to know whether there is an older one.
    creatorSales(sql, creator.id, { view, before, limit: PAGE + 1 }),
    countCreatorSales(sql, creator.id),
    readerDateContext(),
  ]);
  const shown = found.slice(0, PAGE);
  const last = found.length > PAGE ? shown.at(-1) : undefined;
  const page = `/console/creators/${creator.id}`;
  const path = (one: string, older?: string) =>
    `${page}/sales?view=${one}${older ? `&before=${older}` : ''}`;

  return (
    <div className={styles.page}>
      <p className={`t-body-sm ${styles.address}`}>
        <Link href="/console/creators" className="sp-tap">
          Creators
        </Link>{' '}
        /{' '}
        <Link href={page} className="sp-tap">
          <bdi>{creator.name}</bdi>
        </Link>{' '}
        / Sales
      </p>
      <h1 className={`t-h2 ${styles.address}`}>
        Sales of <bdi>{creator.name}</bdi>
      </h1>
      <p className={`t-body ${styles.muted}`}>
        The paid orders with one of their codes. What you decide about one here stands, and no check
        changes it. Never tell a creator what we know about a buyer, or why an order counts as their
        own.
      </p>
      <ul className={imports.filters} aria-label="Which sales">
        {SALE_VIEWS.map((one) => (
          <li key={one}>
            <Link
              className={`t-body-sm ${imports.filter}`}
              href={path(one)}
              aria-current={one === view ? 'true' : undefined}
            >
              {SALE_VIEW_NAMES[one]}{' '}
              <span className="t-mono-sm" data-count="">
                {counts[one]}
              </span>
            </Link>
          </li>
        ))}
      </ul>
      <CreatorSales
        key={`${view} ${before ?? ''}`}
        creatorId={creator.id}
        view={view}
        rows={shown.map((sale) => saleRow(sale, dates))}
        notices={saleNotices(webPublicOrigin())}
      />
      {last || before ? (
        <nav className={`t-body-sm ${styles.buttonRow}`} aria-label="Pages">
          {before ? <Link href={path(view)}>Newest</Link> : null}
          {last ? <Link href={path(view, last.id)}>Older</Link> : null}
        </nav>
      ) : null}
    </div>
  );
}
