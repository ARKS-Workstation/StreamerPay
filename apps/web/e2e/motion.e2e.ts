import { expect, test, type Browser, type Page } from '@playwright/test';

/**
 * Motion (design 6, 12.4) on the `/dev/design` gallery: with reduced motion on, from the OS or
 * from the setting, nothing travels or scales; with motion full, the same check finds movement,
 * so it would notice. The overlay demo is left out of the reduced checks: the overlay ignores the
 * viewer's settings and follows its own Calm alerts switch (6.4), checked on its own.
 */

const IDENTITY = new Set(['none', 'matrix(1, 0, 0, 1, 0, 0)']);
const OVERLAY = /^(overlay-alert|digit-)/;

interface Sample {
  demo: string;
  transform: string;
}

async function open(
  browser: Browser,
  options: { os: 'reduce' | 'no-preference'; setting?: 'system' | 'reduce' | 'full' },
): Promise<Page> {
  const context = await browser.newContext({ reducedMotion: options.os });
  if (options.setting) {
    await context.addCookies([
      { name: 'sp_motion', value: options.setting, domain: 'localhost', path: '/' },
    ]);
  }
  const page = await context.newPage();
  // Every animation runs at a tenth of its speed, so a short one (the 240ms shake) is still
  // running when it is sampled, however slow the machine.
  const devtools = await context.newCDPSession(page);
  await devtools.send('Animation.enable');
  await devtools.send('Animation.setPlaybackRate', { playbackRate: 0.1 });
  await page.goto('/dev/design');
  return page;
}

/** Triggers every demo: Play all, then hover the lift card and hold the press button down. */
async function playEverything(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Play all' }).click();
  await page.locator('[data-demo="lift"]').hover();
  await page.locator('[data-demo="press"]').hover();
  await page.mouse.down();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))));
}

/** Every running animation and transition, paused and sampled across its whole run. */
function sampleAll(page: Page): Promise<Sample[]> {
  return page.evaluate(() => {
    const samples: { demo: string; transform: string }[] = [];
    const nameOf = (el: Element) =>
      el.closest('[data-demo]')?.getAttribute('data-demo') ??
      el.closest('[data-demo-card]')?.getAttribute('data-demo-card') ??
      el.className.toString();
    for (const animation of document.getAnimations()) {
      const effect = animation.effect as KeyframeEffect | null;
      if (!effect?.target) continue;
      const timing = effect.getTiming();
      const span =
        (typeof timing.duration === 'number' ? timing.duration : 0) + (timing.delay ?? 0);
      animation.pause();
      for (const at of [0, 0.1, 0.25, 0.5, 0.75, 0.95]) {
        animation.currentTime = span * at;
        samples.push({
          demo: nameOf(effect.target),
          transform: getComputedStyle(effect.target, effect.pseudoElement).transform,
        });
      }
    }
    return samples;
  });
}

const moving = (samples: Sample[]) => samples.filter((s) => !IDENTITY.has(s.transform));

for (const mode of [
  { name: 'the OS asks for reduced motion', os: 'reduce' as const },
  { name: 'the setting is Reduce', os: 'no-preference' as const, setting: 'reduce' as const },
]) {
  test(`nothing travels or scales when ${mode.name}`, async ({ browser }) => {
    const page = await open(browser, mode);
    if (mode.setting) await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduce');
    await playEverything(page);
    const samples = (await sampleAll(page)).filter((s) => !OVERLAY.test(s.demo));
    // Fades still play (design 6.4), so there is plenty to sample.
    expect(samples.length).toBeGreaterThan(20);
    expect(moving(samples)).toEqual([]);
    // Hovered and pressed, the cards and buttons end where they started.
    for (const demo of ['lift', 'press']) {
      const transform = await page
        .locator(`[data-demo="${demo}"]`)
        .evaluate((el) => getComputedStyle(el).transform);
      expect({ demo, still: IDENTITY.has(transform) }).toEqual({ demo, still: true });
    }
    await page.context().close();
  });
}

