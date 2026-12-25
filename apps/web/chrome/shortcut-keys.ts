'use client';

import { useEffect, useEffectEvent, useRef, useState } from 'react';

/** Where a key press is text, or picks an option: never a shortcut (design 8.2, WCAG 2.1.4). */
const TYPING =
  'input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"]), textarea, select';

const OPEN_DIALOG = ':is([role="dialog"], [role="alertdialog"])[data-state="open"]';

/** Whether a dialog is open: until it closes, nothing behind it hears a shortcut. */
export const dialogOpen = (): boolean => document.querySelector(OPEN_DIALOG) !== null;

/**
 * Whether a key press can be a shortcut (design 8.2): not while typing, not with a dialog open,
 * not with Ctrl, Alt or Meta held, and not when something else has taken it already.
 */
export function isShortcut(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing) return false;
  if (event.ctrlKey || event.altKey || event.metaKey) return false;
  const { target } = event;
  if (target instanceof HTMLElement && (target.isContentEditable || target.closest(TYPING))) {
    return false;
  }
  return !dialogOpen();
}

/** The control on this page that has `key`, where there is one to be seen. */
export const controlFor = (key: string): HTMLElement | undefined =>
  [...document.querySelectorAll<HTMLElement>(`[aria-keyshortcuts="${key}"]`)].find(
    (control) => control.getClientRects().length > 0,
  );

/** After `g`, how long the key that says where to may take. */
const SEQUENCE_MS = 1000;

/**
 * Listens for single keys, and for `g` with the key after it (design 8.2). It hears a key before
 * anything else on the page does, so the second key of a sequence does not also do what it does
 * alone. Returns `g` while it waits for that second key.
 */
export function useShortcutKeys({
  on,
  go,
  press,
}: {
  /** Whoever uses the page can switch them off (WCAG 2.1.4). */
  on: boolean;
  /** Goes where `key` leads after `g`, if it leads anywhere. */
  go: (key: string) => void;
  /** Does what `key` does alone, in small letters. False when that is nothing. */
  press: (key: string) => boolean;
}): 'g' | null {
  const [started, setStarted] = useState<'g' | null>(null);
  const startedAt = useRef(-Infinity);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    // A key held down is one press, and Shift is on its way to another key.
    if (event.repeat || event.key === 'Shift') return;
    const going = event.timeStamp - startedAt.current <= SEQUENCE_MS;
    clearTimeout(timer.current);
    startedAt.current = -Infinity;
    setStarted(null);
    // Tab, Enter and the like keep their own work, and end a sequence.
    if (!isShortcut(event) || !/^\S$/u.test(event.key)) return;
    const key = event.key.toLowerCase();
    if (key === 'g') {
      startedAt.current = event.timeStamp;
      setStarted('g');
      timer.current = setTimeout(() => setStarted(null), SEQUENCE_MS);
    } else if (going) {
      event.preventDefault();
      go(key);
    } else if (press(key)) {
      event.preventDefault();
    }
  });
  useEffect(() => {
    if (!on) return;
    const listen = (event: KeyboardEvent) => onKey(event);
    document.addEventListener('keydown', listen, { capture: true });
    return () => document.removeEventListener('keydown', listen, { capture: true });
  }, [on]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return started;
}
