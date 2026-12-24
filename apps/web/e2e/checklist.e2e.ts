import { expect, test } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import {
  forcedColours,
  keyboard,
  prepare,
  reflow,
  stillness,
  structure,
  textSpacing,
  touchTargets,
} from './support/checklist';
import { emptyQueue, openPage, PAGES, preparePages } from './support/pages';

/**
 * Every page in every state against the accessibility checklist (design 11), as far as a machine
 * can go through it. What needs eyes is in `docs/screenshots/m1a/README.md`.
 */

test.beforeAll(preparePages);

for (const state of PAGES) {
  test(`${state.name} meets the checklist`, async ({ browser }) => {
    const page = await openPage(browser, state, { width: 1280, theme: 'dark' });
    await prepare(page);
    const wrong = {
      structure: await structure(page),
      keyboard: await keyboard(page),
      forcedColours: await forcedColours(page),
      stillness: await stillness(page),
      reflow: await reflow(page),
      textSpacing: await textSpacing(page),
    };
    expect.soft(wrong).toEqual({
      structure: [],
      keyboard: [],
      forcedColours: [],
      stillness: [],
      reflow: [],
      textSpacing: [],
    });
    await expectNoAxeViolations(page);
    await page.context().close();

    // On a phone: a finger's targets, the bars that stay in place, and the light theme.
    const phone = await openPage(browser, state, { width: 375, theme: 'light', touch: true });
    await prepare(phone);
    expect
      .soft({ touchTargets: await touchTargets(phone), keyboard: await keyboard(phone) })
      .toEqual({ touchTargets: [], keyboard: [] });
    await expectNoAxeViolations(phone);
    await phone.context().close();
    if (state.queue) await emptyQueue();
  });
}
