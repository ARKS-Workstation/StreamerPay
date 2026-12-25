/**
 * A question to the assistant that was not taken, kept in this tab while somebody signs in or goes
 * on to the support form. It is gone once it was sent, or the tab is closed.
 */
const KEPT = 'sp_question';

export function keep(text: string): void {
  try {
    sessionStorage.setItem(KEPT, text);
  } catch {
    // A browser that keeps nothing: it has to be typed again.
  }
}

export function kept(): string {
  try {
    return sessionStorage.getItem(KEPT) ?? '';
  } catch {
    return '';
  }
}

export function forget(): void {
  try {
    sessionStorage.removeItem(KEPT);
  } catch {
    // Nothing was kept.
  }
}
