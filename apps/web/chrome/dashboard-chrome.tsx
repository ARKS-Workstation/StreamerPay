import { Wordmark } from '@sp/ui/components';
import Link from 'next/link';
import type { ReactNode } from 'react';

import styles from './chrome.module.css';
import { DASHBOARD_FOOT, DASHBOARD_NAV, DASHBOARD_TABS } from './nav';
import { NavList } from './nav-list';
import { SiteMenu } from './site-menu';
import { MAIN_ID, SkipLink } from './skip-link';
import { StatusBanner } from './status-banner';

const HOME = '/dashboard';

/**
 * The creator dashboard layout (design 5.2, 7.3): a 240px sidebar with Home, Money, Content,
 * Tools, Invite and Settings, and Help and "Sign out" at its foot, from `lg` up, the page on the
 * grid beside it. Below `lg`, a top bar (the wordmark and a menu holding Invite, Settings, Help and
 * "Sign out") and a bottom tab bar with the other four.
 * `actions` (the streamer-safe toggle) go to the right of the top bar at every size. `live`, while
 * we see them live, goes before those; a phone's top bar is full, so there it has a strip of its
 * own under it. Then come the status banner and `news`, what we have to tell this creator.
 */
export function DashboardChrome({
  children,
  live,
  actions,
  news,
}: {
  children: ReactNode;
  /** The LIVE indicator, or nothing. */
  live: ReactNode;
  actions: ReactNode;
  news?: ReactNode;
}) {
  return (
    <div className={styles.withSidebar} data-layout="dashboard">
      <SkipLink />
      <aside className={`${styles.sidebar} ${styles.dashboardSidebar}`}>
        <Link href={HOME} className={styles.brand} aria-label="StreamerPay dashboard">
          <Wordmark />
        </Link>
        <nav aria-label="Dashboard" className={styles.dashboardNav}>
          <NavList items={[...DASHBOARD_NAV, ...DASHBOARD_FOOT]} variant="sidebar" root={HOME} />
        </nav>
      </aside>
      <div className={styles.column}>
        <header className={styles.topBar}>
          <Link
            href={HOME}
            className={`${styles.brand} ${styles.topBarBrand}`}
            aria-label="StreamerPay dashboard"
          >
            <Wordmark size="sm" />
          </Link>
          <div className={styles.topBarActions}>
            <div className={styles.topBarLive}>{live}</div>
            {actions}
          </div>
          <div className={styles.topBarMenu}>
            <SiteMenu
              items={[...DASHBOARD_NAV.slice(DASHBOARD_TABS), ...DASHBOARD_FOOT]}
              label="Menu"
              root={HOME}
            />
          </div>
        </header>
        <div className={styles.liveStrip}>{live}</div>
        <StatusBanner />
        {news}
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
