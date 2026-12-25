import type { Page } from '@playwright/test';

/**
 * What makes a page scroll sideways: by how much it is too wide, and the innermost things that stick
 * out. Nothing on a page that fits its window.
 */
export const sideways = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const root = document.documentElement;
    const over = root.scrollWidth - root.clientWidth;
    if (over <= 0) return [];
    const edge = (element: Element) => element.getBoundingClientRect().right;
    const past = [...document.querySelectorAll('body *')].filter(
      (element) => edge(element) > root.clientWidth + 0.5,
    );
    return [
      `${over}px too wide`,
      ...past
        .filter((element) => !past.some((other) => other !== element && element.contains(other)))
        .slice(0, 5)
        .map(
          (element) =>
            `${element.tagName.toLowerCase()} .${element.getAttribute('class') ?? ''} “${(element.textContent ?? '').trim().slice(0, 40)}” ends at ${Math.round(edge(element) * 10) / 10}px`,
        ),
    ];
  });
