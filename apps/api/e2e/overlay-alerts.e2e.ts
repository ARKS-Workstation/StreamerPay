import type { Page } from '@playwright/test';
import type { Alert, EventsAnswer, TicketAnswer } from '@sp/overlay';

import { pass, passUntil, stopClock, takeClock } from './support/clock';
import { expect, test, type LiveApi } from './support/live-api';

/**
 * The overlay's alerts, from a paid order to the words on the stream (plan 9.7, 15 M4 exit; design
 * 6.2, 8.3).
 */

/** Opens a streamer's overlay, and stops its clock once it knows where to start. */
async function open(page: Page, url: string): Promise<void> {
  await takeClock(page);
  const first = page.waitForResponse((response) => response.url().endsWith('/o/events'));
  await page.goto(url);
  await first;
  await stopClock(page);
}

const alert = (page: Page) => page.locator('.alert');
const counter = (page: Page) => page.locator('.counter');
const number = (page: Page) => counter(page).locator('.value');
const comes = (page: Page, most: number) => passUntil(page, () => alert(page).isVisible(), most);
const goes = (page: Page, most: number) => passUntil(page, () => alert(page).isHidden(), most);

/** A digit that changes is there twice for a moment. */
const stillDigits = (page: Page) => page.clock.runFor(300);

/** What stands on the screen from now on: every text there is, once each, in its order. */
async function watching(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { seen });
    new MutationObserver(() => {
      const text = document.querySelector<HTMLElement>('main')?.innerText.replace(/\s+/g, ' ');
      if (text && seen.at(-1) !== text) seen.push(text);
    }).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
  });
  return () => page.evaluate(() => (window as unknown as { seen: string[] }).seen);
}

test.beforeAll(async ({ api }) => {
  await api.sql`UPDATE games SET status = 'on_sale' WHERE slug = 'horror'`;
});

test.afterAll(({ api }) => {
  // AT-37: whatever happened here, no line of the api's log has anybody's address in it.
  const log = api.lines.join('');
  expect(log.includes('/o/ticket')).toBe(api.streamers.length > 0);
  for (const { token } of api.streamers) {
    expect(log).not.toContain(token);
    expect(log).not.toContain(token.slice(5, 30));
  }
  expect(log).not.toMatch(/\bspot?_[A-Za-z0-9]/);
});

test('a sale is on the stream within a minute, and a purchase of the streamer’s own never is', async ({
  api,
  page,
}) => {
  const maya = await api.streamer();
  await open(page, maya.url);
  await expect(counter(page)).toContainText('Sales this stream');
  await expect(number(page)).toHaveText('0');
  await expect(alert(page)).toBeHidden();

  expect(await api.sells(maya)).toBe('credited');
  // M4 exit: within 60 seconds. It asks every 10 at the slowest.
  expect(await comes(page, 60)).toBeLessThanOrEqual(11);
  await expect(alert(page).locator('.line')).toHaveText('Someone just got Horror game');
  await expect(alert(page).locator('.with')).toHaveText(`with code ${maya.code}`);
  expect(await goes(page, 60)).toBeCloseTo(6.2, 0);
  await expect(number(page)).toHaveText('1');

  // Their own purchase earns nothing and shows nothing (T53).
  const seen = await watching(page);
  expect(await api.sells(maya, { own: true })).toBe('self_purchase');
  await pass(page, 60);
  await expect(alert(page)).toBeHidden();
  await expect(number(page)).toHaveText('1');
  expect(await seen()).toEqual([]);
});

test('goes on by itself when the api was away, with nothing about it on the stream', async ({
  api,
  page,
}) => {
  const maya = await api.streamer();
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  await open(page, maya.url);
  await api.event(maya);
  await comes(page, 11);
  await goes(page, 7);
  const seen = await watching(page);

  await api.stop();
  await pass(page, 130);
  await expect(number(page)).toHaveText('1');
  expect(await seen()).toEqual([]);

  // What was sold meanwhile is shown once it is back: not the one from before, and only once.
  await api.event(maya, { game: 'cozy' });
  await api.start();
  await comes(page, 61);
  await expect(alert(page).locator('.line')).toHaveText('Someone just got Cozy platformer');
  await goes(page, 7);
  await expect(number(page)).toHaveText('2');
  await pass(page, 60);
  const alerts = (await seen()).filter((text) => text.includes('just got'));
  for (const text of alerts) expect(text).toContain('Someone just got Cozy platformer');
  await expect(alert(page)).toBeHidden();
  expect(problems).toEqual([]);
});

test('is blank within seconds once its address was changed', async ({ api, page }) => {
  const maya = await api.streamer();
  await open(page, maya.url);
  await expect(counter(page)).toBeVisible();
  await api.renew(maya);
  await pass(page, 20);
  await expect(page.locator('body > :not(script)')).toHaveCount(0);
});

test('follows what the streamer sets while it is open', async ({ api, page }) => {
  const maya = await api.streamer();
  await open(page, maya.url);
  const place = page.locator('.place', { has: counter(page) });
  await expect(place).toHaveAttribute('data-at', 'top_right');
  await api.set(maya, { alert_at: 'top_left', counter_at: 'bottom_right', counter: 'all_time' });
  await pass(page, 20);
  await expect(place).toHaveAttribute('data-at', 'bottom_right');
  await expect(counter(page)).toContainText('Sales all time');
  await api.set(maya, { counter: 'off' });
  await pass(page, 11);
  await expect(counter(page)).toBeHidden();
});

test('marks a test alert as one, and does not count it', async ({ api, page }) => {
  const maya = await api.streamer();
  await open(page, maya.url);
  await api.event(maya, { test: true });
  await comes(page, 11);
  await expect(alert(page).getByText('TEST')).toBeVisible();
  await expect(number(page)).toHaveText('0');
});

