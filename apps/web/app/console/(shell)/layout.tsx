import { MIN_FOUNDER_PASSKEYS } from '@sp/config';
import { founderShortcuts } from '@sp/db';
import { ToastProvider } from '@sp/ui/components';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { ConsoleChrome } from '../../../chrome/console-chrome';
import { ReaderTimeZone } from '../../../chrome/reader-time-zone';
import { AccountBar } from '../../../console-ui/account-bar';
import { PasskeyNotice } from '../../../console-ui/passkey-notice';
import { ConsoleShortcuts, ControlsButton, PaletteButton } from '../../../console-ui/shortcuts';
import { requireConsoleViewer } from '../../../lib/console-viewer';
import { webSql } from '../../../lib/db';
import { webEnvironment } from '../../../lib/env';

export const metadata: Metadata = {
  title: 'Console · StreamerPay',
  robots: { index: false, follow: false },
};

/**
 * The ops console's layout (plan 14.2, design 5.2, 7.3), for founders signed in with a passkey
 * only; anyone else goes to sign in. The top bar has the command palette and names the founder,
 * with Sign out; under two passkeys, every page asks for another (plan 3.9).
 */
export default async function ConsoleLayout({ children }: { children: ReactNode }) {
  const viewer = await requireConsoleViewer();
  return (
    <ToastProvider>
      <ConsoleShortcuts on={await founderShortcuts(webSql(), viewer.founder.userId)}>
        <ConsoleChrome
          environment={webEnvironment().APP_ENV}
          topBar={
            <>
              <PaletteButton />
              <ControlsButton />
              <AccountBar email={viewer.founder.email} />
            </>
          }
          notice={
            viewer.passkeys < MIN_FOUNDER_PASSKEYS ? (
              <PasskeyNotice count={viewer.passkeys} />
            ) : null
          }
        >
          {children}
          <ReaderTimeZone />
        </ConsoleChrome>
      </ConsoleShortcuts>
    </ToastProvider>
  );
}
