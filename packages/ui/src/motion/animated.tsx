'use client';

import { createContext, useContext, type ReactNode } from 'react';

/**
 * Whether dialogs, menus, popovers, tooltips and tabs animate (design 6.3). The ops console turns
 * it off: it is a tool, and speed wins. Components read `useAnimated()`; the wrapper also marks
 * its subtree `data-animated="false"`, which motion.css honours for anything rendered without the
 * hook.
 */
const AnimatedContext = createContext(true);

export function useAnimated(): boolean {
  return useContext(AnimatedContext);
}

export function Animated({ animated, children }: { animated: boolean; children: ReactNode }) {
  return (
    <AnimatedContext value={animated}>
      <div className="sp-contents" data-animated={animated ? 'true' : 'false'}>
        {children}
      </div>
    </AnimatedContext>
  );
}
