import { expect, type Locator } from '@playwright/test';

/** Waits until React has taken over an element that the server sent: it leaves its mark on it. */
export async function taken(element: Locator): Promise<void> {
  await expect
    .poll(() =>
      element.evaluate((node) => Object.keys(node).some((key) => key.startsWith('__reactProps$'))),
    )
    .toBe(true);
}

/**
 * Presses a button of a page that was only just opened. Until React has taken it over, a press does
 * nothing and is lost.
 */
export async function press(button: Locator): Promise<void> {
  await taken(button);
  await button.click();
}
