import type { ReactNode } from 'react';

import { PublicChrome } from '../../chrome/public-chrome';

/** The public pages' layout: header, status banner, page and footer (design 7.3). */
export default function PublicLayout({ children }: { children: ReactNode }) {
  return <PublicChrome>{children}</PublicChrome>;
}
