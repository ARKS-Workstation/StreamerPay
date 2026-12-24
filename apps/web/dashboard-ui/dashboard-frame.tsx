'use client';

import type { DashboardSettings, SeenLive } from '@sp/db';
import { StreamerSafeProvider, ToastProvider } from '@sp/ui/components';
import type { ReactNode } from 'react';

import { DashboardShortcuts, type ShortcutLinks } from './shortcuts';
import { StreamerSafeControl } from './streamer-safe';

/** What every dashboard page shares: toasts, shortcuts and streamer-safe mode (design 6.2, 8). */
export function DashboardFrame({
  settings,
  live,
  links,
  children,
}: {
  settings: DashboardSettings;
  live: SeenLive;
  links: ShortcutLinks | null;
  children: ReactNode;
}) {
  return (
    <ToastProvider>
      <DashboardShortcuts on={settings.shortcuts} links={links}>
        <StreamerSafeProvider initial={settings.streamerSafe}>
          <StreamerSafeControl live={live} shortcut={settings.shortcuts}>
            {children}
          </StreamerSafeControl>
        </StreamerSafeProvider>
      </DashboardShortcuts>
    </ToastProvider>
  );
}
