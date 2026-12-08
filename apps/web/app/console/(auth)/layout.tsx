import { Animated } from '@sp/ui/motion';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { EnvironmentStrip } from '../../../chrome/environment-strip';
import { MAIN_ID, SkipLink } from '../../../chrome/skip-link';
import { StatusBanner } from '../../../chrome/status-banner';
import styles from '../../../console-ui/console.module.css';
import { webEnvironment } from '../../../lib/env';

export const metadata: Metadata = { robots: { index: false, follow: false } };

/**
 * The console's signed-out pages, sign-in and registration: the environment strip, the status
 * banner and one card in the middle, without the sidebar (plan 14.2, design 7.3).
 */
export default function ConsoleAuthLayout({ children }: { children: ReactNode }) {
  return (
    <Animated animated={false}>
      <div className={styles.authPage} data-layout="console-auth">
        <SkipLink />
        <EnvironmentStrip environment={webEnvironment().APP_ENV} />
        <StatusBanner />
        <main id={MAIN_ID} tabIndex={-1} className={styles.authMain}>
          {children}
        </main>
      </div>
    </Animated>
  );
}
