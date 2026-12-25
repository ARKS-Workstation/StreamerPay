import { expect, test, type Page } from '@playwright/test';
import { emailPictureUrl } from '@sp/emails';
import { emailColors } from '@sp/ui/tokens.email';

import { expectNoAxeViolations } from './support/axe';
import { e2eState, withAdmin } from './support/db';

/**
 * UI checks 1, 3 and 6 on the rendered email previews (design 10, docs/PROGRESS.md): each sample
 * at 600px and 375px, light and dark, with axe, the token colours of each scheme, the 48px button
 * (full width on a phone), our own fonts, and nothing that needs an image. Copy (check 6) is the
 * copy test's, which reads the templates.
 */

const SAMPLES = [
  'lead-e1',
  'lead-e2',
  'lead-e3',
  'lead-e3-launch',
  'lead-reply',
  'answer',
  'note-lead',
  'link-fix-video',
  'link-fix-stream',
  'playtest-invite',
  'playtest-moved',
  'playtest-over',
  'launch-code',
  'launch',
  'stall-sold',
  'stall-next',
  'no-sale',
  'code',
  'confirm-opt-in',
  'confirm-on-the-list',
  'confirm-bank-change',
  'confirm-bank-details',
  'notice-sign-in-added',
  'confirm-came-back',
  'confirm-new-address',
  'notice-terms',
  'notice-suspension',
  'first-sale-cleared',
  'bank-details',
  'bank-details-cleared',
  'recap',
  'recap-nothing',
  'recap-several',
  'receipt',
  'receipt-tax-included',
  'receipt-withdrawal',
  'refund',
  'refund-part',
  'refund-paid-twice',
  'refund-stolen-card',
  'refund-another-way',
  'refund-failed',
  'founder-digest',
  'founder-digest-clear',
] as const;
const WITH_BUTTON = new Set([
  'lead-e1',
  'lead-e2',
  'lead-e3',
  'lead-e3-launch',
  'lead-reply',
  'note-lead',
  'link-fix-video',
  'link-fix-stream',
  'playtest-invite',
  'playtest-moved',
  'playtest-over',
  'launch-code',
  'launch',
  'stall-sold',
  'stall-next',
  'no-sale',
  'confirm-opt-in',
  'confirm-bank-change',
  'confirm-bank-details',
  'confirm-new-address',
  'notice-sign-in-added',
  'notice-terms',
  'notice-suspension',
  'first-sale-cleared',
  'bank-details',
  'bank-details-cleared',
  'recap',
  'recap-nothing',
  'recap-several',
  'receipt',
  'receipt-tax-included',
  'receipt-withdrawal',
  'refund',
  'refund-part',
  'refund-paid-twice',
  'refund-stolen-card',
  'refund-another-way',
  'refund-failed',
  'founder-digest',
]);
/** What is about an order shows the game's store picture, news about a game its key art; nothing else has any. */
const PICTURES: Readonly<Record<string, 'capsule' | 'key art'>> = {
  receipt: 'capsule',
  refund: 'capsule',
  'playtest-moved': 'key art',
};

const rgb = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
};

