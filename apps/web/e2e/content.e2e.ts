import { expect, test, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { addStream, addVideo, channelOf, connectYouTube } from './support/content';
import { dashboardOf, newCreator, type E2eCreator } from './support/creator';
import { E2E_PORT, withAdmin } from './support/db';
import { videoOnYouTube } from './support/sign-up';

/** The creator's streams and videos on their dashboard (plan 9.3, 9.4, design 7.2 Content row). */

const DESKTOP = { width: 1440, height: 1000 };
const ORIGIN = `http://localhost:${E2E_PORT}`;
/** The dev server may still have to compile the route that answers. */
const ANSWERS = { timeout: 30_000 };

const copied = (page: Page) => page.evaluate(() => navigator.clipboard.readText());
const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/** An ID no other check uses: one of a video has 11 characters, one of a stream only digits. */
const ids = ({ code }: E2eCreator) => {
  const digits = code.replace(/\D/g, '').padStart(9, '0').slice(-9);
  return {
    video: (letters: string) => `${letters}${digits}`,
    stream: (n: number) => `${digits}${n}`,
  };
};

test('lists their streams and videos, how the link of each is, and the link to copy', async ({
  browser,
}) => {
  const creator = await newCreator();
  const { creatorId, code, handle } = creator;
  const { video, stream } = ids(creator);
  await withAdmin(async (sql) => {
    await connectYouTube(sql, creatorId);
    const on = { creatorId, link: 'ok' } as const;
    await addStream(sql, { ...on, id: stream(1), title: 'Tonight', link: 'unknown', live: true });
    await addVideo(sql, { ...on, id: video('aa'), title: 'Night one', hoursAgo: 2 });
    // Nobody can open a link under a Short, so we look for none.
    const short = { ...on, link: 'unknown', short: true } as const;
    await addVideo(sql, { ...short, id: video('bb'), title: 'The door', hoursAgo: 3 });
    await addVideo(sql, { ...on, id: video('cc'), title: 'A list', hoursAgo: 4, game: null });
    await addStream(sql, { ...on, id: stream(2), title: 'Early', link: 'missing', hoursAgo: 9 });
    await addVideo(sql, { ...on, id: video('dd'), title: 'Late', link: 'missing', hoursAgo: 12 });
    const looking = { ...on, link: 'missing', looking: true, hoursAgo: 20 } as const;
    await addVideo(sql, { ...looking, id: video('ee'), title: 'Put right' });
  });
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard/content');
  const rows = page.locator('[data-content]');
  await expect(rows).toHaveCount(7);
  const chips = await rows.locator('[data-status-chip]').allTextContents();
  expect(chips).toEqual([
    ...['Checking', 'Working', 'Code only', 'Working', 'Missing', 'Missing', 'Checking'],
  ]);
  await expect(rows.nth(0)).toContainText('Live now');
  await expect(rows.nth(5)).toContainText('Paste your link at the top of its description.');

  // The link says which one it was copied for. A Short has none that opens, so it has the code.
  const copy = async (at: number, button: string) => {
    await rows.nth(at).getByRole('button', { name: button }).click();
    return copied(page);
  };
  const game = `${ORIGIN}/games/horror?code=${code}`;
  expect(await copy(0, 'Copy link for this stream')).toBe(`${game}&s=${stream(1)}`);
  expect(await copy(1, 'Copy link for this video')).toBe(`${game}&s=${video('aa')}`);
  expect(await copy(2, 'Copy your code')).toBe(code);
  expect(await copy(3, 'Copy link for this video')).toBe(`${ORIGIN}/c/${handle}?s=${video('cc')}`);
  await expect(
    rows.nth(1).getByRole('button', { name: 'Copied' }),
    'the button says which row it is on',
  ).toHaveAccessibleDescription('Night one');

  // The video opens from anywhere on its row but the button, and its picture is ours to ask for.
  const night = rows.nth(1).getByRole('link', { name: 'Night one' });
  await expect(night).toHaveAttribute('href', `https://www.youtube.com/watch?v=${video('aa')}`);
  const picture = `/dashboard/content/videos/${video('aa')}`;
  await expect(rows.nth(1).locator('img')).toHaveAttribute('src', picture);
  await expect(async () => {
    const response = await page.request.get(picture, { timeout: 10_000 });
    expect(response.headers()['content-type']).toBe('image/png');
  }).toPass();
  expect((await page.request.get('/dashboard/content/videos/notontheirs')).status()).toBe(404);

  await expectNoAxeViolations(page);
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 812 });
    expect(await sideways(page), `at ${width}px`).toBeLessThanOrEqual(0);
  }
  await expectNoAxeViolations(page);

  // Home has the latest three, and the way to the others.
  await page.setViewportSize(DESKTOP);
  await page.goto('/dashboard');
  const latest = page.getByRole('region', { name: 'Latest content' });
  await expect(latest.locator('[data-content]')).toHaveCount(3);
  await latest.getByRole('link', { name: 'All your content' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Content');
  await page.context().close();
});

