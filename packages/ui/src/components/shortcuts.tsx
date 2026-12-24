'use client';

import { createContext, useContext, useMemo, type ReactNode } from 'react';

import { Keycap } from './display';
import styles from './shortcuts.module.css';

/**
 * Keyboard shortcuts as a control sees them (design 8.2): whether the reader has them switched on,
 * and the first key of a sequence while it waits for the second. The page's own code listens for
 * the keys; a control names its key in `aria-keyshortcuts`, which is where that code finds it.
 */
interface Shortcuts {
  on: boolean;
  /** `g` was pressed: the next key says where to go. */
  started: string | null;
}

const ShortcutsContext = createContext<Shortcuts>({ on: true, started: null });

export function useShortcuts(): Shortcuts {
  return useContext(ShortcutsContext);
}

export function ShortcutsProvider({
  on,
  started = null,
  children,
}: Partial<Shortcuts> & { on: boolean; children: ReactNode }) {
  return (
    <ShortcutsContext value={useMemo(() => ({ on, started }), [on, started])}>
      {children}
    </ShortcutsContext>
  );
}

/** A control's key for its `aria-keyshortcuts`; none while the reader has shortcuts off. */
export function useShortcutKey(key: string | undefined): string | undefined {
  return useShortcuts().on ? key : undefined;
}

/**
 * The keycaps next to a control, on large screens only (design 8.2): `keys` one after the other.
 * Hidden from assistive tech, which reads the control's `aria-keyshortcuts`.
 */
export function ShortcutHint({ keys }: { keys: readonly string[] }) {
  if (!useShortcuts().on) return null;
  return (
    <span className={styles.hint} aria-hidden="true" data-shortcut-hint={keys.join(' ')}>
      {keys.map((key) => (
        <Keycap key={key}>{key}</Keycap>
      ))}
    </span>
  );
}