const background = (page: Page, selector: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((el) => getComputedStyle(el).backgroundColor);

for (const name of SAMPLES) {
  for (const scheme of ['light', 'dark'] as const) {
    for (const width of [600, 375] as const) {
      test(`${name} at ${width}px, ${scheme}`, async ({ browser }) => {
        const context = await browser.newContext({
          viewport: { width, height: 900 },
          colorScheme: scheme,
        });
        const page = await context.newPage();
        const fonts: { url: string; status: number; cors: string | undefined }[] = [];
        page.on('response', (response) => {
          if (response.url().includes('/email-fonts/')) {
            fonts.push({
              url: response.url(),
              status: response.status(),
              cors: response.headers()['access-control-allow-origin'],
            });
          }
        });
        await page.goto(`/dev/emails/${name}`);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await expectNoAxeViolations(page);

        const tokens = emailColors[scheme];
        expect(await background(page, 'body')).toBe(rgb(tokens.bg));
        expect(await background(page, '.sp-card')).toBe(rgb(tokens['surface-1']));
        await expect(page.locator('.sp-text').first()).toHaveCSS('color', rgb(tokens.text));
        await expect(page.locator('.sp-footer').first()).toHaveCSS('color', rgb(tokens['text-3']));

        // Nothing needs an image: the one there is says in words what it shows.
        const picture = page.locator('img');
        const shows = PICTURES[name];
        await expect(picture).toHaveCount(shows ? 1 : 0);
        if (shows) await expect(picture).toHaveAttribute('alt', /^Horror/);
        const size = shows && (await picture.boundingBox());
        if (shows === 'capsule') expect(size).toMatchObject({ width: 96, height: 128 });
        // As wide as a narrow screen, like the card it stands on; in a wider window the card has a
        // border at its sides, and the picture is inside it.
        if (shows === 'key art') {
          expect(size).toMatchObject({ x: 0, width });
          await page.setViewportSize({ width: 800, height: 900 });
          const card = await page.locator('.sp-card').first().boundingBox();
          expect(card).toMatchObject({ x: 100, width: 600 });
          expect(await picture.boundingBox()).toMatchObject({ x: 101, width: 598 });
          await page.setViewportSize({ width, height: 900 });
        }
        // Our own fonts, served to any origin.
        expect(await page.evaluate(() => document.fonts.check('16px "Familjen Grotesk"'))).toBe(
          true,
        );
        expect(fonts.length).toBeGreaterThan(0);
        for (const font of fonts) expect(font).toMatchObject({ status: 200, cors: '*' });

        const button = page.locator('a.sp-button');
        if (WITH_BUTTON.has(name)) {
          await expect(button).toHaveCount(1);
          const box = await button.boundingBox();
          expect(Math.round(box?.height ?? 0)).toBe(48);
          await expect(button).toHaveCSS('background-color', rgb(emailColors.light.accent));
          await expect(button).toHaveCSS('color', rgb(emailColors.light['on-accent']));
          if (width === 375) {
            const card = await page.locator('.sp-card').first().boundingBox();
            // The card's padding is 24px on a phone, edge to edge with no side border; the button fills the rest.
            expect(Math.round(box?.width ?? 0)).toBe(Math.round((card?.width ?? 0) - 48));
          }
        } else {
          await expect(button).toHaveCount(0);
        }
        await context.close();
      });
    }
  }
}

test('serves each sample’s plain-text part, and lists every sample', async ({ page, request }) => {
  const text = await (await request.get('/dev/emails/code?text')).text();
  expect(text).toContain('482913');
  expect(text).toContain('It expires in 10 minutes.');
  await page.goto('/dev/emails');
  for (const name of SAMPLES) {
    await expect(page.getByRole('link', { name, exact: true })).toHaveAttribute(
      'href',
      `/dev/emails/${name}`,
    );
    await expect(page.getByTitle(`${name} at 600px`, { exact: true })).toBeVisible();
  }
});

test('finds a game’s key art where an email looks for it, small enough for one', async ({
  request,
  baseURL,
}) => {
  const [art] = await withAdmin(
    (sql) => sql<{ file: string }[]>`
      SELECT file FROM game_media m JOIN games g ON g.id = m.game_id
      WHERE g.slug = 'horror' AND m.kind = 'key_art'
    `,
  );
  const asset = `${e2eState().assetsOrigin}/${art?.file ?? ''}`;
  // An email client asks for no newer format than this.
  const answer = await request.get(emailPictureUrl(baseURL ?? '', asset), {
    headers: { accept: 'image/png,image/jpeg,*/*' },
  });
  expect(answer.status()).toBe(200);
  expect(answer.headers()['content-type']).toBe('image/jpeg');
});