test('goes back through the older ones a page at a time', async ({ browser }) => {
  const creator = await newCreator();
  const { creatorId } = creator;
  const { stream } = ids(creator);
  await withAdmin(async (sql) => {
    for (let n = 1; n <= 21; n += 1) {
      const one = { creatorId, id: stream(100 + n), title: `Night ${n}`, link: 'ok' } as const;
      await addStream(sql, { ...one, hoursAgo: 24 * n });
    }
  });
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard/content');
  const rows = page.locator('[data-content]');
  await expect(rows).toHaveCount(20);
  const pages = page.getByRole('navigation', { name: 'Pages' });
  await expect(pages.getByRole('link')).toHaveText(['Older']);
  await pages.getByRole('link', { name: 'Older' }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Night 21');
  await expect(pages.getByRole('link')).toHaveText(['Newer']);
  await pages.getByRole('link', { name: 'Newer' }).click();
  await expect(rows).toHaveCount(20);
  await page.goto('/dashboard/content?page=3');
  await expect(page.getByRole('main')).toContainText('Nothing older.');
  // They have no YouTube channel, which would bring its videos here.
  await expect(page.getByRole('link', { name: 'Connect your YouTube channel' })).toHaveAttribute(
    'href',
    '/join/channel',
  );
  await expect(page.getByRole('heading', { name: 'Add a video' })).toHaveCount(0);
  await page.context().close();
});

test('adds a video that names none of our games, and no other', async ({ browser }) => {
  const creator = await newCreator();
  const { creatorId, code } = creator;
  const { video } = ids(creator);
  const channelId = channelOf(creatorId);
  const quiet = { id: video('qq'), channelId, title: 'A quiet evening' };
  await withAdmin((sql) => connectYouTube(sql, creatorId));
  await videoOnYouTube({ ...quiet, privacy: 'unlisted' });
  const others = { id: video('xx'), channelId: `UC${'s'.repeat(22)}`, title: 'Somebody else' };
  await videoOnYouTube({ ...others, privacy: 'public' });

  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard/content');
  await expect(page.getByRole('main')).toContainText('No streams spotted yet.');
  const link = page.getByLabel('Paste the video’s link');
  // With the keyboard alone.
  const add = async (pasted: string) => {
    await link.fill(pasted);
    await link.press('Enter');
  };
  await add('');
  await expect(link).toHaveAccessibleDescription(/Paste the video’s link\./);
  await expect(link).toBeFocused();
  for (const [pasted, why] of [
    ['https://www.twitch.tv/videos/123', 'We couldn’t find that video.'],
    [`https://youtu.be/${video('nn')}`, 'We couldn’t find that video.'],
    [`https://youtu.be/${others.id}`, 'That video isn’t on the channel you connected.'],
    [`https://youtu.be/${quiet.id}`, 'That video is unlisted.'],
  ] as const) {
    await add(pasted);
    await expect(page.getByText(why)).toBeVisible(ANSWERS);
    await expect(link).toHaveValue(pasted);
    await expect(link).toBeFocused();
  }
  await expectNoAxeViolations(page);
  expect(
    await withAdmin((sql) => sql`SELECT 1 FROM videos WHERE creator_id = ${creatorId}`),
  ).toHaveLength(0);

  await videoOnYouTube({ ...quiet, privacy: 'public' });
  await page.getByLabel('Game').selectOption({ value: 'cozy' });
  await add(`https://www.youtube.com/watch?v=${quiet.id}&t=30s`);
  await expect(page.getByText('Added. It’s in your list, by the day it came out.')).toBeVisible();
  await expect(link).toHaveValue('');
  const row = page.locator(`[data-content="${quiet.id}"]`);
  await expect(row).toContainText('A quiet evening');
  await expect(row.locator('[data-status-chip]')).toHaveText('Checking');
  await row.getByRole('button', { name: 'Copy link for this video' }).click();
  expect(await copied(page)).toBe(`${ORIGIN}/games/cozy?code=${code}&s=${quiet.id}`);
  await expectNoAxeViolations(page);
  await page.context().close();
});

test('says that a YouTube channel is no longer connected, until one is again', async ({
  browser,
}) => {
  const creator = await newCreator();
  const { creatorId } = creator;
  const dropped = (at: string | null) =>
    withAdmin((sql) => sql`UPDATE creators SET youtube_dropped_at = ${at} WHERE id = ${creatorId}`);
  await dropped(new Date().toISOString());
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  const notice = page.getByRole('region', { name: 'Your YouTube channel isn’t connected anymore' });
  for (const path of ['/dashboard', '/dashboard/content']) {
    await page.goto(path);
    await expect(notice).toContainText('Your code, your links and your money are as they were.');
  }
  await expectNoAxeViolations(page);
  // The same way back twice on a page would be once too often.
  const again = page.getByRole('main').getByRole('link', { name: /connect/i });
  await expect(again).toHaveCount(1);
  await again.click();
  await expect(page).toHaveURL(/\/join\/channel$/);
  await expect(page.getByLabel('Paste your channel link')).toBeVisible();

  await dropped(null);
  await page.goto('/dashboard');
  await expect(page.getByRole('heading', { name: 'Your code' })).toBeVisible();
  await expect(page.locator('[data-youtube-dropped]')).toHaveCount(0);
  await page.context().close();
});