test('the same check finds travel and scale when motion is full', async ({ browser }) => {
  // The setting overrides an OS that asks for reduced motion.
  const page = await open(browser, { os: 'reduce', setting: 'full' });
  await playEverything(page);
  const demos = new Set(moving(await sampleAll(page)).map((s) => s.demo));
  for (const demo of ['milestone', 'toast', 'copy-check', 'shake', 'site-dialog', 'site-menu']) {
    expect({ demo, moves: demos.has(demo) }).toEqual({ demo, moves: true });
  }
  await page.context().close();
});

test('the console scope shows dialogs, menus, sheets and tabs at once (design 6.3)', async ({
  browser,
}) => {
  const page = await open(browser, { os: 'no-preference', setting: 'full' });
  await playEverything(page);
  const console = await page
    .locator('[data-demo-scope="console"] [data-demo]')
    .evaluateAll((elements) =>
      elements.map((el) => ({
        demo: el.getAttribute('data-demo'),
        animations: el.getAnimations().length,
        transition: getComputedStyle(el).transitionDuration,
      })),
    );
  expect(console.map((c) => c.demo).sort()).toEqual([
    'console-dialog',
    'console-menu',
    'console-scrim',
    'console-sheet',
    'console-tabs',
  ]);
  for (const entry of console)
    expect({ ...entry, transition: undefined }).toEqual({
      demo: entry.demo,
      animations: 0,
      transition: undefined,
    });
  expect(console.find((c) => c.demo === 'console-tabs')?.transition).toBe('0s');
  // On the site, the same demos do animate.
  const site = await page
    .locator('[data-demo="site-dialog"]')
    .evaluate((el) => el.getAnimations().length);
  expect(site).toBeGreaterThan(0);
  await page.context().close();
});

test('the overlay follows Calm alerts, not the OS (design 6.4, 8.3)', async ({ browser }) => {
  const page = await open(browser, { os: 'reduce' });
  await page.getByRole('button', { name: 'Play all' }).click();
  const busy = moving(await sampleAll(page)).filter((s) => OVERLAY.test(s.demo));
  expect(busy.length).toBeGreaterThan(0);
  await page.getByLabel('Calm alerts (overlay)').check();
  await page.evaluate(() => document.getAnimations().forEach((a) => a.cancel()));
  await page.getByRole('button', { name: 'Play all' }).click();
  const calm = moving(await sampleAll(page)).filter((s) => OVERLAY.test(s.demo));
  expect(calm).toEqual([]);
  await page.context().close();
});

test('a count-up shows the final value to assistive tech, and at once when reduced', async ({
  browser,
}) => {
  const page = await open(browser, { os: 'reduce' });
  // The first visit stores what it showed; only then can an older value be put back.
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('dev-design:count-up')))
    .toBe('1262');
  await page.evaluate(() => localStorage.setItem('dev-design:count-up', '500'));
  await page.reload();
  const figure = page.locator('[data-demo-card="count"]');
  await expect(figure.locator('[data-count-up="value"]')).toHaveText('$12.62');
  await expect(figure.locator('[data-count-up="delta"]')).toHaveText('+$7.62');
  await expect(figure.locator('[data-count-up="value"]')).toHaveAttribute('aria-hidden', 'true');
  await expect(figure.locator('.sp-visually-hidden')).toHaveText('$12.62');
  await page.context().close();
});

test('the motion setting is stored from the gallery form', async ({ browser }) => {
  const page = await open(browser, { os: 'no-preference' });
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'system');
  for (const [label, setting] of [
    ['Reduce', 'reduce'],
    ['Full', 'full'],
    ['System', 'system'],
  ] as const) {
    await page
      .locator('form[action="/settings/motion"]')
      .getByRole('button', { name: label })
      .click();
    await page.waitForURL('**/dev/design');
    await expect(page.locator('html')).toHaveAttribute('data-motion', setting);
  }
  await page.context().close();
});
