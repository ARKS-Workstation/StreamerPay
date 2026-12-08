'use client';

import * as RadixTooltip from '@radix-ui/react-tooltip';
import type { ReactElement, ReactNode } from 'react';

import { useAnimated } from '../motion/animated';
import styles from './tooltip.module.css';

/**
 * Tooltips (design 7.2, 12.5) on Radix: after 400ms of hover, at once on focus, closed by Esc.
 * Never the only copy of essential information. Wrap the app (or a gallery) in one
 * `TooltipProvider`; the console's `animated` setting turns the travel off.
 */
export const TOOLTIP_DELAY_MS = 400;

export function TooltipProvider({ children }: { children: ReactNode }) {
  return (
    <RadixTooltip.Provider delayDuration={TOOLTIP_DELAY_MS} skipDelayDuration={0}>
      {children}
    </RadixTooltip.Provider>
  );
}

export function Tooltip({
  content,
  children,
  side = 'top',
}: {
  content: ReactNode;
  /** The trigger: one focusable element. */
  children: ReactElement;
  side?: 'top' | 'right' | 'bottom' | 'left';
}) {
  const animated = useAnimated();
  return (
    <RadixTooltip.Root>
      <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
      <RadixTooltip.Portal>
        <RadixTooltip.Content
          side={side}
          sideOffset={8}
          collisionPadding={8}
          className={`t-body-sm ${styles.content} ${animated ? 'sp-pop-enter' : ''}`}
        >
          {content}
        </RadixTooltip.Content>
      </RadixTooltip.Portal>
    </RadixTooltip.Root>
  );
}
