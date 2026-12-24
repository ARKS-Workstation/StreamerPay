/** Where a key press is text, or picks an option: never a shortcut (design 8.2, WCAG 2.1.4). */
const TYPING =
  'input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"]), textarea, select';

const OPEN_DIALOG = ':is([role="dialog"], [role="alertdialog"])[data-state="open"]';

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
  return document.querySelector(OPEN_DIALOG) === null;
}
