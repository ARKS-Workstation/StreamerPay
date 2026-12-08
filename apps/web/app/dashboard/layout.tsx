import type { ReactNode } from 'react';

import { DashboardChrome } from '../../chrome/dashboard-chrome';

/** The creator dashboard's layout (design 5.2, 7.3). */
export default function DashboardLayout({ children }: { children: ReactNode }) {
  return <DashboardChrome>{children}</DashboardChrome>;
}
