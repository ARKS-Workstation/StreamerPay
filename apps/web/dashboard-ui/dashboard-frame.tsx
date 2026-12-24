'use client';

import type { DashboardSettings } from '@sp/db';
import { StreamerSafeProvider, ToastProvider } from '@sp/ui/components';
import type { ReactNode } from 'react';

import { StreamerSafeControl } from './streamer-safe';

/** What every dashboard page shares: toasts and streamer-safe mode (design 6.2, 8.1). */
export function DashboardFrame({
  settings,
  live,
  children,
}: {
  settings: DashboardSettings;
  live: boolean;
  children: ReactNode;
}) {
  return (
    <ToastProvider>
      <StreamerSafeProvider initial={settings.streamerSafe}>
        <StreamerSafeControl live={live} shortcut={settings.shortcuts}>
          {children}
        </StreamerSafeControl>
      </StreamerSafeProvider>
    </ToastProvider>
  );
}
