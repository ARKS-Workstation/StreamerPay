import '@sp/ui/tokens.css';
import '@sp/ui/typography.css';
import '@sp/ui/base.css';

import { TIME_ZONE_COOKIE } from '@sp/ui/format';
import { THEME_COOKIE, themeFromCookie } from '@sp/ui/theme';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import type { ReactNode } from 'react';

import { mono, sans } from './fonts';
import { TimeZoneCookie } from './time-zone-cookie';

export const metadata: Metadata = {
  title: 'StreamerPay',
  description: 'Games sold by the streamers who play them.',
};

/**
 * The root layout. The theme setting comes from its cookie on the server, so the first render
 * already carries the right `data-theme`: dark by default, and "system" follows the OS through
 * the token stylesheet with no script (design 12.3). The fonts come from our own domain
 * (design 12.2), and the browser's time zone is written to a cookie for formatting dates (4.3).
 */
export default async function RootLayout({ children }: { children: ReactNode }) {
  const cookieStore = await cookies();
  const theme = themeFromCookie(cookieStore.get(THEME_COOKIE)?.value);
  return (
    <html lang="en" data-theme={theme} className={`${sans.variable} ${mono.variable}`}>
      <body>
        {children}
        <TimeZoneCookie current={cookieStore.get(TIME_ZONE_COOKIE)?.value} />
      </body>
    </html>
  );
}
