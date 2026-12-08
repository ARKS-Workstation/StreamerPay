import type { ReactNode } from 'react';

import { ConsoleChrome } from '../../chrome/console-chrome';
import { webEnvironment } from '../../lib/env';

/** The ops console's layout (plan 14.2, design 5.2, 7.3). */
export default function ConsoleLayout({ children }: { children: ReactNode }) {
  return <ConsoleChrome environment={webEnvironment().APP_ENV}>{children}</ConsoleChrome>;
}
