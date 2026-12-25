'use client';

import { useStreamerSafe } from '@sp/ui/components';
import type { ReactNode } from 'react';

/**
 * A part of the page that streamer-safe mode takes away whole (design 7.3, 8.1). The server leaves it
 * out as well while the mode is on: this is for a page that was open when it was turned on.
 */
export function UnlessSafe({ children }: { children: ReactNode }) {
  return useStreamerSafe().on ? null : children;
}
