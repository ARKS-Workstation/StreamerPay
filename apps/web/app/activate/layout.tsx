import { Wordmark } from '@sp/ui/components';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import styles from '../../activate-ui/activation.module.css';
import { EnvironmentStrip } from '../../chrome/environment-strip';
import { MAIN_ID, SkipLink } from '../../chrome/skip-link';
import { StatusBanner } from '../../chrome/status-banner';
import { webEnvironment } from '../../lib/env';

export const metadata: Metadata = {
  title: 'Activate your game · StreamerPay',
  description: 'Type the code from your game’s screen to play it on this device.',
  robots: { index: false, follow: false },
};

/**
 * One centred card without the site's header and footer: the person is in the middle of a game and
 * wants to get back to it (design 7.3).
 */
export default function ActivateLayout({ children }: { children: ReactNode }) {
  return (
    <div className={styles.page} data-layout="activate">
      <SkipLink />
      <EnvironmentStrip environment={webEnvironment().APP_ENV} />
      <StatusBanner />
      <main id={MAIN_ID} tabIndex={-1} className={styles.main}>
        <div className={styles.card}>
          <Wordmark size="sm" />
          {children}
        </div>
      </main>
    </div>
  );
}
