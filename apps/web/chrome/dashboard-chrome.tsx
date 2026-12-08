import { Wordmark } from '@sp/ui/components';
import Link from 'next/link';
import type { ReactNode } from 'react';

import styles from './chrome.module.css';
import { DASHBOARD_NAV, DASHBOARD_TABS } from './nav';
import { NavList } from './nav-list';
import { SiteMenu } from './site-menu';
import { MAIN_ID, SkipLink } from './skip-link';
import { StatusBanner } from './status-banner';

const HOME = '/dashboard';

/**
 * The creator dashboard layout (design 5.2, 7.3): a 240px sidebar with Home, Money, Content,
 * Tools, Invite and Settings from `lg` up, the page on the grid beside it. Below `lg`, a top bar
 * (the wordmark and a menu holding Invite and Settings) and a bottom tab bar with the other four.
 * `actions` go to the right of the top bar at every size (the streamer-safe toggle, M1a.35); with
 * none, the top bar is left out from `lg` up, where the sidebar holds everything. The status
 * banner sits under the top bar.
 */
export function DashboardChrome({
  children,
  actions,
}: {
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className={styles.withSidebar} data-layout="dashboard">
      <SkipLink />
      <aside className={`${styles.sidebar} ${styles.dashboardSidebar}`}>
        <Link href={HOME} className={styles.brand} aria-label="StreamerPay dashboard">
          <Wordmark />
        </Link>
        <nav aria-label="Dashboard">
          <NavList items={DASHBOARD_NAV} variant="sidebar" root={HOME} />
        </nav>
      </aside>
      <div className={styles.column}>
        <header className={styles.topBar} data-collapse-at-lg={actions ? undefined : ''}>
          <Link
            href={HOME}
            className={`${styles.brand} ${styles.topBarBrand}`}
            aria-label="StreamerPay dashboard"
          >
            <Wordmark size="sm" />
          </Link>
          <div className={styles.topBarActions}>{actions}</div>
          <div className={styles.topBarMenu}>
            <SiteMenu items={DASHBOARD_NAV.slice(DASHBOARD_TABS)} label="Menu" root={HOME} />
          </div>
        </header>
        <StatusBanner />
        <main id={MAIN_ID} tabIndex={-1} className={`${styles.main} ${styles.dashboardMain}`}>
          {children}
        </main>
      </div>
      <nav aria-label="Dashboard" className={styles.tabBar}>
        <NavList items={DASHBOARD_NAV.slice(0, DASHBOARD_TABS)} variant="tabs" root={HOME} />
      </nav>
    </div>
  );
}
