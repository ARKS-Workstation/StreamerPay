import '@sp/ui/tokens.css';
import '@sp/ui/base.css';

import { THEME_COOKIE, themeFromCookie } from '@sp/ui/theme';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  title: 'StreamerPay',
  description: 'Games sold by the streamers who play them.',
};

/**
 * The root layout. The theme setting comes from its cookie on the server, so the first render
 * already carries the right `data-theme`: dark by default, and "system" follows the OS through
 * the token stylesheet with no script (design 12.3).
 */
export default async function RootLayout({ children }: { children: ReactNode }) {
  const theme = themeFromCookie((await cookies()).get(THEME_COOKIE)?.value);
  return (
    <html lang="en" data-theme={theme}>
      <body>{children}</body>
    </html>
  );
}
