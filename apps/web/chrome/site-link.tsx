import Link from 'next/link';
import type { ReactNode } from 'react';

import { hasOwnPolicy } from '../lib/own-policy';

/** A link to any page of ours: the router's, or a plain one where the page has its own policy. */
export function SiteLink({
  href,
  ...props
}: {
  href: string;
  className?: string | undefined;
  children: ReactNode;
}) {
  return hasOwnPolicy(href) ? <a href={href} {...props} /> : <Link href={href} {...props} />;
}
