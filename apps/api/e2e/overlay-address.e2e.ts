import type { Page, Request } from '@playwright/test';

import { expect, test } from './support/live-api';

/** What the overlay's page does with the secret in its address (plan 9.7, T39, AT-37). */

const ticketGiven = (page: Page) =>
  page.waitForResponse((response) => response.url().endsWith('/o/ticket') && response.ok());

test('AT-37 shows its token once, and then has it nowhere', async ({ api, page }) => {
  const maya = await api.streamer();
  const asked: Request[] = [];
  page.on('request', (request) => asked.push(request));
  const given = ticketGiven(page);
  await page.goto(maya.url);
  await given;
  await expect(page).toHaveURL(`${api.origin}/o`);

  // It loads nothing but itself, and says the token in one body, to us.
  const showing = asked.filter((request) => request.postData()?.includes(maya.token));
  expect(showing.map((request) => [request.method(), request.url()])).toEqual([
    ['POST', `${api.origin}/o/ticket`],
  ]);
  for (const request of asked) {
    expect(new URL(request.url()).origin).toBe(api.origin);
    expect(new URL(request.url()).pathname).toMatch(/^\/o(\/ticket|\/events)?$/);
    const headers = await request.allHeaders();
    expect(JSON.stringify(headers)).not.toContain(maya.token);
    expect(headers.referer).toBeUndefined();
  }

  // Nothing that the page can reach has it any more, nor is anything stored. One note of it is the
  // browser's own, on how it loaded this page, and lasts as long as the page: no script can take it
  // away, and none but ours is there to read it (see the last test).
  const reachable = await page.evaluate(async () => ({
    address: [document.URL, document.referrer, location.href],
    history: [history.length, history.state],
    entries: performance
      .getEntries()
      .filter(({ entryType }) => entryType !== 'navigation')
      .map(({ name }) => name),
    document: document.documentElement.outerHTML,
    stored: [
      document.cookie,
      Object.keys(localStorage),
      Object.keys(sessionStorage),
      await caches.keys(),
      await indexedDB.databases(),
    ],
  }));
  expect(JSON.stringify(reachable)).not.toContain(maya.token);
  expect(reachable.stored).toEqual(['', [], [], [], []]);
  expect(await page.context().cookies()).toEqual([]);

  // Nor does our log.
  expect(api.lines.join('')).toContain('/o/ticket');
  expect(api.lines.join('')).not.toContain(maya.token);
  expect(api.lines.join('')).not.toContain(maya.token.slice(5, 30));
});

test('carries on when OBS loads the page again', async ({ api, page }) => {
  const maya = await api.streamer();
  let given = ticketGiven(page);
  await page.goto(maya.url);
  await given;
  await expect(page).toHaveURL(`${api.origin}/o`);
  // "Refresh cache of current page" loads the address that is there now, which has no token.
  for (let times = 0; times < 2; times += 1) {
    given = ticketGiven(page);
    await page.reload();
    const again = (await given).request();
    expect(Object.keys(again.postDataJSON() as object)).toEqual(['ticket']);
  }
});

test('starts anew with another address that is pasted into the same tab', async ({ api, page }) => {
  const [maya, tom] = [await api.streamer(), await api.streamer()];
  const shown = async (url: string) => {
    const given = ticketGiven(page);
    await page.goto(url);
    await given;
    await expect(page).toHaveURL(`${api.origin}/o`);
  };
  await shown(maya.url);
  // Only what stands after the `#` differs, so by itself the browser loads nothing.
  await shown(tom.url);
  const next = await api.renew(tom);
  // The one before is over, and the tab goes blank for good.
  await expect(page.locator('body > :not(script)')).toHaveCount(0, { timeout: 30_000 });
  await shown(next);
  await expect(page.locator('body > main')).toHaveCount(1);
});

test('stays empty with an address that was changed, and says nothing about it', async ({
  api,
  page,
}) => {
  const maya = await api.streamer();
  await api.renew(maya);
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  const refused = page.waitForResponse((response) => response.url().endsWith('/o/ticket'));
  await page.goto(maya.url);
  expect((await refused).status()).toBe(401);
  await expect(page).toHaveURL(`${api.origin}/o`);
  await expect(page.locator('body > :not(script)')).toHaveCount(0);
  expect(problems).toEqual([]);
});

test('lets nothing run or load that is not its own', async ({ api, page }) => {
  const maya = await api.streamer();
  await page.goto(maya.url);
  const refused = await page.evaluate(async () => {
    const broken: string[] = [];
    document.addEventListener('securitypolicyviolation', (event) =>
      broken.push(event.effectiveDirective),
    );
    document.body.append(document.createElement('script'));
    document.querySelector('body > script:last-child')?.append('window.ran = true');
    const picture = new Image();
    picture.src = 'https://example.com/pixel.png';
    await fetch('https://example.com/').catch(() => undefined);
    await new Promise((settled) => setTimeout(settled, 200));
    return { broken: broken.sort(), ran: 'ran' in window };
  });
  expect(refused).toEqual({ broken: ['connect-src', 'img-src', 'script-src-elem'], ran: false });
});
