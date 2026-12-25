import { expect, type Locator } from '@playwright/test';

/**
 * Presses a button of a page that was only just opened. Until React has taken over what the server
 * sent, a press does nothing and is lost, so this waits for React's mark on the button.
 */
export async function press(button: Locator): Promise<void> {
  await expect
    .poll(() =>
      button.evaluate((element) =>
        Object.keys(element).some((key) => key.startsWith('__reactProps$')),
      ),
    )
    .toBe(true);
  await button.click();
}
