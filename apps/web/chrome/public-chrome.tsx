import { ACCOUNT_PATH } from '@sp/domain';
import { Wordmark } from '@sp/ui/components';
import { THEME_COOKIE, themeFromCookie } from '@sp/ui/theme';
import { cookies, headers } from 'next/headers';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { webCompany } from '../lib/env';
import { currentViewer } from '../lib/viewer';
import styles from './chrome.module.css';
import { FOOTER_NAV, publicNav } from './nav';
import { NavList } from './nav-list';
import { ReaderTimeZone } from './reader-time-zone';
import { SiteMenu } from './site-menu';
import { MAIN_ID, SkipLink } from './skip-link';
import { StatusBanner } from './status-banner';
import { ThemeSelect } from './theme-select';

/**
 * The public layout (design 7.3): the 64px header (the wordmark home on the left; Games, For
 * streamers or Dashboard, Help and Library on the right, in a menu below `md`), the status banner
 * under it, the page, and the footer with the links, the company's legal name and postal address
 * and the theme select, or for whoever is signed in the way to their account, which has it. Their
 * dates are in their own time zone, as in the library (4.3).
 */
export async function PublicChrome({ children }: { children: ReactNode }) {
  const [viewer, cookieStore] = await Promise.all([
    headers().then((h) => currentViewer(h)),
    cookies(),
  ]);
  const nav = publicNav(viewer);
  const company = webCompany();
  return (
    <div className={styles.publicPage} data-layout="public">
      <SkipLink />
      {viewer.signedIn ? <ReaderTimeZone /> : null}
      <header className={styles.header}>
        <div className={`${styles.container} ${styles.headerBar}`}>
          <Link href="/" className={styles.brand} aria-label="StreamerPay home">
            <Wordmark />
          </Link>
          <nav aria-label="Main" className={styles.headerNav}>
            <NavList items={nav} variant="header" />
          </nav>
          <div className={styles.headerMenu}>
            <SiteMenu items={nav} label="Menu" />
          </div>
        </div>
      </header>
      <StatusBanner />
      <main id={MAIN_ID} tabIndex={-1} className={styles.main}>
        {children}
      </main>
      <footer className={styles.footer}>
        <div className={`${styles.container} ${styles.footerGrid}`}>
          <nav aria-label="Footer" className={`t-body ${styles.footerNav}`}>
            <ul>
              {FOOTER_NAV.map((item) => (
                <li key={item.href}>
                  <Link href={item.href}>{item.label}</Link>
                </li>
              ))}
            </ul>
          </nav>
          {viewer.signedIn ? (
            // Opens as a new document: signed out by then, it asks for a sign-in with its bot check.
            <p className={`t-body ${styles.footerNav}`}>
              <a href={ACCOUNT_PATH}>Your account</a>
            </p>
          ) : (
            <ThemeSelect current={themeFromCookie(cookieStore.get(THEME_COOKIE)?.value)} />
          )}
          <p className={`t-body-sm ${styles.company}`}>
            {company.legalName} · {company.postalAddress}
          </p>
        </div>
      </footer>
    </div>
  );
}