test.describe('one alert after the other', () => {
  /** What the api says next, once each. */
  let next: { alerts: Alert[]; value: number }[] = [];

  const one = (game: string, change: Partial<Alert> = {}): Alert => ({
    ...{ kind: 'sale', game, count: 1, test: false, ...change },
  });

  /** Opens the page with an api that says what the test tells it to, and has news every time. */
  async function rehearse(page: Page, api: LiveApi, { calm = false } = {}): Promise<void> {
    next = [];
    const ticket: TicketAnswer = {
      ...{ ticket: 'spot_1.rehearsal', renew_after: 900 },
      layout: { alert: 'top_center', counter: 'top_right', calm, version: 1 },
    };
    let value = 7;
    await page.route('**/o/ticket', (route) => route.fulfill({ json: ticket }));
    await page.route('**/o/events*', (route) => {
      const said = next.shift();
      value = said?.value ?? value;
      const news: EventsAnswer = {
        ...{ cursor: `c${value}`, code: 'MAYA', alerts: said?.alerts ?? [], layout: 1 },
        counter: { kind: 'stream', value },
      };
      return route.fulfill({ json: news });
    });
    await takeClock(page);
    await page.goto(`${api.origin}/o#spo_rehearsal`);
    await expect(number(page)).toHaveText('7');
    await stopClock(page);
  }

  /** Where the animations on an element take it: every transform but none. */
  const moves = (page: Page, selector: string) =>
    page.evaluate(
      (of) =>
        document
          .getAnimations()
          .map(({ effect }) => effect as KeyframeEffect)
          .filter(({ target }) => target?.matches(`${of}, ${of} *`))
          .flatMap((effect) => effect.getKeyframes())
          .flatMap(({ transform }) => (typeof transform === 'string' ? [transform] : []))
          .filter((transform) => transform !== 'none'),
      selector,
    );

  test('raises the number, lets the next game wait, and never stays too long', async ({
    api,
    page,
  }) => {
    await rehearse(page, api);
    next.push(
      { alerts: [one('Horror')], value: 8 },
      { alerts: [one('Horror', { count: 2 }), one('Cozy')], value: 11 },
      { alerts: [one('Horror')], value: 12 },
    );
    const line = alert(page).locator('.line');
    // It asks every 5 seconds while there is news.
    await comes(page, 5);
    await expect(line).toHaveText('Someone just got Horror');
    await pass(page, 5);
    await stillDigits(page);
    await expect(line).toHaveText('3 people just got Horror');
    // Its 6 seconds began again with that, once. With the next sale they do not.
    await pass(page, 5);
    await stillDigits(page);
    await expect(line).toHaveText('4 people just got Horror');
    await expect(alert(page)).toBeVisible();
    expect(await goes(page, 5)).toBeLessThanOrEqual(1.5);
    await comes(page, 2);
    await expect(line).toHaveText('Someone just got Cozy');
    expect(await goes(page, 60)).toBeCloseTo(6.2, 0);
    await pass(page, 20);
    await expect(alert(page)).toBeHidden();
    await expect(number(page)).toHaveText('12');
  });

  test('has three wait at most, and the counter has the rest', async ({ api, page }) => {
    await rehearse(page, api);
    next.push({
      alerts: ['One', 'Two', 'Three', 'Four', 'Five', 'Six'].map((game) => one(game)),
      value: 13,
    });
    const shown: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      await comes(page, 6);
      shown.push(await alert(page).locator('.line').innerText());
      await goes(page, 7);
    }
    expect(shown).toEqual(
      ['One', 'Two', 'Three', 'Four'].map((game) => `Someone just got ${game}`),
    );
    await pass(page, 20);
    await expect(alert(page)).toBeHidden();
    await expect(number(page)).toHaveText('13');
  });

  test('comes in with a snap and rolls the digits that change', async ({ api, page }) => {
    await rehearse(page, api);
    next.push({ alerts: [one('Horror', { count: 9 })], value: 19 });
    await comes(page, 5);
    expect(await moves(page, '.alert')).toEqual(
      expect.arrayContaining(['translateY(1.5rem)', 'scaleY(0)', 'scaleY(1)']),
    );
    expect(await moves(page, '.counter')).toEqual(
      expect.arrayContaining(['translateY(-100%)', 'translateY(100%)']),
    );
    // A second later the digits stand still, each in one piece.
    await pass(page, 1);
    await expect(number(page)).toHaveText('19');
    await expect(counter(page).locator('.out')).toHaveCount(0);
  });

  test('only fades when the streamer wants it calm', async ({ api, page }) => {
    await rehearse(page, api, { calm: true });
    next.push({ alerts: [one('Horror', { count: 9 })], value: 19 });
    await comes(page, 5);
    expect(await moves(page, '.alert')).toEqual([]);
    expect(await moves(page, '.counter')).toEqual([]);
    await expect(number(page)).toHaveText('19');
    // It is there in full once it has faded in.
    await expect(alert(page)).toHaveCSS('opacity', '1');
  });

  test('has nothing that moves while there is no news', async ({ api, page }) => {
    await rehearse(page, api);
    next.push({ alerts: [one('Horror')], value: 8 });
    await comes(page, 5);
    await goes(page, 7);
    await page.evaluate(() =>
      Promise.all(document.getAnimations().map(({ finished }) => finished)),
    );
    const seen = await watching(page);
    await pass(page, 30);
    const running = await page.evaluate(
      () => document.getAnimations().filter(({ playState }) => playState === 'running').length,
    );
    expect(running).toBe(0);
    expect(await seen()).toEqual([]);
  });
});
