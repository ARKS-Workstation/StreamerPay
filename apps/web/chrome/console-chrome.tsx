import type { ServiceEnvironment } from '@sp/config';
import { Wordmark } from '@sp/ui/components';
import { Animated } from '@sp/ui/motion';
import Link from 'next/link';
import type { ReactNode } from 'react';

import styles from './chrome.module.css';
import { EnvironmentStrip } from './environment-strip';
import { CONSOLE_NAV } from './nav';
import { NavList } from './nav-list';
import { SiteMenu } from './site-menu';
import { MAIN_ID, SkipLink } from './skip-link';
import { StatusBanner } from './status-banner';

/**
 * The ops console layout (plan 14.2, design 5.2, 7.3): the environment strip outside
 * production, then a top bar across the page (the wordmark; `topBar` on the right, which holds
 * the signed-in founder from M1a.10a and the palette trigger from M1b.40), then a 220px sidebar
 * with the §14.2 sections beside fluid content with no maximum width (tables need the room).
 * Below `lg` the sections move into the top bar's menu. Compact density, and no animation beyond
 * press, hover, focus, toasts, skeletons and the loader (design 6.3).
 */
export function ConsoleChrome({
  children,
  environment,
  topBar,
  notice,
}: {
  children: ReactNode;
  environment: ServiceEnvironment['APP_ENV'];
  topBar?: ReactNode;
  /** Shown above every page, under the status banner (the second-passkey prompt). */
  notice?: ReactNode;
}) {
  return (
    <Animated animated={false}>
      <div className={styles.consolePage} data-layout="console" data-density="compact">
        <SkipLink />
        <EnvironmentStrip environment={environment} />
        <header className={`${styles.topBar} ${styles.consoleTopBar}`}>
          <Link href="/console/queue" className={styles.brand} aria-label="StreamerPay console">
            <Wordmark size="sm" /> <span className={`t-label ${styles.consoleName}`}>Console</span>
          </Link>
          <div className={styles.topBarActions}>{topBar}</div>
          <div className={styles.topBarMenu}>
            <SiteMenu items={CONSOLE_NAV} label="Sections" />
          </div>
        </header>
        <div className={styles.withSidebar}>
          <aside className={`${styles.sidebar} ${styles.consoleSidebar}`}>
            <nav aria-label="Console">
              <NavList items={CONSOLE_NAV} variant="sidebar" />
            </nav>
          </aside>
          <div className={styles.column}>
            <StatusBanner />
            {notice}
            <main id={MAIN_ID} tabIndex={-1} className={`${styles.main} ${styles.consoleMain}`}>
              {children}
            </main>
          </div>
        </div>
      </div>
    </Animated>
  );
}
