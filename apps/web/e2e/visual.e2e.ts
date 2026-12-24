import { randomInt } from 'node:crypto';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';
import {
  agreeToTerms,
  giveReviewCopy,
  issueConsoleInvite,
  issueCreatorCode,
  openQueueItem,
  takeBackReviewCopy,
} from '@sp/db';
import type { Sql } from 'postgres';

import { creatorTermsVersion } from '../lib/creator-terms';
import { asFounder, e2eState, signedIn, withAdmin } from './support/db';
import { signupLink } from './support/notify';
import { openReplyItem, storeLeadReply } from './support/replies';
import type { UnsubscribeAddress } from './support/state';

/**
 * Screenshot baselines (UI check 2, docs/PROGRESS.md): every page built so far, at 375px and
 * 1440px wide, in the dark and the light theme, compared with the committed images in
 * `visual.e2e.ts-snapshots/`. The component gallery covers every component in every state.
 * Motion is reduced and the clock's zone fixed, so nothing moves between runs; the Next.js
 * development overlay is hidden (`support/screenshot.css`). After an intended change, refresh the baselines with
 * `pnpm --filter @sp/web test:ui --project=visual --update-snapshots` and review the images.
 */

const PAGES: readonly {
  name: string;
  path: string;
  /** Signed in as the seeded founder (the console). */
  founder?: boolean;
  /** Signed in as a creator who is at this step of the YouTube channel check. */
  channelCheck?: ChannelCheckStep;
  /** Signed in as a creator with a code, who has or has not agreed to the terms (T52), or is live. */
  creator?: Agreed;
  /** Arrives through a fresh invite link (registration). */
  invite?: boolean;
  /** What changes from day to day or with a text's version, hidden from the comparison. */
  mask?: string;
  /** Opened through this address's unsubscribe link (`?t=`). */
  unsubscribe?: UnsubscribeAddress;
  /** The review page of this step's seeded draft (`/console/messages/<id>`). */
  variantStep?: string;
  /** Only what shows without scrolling. */
  firstScreen?: boolean;
  /** A key that opens a dialog. */
  press?: string;
  /** Opened first, by the same visitor. */
  after?: string;
  /** Only this part of the page: one state of it, when the rest is in another image. */
  only?: string;
  /** With items in the founder queue; `item` opens the refund review among them, `reply` the reply. */
  queue?: 'list' | 'item' | 'reply';
  /** Shown by a script, from this width: there before the image is taken. */
  ready?: { selector: string; from: number };
  /** Once the notify-me form was sent with this address and has answered. */
  signUp?: string;
  /** Opened through the link of a notify-me sign-up in this state (`?t=`). */
  notifyLink?: NotifyLinkState;
}[] = [
  { name: 'design', path: '/dev/design' },
  { name: 'home', path: '/' },
  // With stand-in art and a trailer; the other two as they are until theirs arrives.
  { name: 'game-horror', path: '/games/horror' },
  { name: 'game-cozy', path: '/games/cozy' },
  { name: 'game-szr', path: '/games/szr' },
  // A streamer's code (7.2 Price block): applied, unknown, and another streamer's link.
  { name: 'game-code', path: '/games/horror?code=MAYA', only: '[data-price-block]' },
  { name: 'game-code-unknown', path: '/games/horror?typed=MAYAA', only: '[data-price-block]' },
  {
    name: 'game-code-other',
    after: '/games/horror?code=MAYA',
    path: '/games/horror?code=ALEX',
    only: '[data-price-block]',
  },
  // A streamer's own page: their code applied, a YouTube channel without a picture, and the
  // banner while another streamer's code holds its place.
  { name: 'creator', path: '/c/maya' },
  { name: 'creator-youtube', path: '/c/alex', firstScreen: true },
  {
    name: 'creator-code-other',
    after: '/games/horror?code=ALEX',
    path: '/c/maya',
    only: '[data-code-banner]',
  },
  // The notify-me form (7.2) once sent, and the page its email leads to.
  { name: 'notify-problem', path: '/games/cozy', only: '[data-notify]', signUp: 'viewer' },
  {
    name: 'notify-sent',
    path: '/games/cozy',
    only: '[data-notify]',
    signUp: 'viewer@example.com',
  },
  { name: 'notify-confirm', path: '/notify/confirm', notifyLink: 'waiting' },
  { name: 'notify-confirm-listed', path: '/notify/confirm', notifyLink: 'listed' },
  { name: 'notify-confirm-expired', path: '/notify/confirm', notifyLink: 'expired' },
  { name: 'join', path: '/join' },
  { name: 'join-channel-link', path: '/join/channel', channelCheck: 'link' },
  { name: 'join-channel-code', path: '/join/channel', channelCheck: 'code' },
  { name: 'join-terms', path: '/join/terms', creator: 'new', mask: '[data-version]' },
  {
    name: 'join-terms-changed',
    path: '/join/terms',
    creator: 'agreed before',
    mask: '[data-version]',
  },
  { name: 'dashboard-home', path: '/dashboard', creator: 'agreed' },
  {
    name: 'dashboard-controls',
    path: '/dashboard',
    creator: 'agreed',
    press: '?',
    firstScreen: true,
  },
  // Seen live on Twitch, which turns streamer-safe mode on (8.1).
  { name: 'dashboard-live', path: '/dashboard', creator: 'live', firstScreen: true },
  { name: 'dashboard-money', path: '/dashboard/money', creator: 'agreed' },
  { name: 'dashboard-content', path: '/dashboard/content', creator: 'agreed' },
  { name: 'dashboard-tools', path: '/dashboard/tools', creator: 'agreed' },
  { name: 'dashboard-invite', path: '/dashboard/invite', creator: 'agreed' },
  {
    name: 'dashboard-settings',
    path: '/dashboard/settings',
    creator: 'agreed',
    mask: '[data-version]',
  },
  { name: 'terms', path: '/terms' },
  // The longest text, as far down as one screen: its whole length would change with each edit.
  {
    name: 'terms-creator',
    path: '/terms/creator',
    firstScreen: true,
    // The list of sections marks where the reader is once its script runs (from `xl`).
    ready: { selector: 'nav [aria-current="location"]', from: 1280 },
  },
  { name: 'about', path: '/about' },
  { name: 'contact', path: '/contact' },
  { name: 'public', path: '/dev/public' },
  { name: 'dashboard', path: '/dashboard/dev' },
  { name: 'console', path: '/console/dev', founder: true },
  { name: 'console-sign-in', path: '/console/sign-in' },
  { name: 'console-register', path: '/console/register', invite: true },
  // The section that arrives last, so this one stays as it is longest.
  { name: 'console-section', path: '/console/payouts', founder: true },
  { name: 'console-queue', path: '/console/queue', founder: true },
  { name: 'console-queue-list', path: '/console/queue', founder: true, queue: 'list' },
  { name: 'console-queue-item', path: '/console/queue/', founder: true, queue: 'item' },
  { name: 'console-queue-reply', path: '/console/queue/', founder: true, queue: 'reply' },
  { name: 'console-account', path: '/console/account', founder: true, mask: 'td' },
  { name: 'console-switches', path: '/console/switches', founder: true, mask: '[data-changed]' },
  { name: 'console-games', path: '/console/games', founder: true },
  { name: 'console-copies', path: '/console/games/copies', founder: true },
  { name: 'console-settings', path: '/console/settings', founder: true },
  // An empty search: what the log holds depends on what ran before.
  { name: 'console-audit', path: '/console/audit-log?q=nothing-matches', founder: true },
  { name: 'console-messages', path: '/console/messages', founder: true, mask: '[data-when]' },
  {
    name: 'console-leads',
    path: '/console/leads',
    founder: true,
    mask: '[data-when], [data-waiting], tbody, [aria-label="Lead status"] span',
  },
  {
    name: 'console-variant',
    path: '/console/messages/',
    founder: true,
    mask: '[data-when]',
    variantStep: 'e1',
  },
  { name: '404', path: '/no-such-page' },
  { name: 'unsubscribe', path: '/unsubscribe', unsubscribe: 'visitor' },
  {
    name: 'unsubscribe-preferences',
    path: '/unsubscribe/preferences',
    unsubscribe: 'unsubscribed',
  },
];

type ChannelCheckStep = 'link' | 'code';

/** Where a notify-me sign-up's link stands: its button to press, pressed, or too old. */
type NotifyLinkState = 'waiting' | 'listed' | 'expired';

/** Whether a creator has agreed to the Creator Terms: not yet, to an old version, to this one. */
type Agreed = 'new' | 'agreed before' | 'agreed' | 'live';

/** A creator with the code MAYAPLAYS, or a variant of it (one name, one code). */
async function creatorWho(sql: Sql, agreed: Agreed): Promise<string> {
  const name = {
    new: 'mayaplays',
    'agreed before': 'mayaplayst',
    agreed: 'mayaplaysy',
    live: 'mayalive',
  }[agreed];
  const email = `visual.${name}@example.test`;
  const [user] = await sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized) VALUES (${email}, ${email})
    ON CONFLICT (email_normalized) WHERE deleted_at IS NULL DO UPDATE SET email = EXCLUDED.email
    RETURNING id
  `;
  const userId = user?.id ?? '';
  await sql`
    INSERT INTO creators (user_id, handle) VALUES (${userId}, ${name}) ON CONFLICT DO NOTHING
  `;
  const [creator] = await sql<{ id: string }[]>`
    SELECT id FROM creators WHERE user_id = ${userId}
  `;
  const now = new Date();
  await issueCreatorCode(sql, {
    creatorId: creator?.id ?? '',
    channelName: name,
    platform: 'twitch',
    now,
  });
  if (agreed !== 'new') {
    const version = agreed === 'agreed before' ? '0.0.1' : creatorTermsVersion();
    // Settings shows this day: always the same, and with its year.
    const day = new Date('2025-01-12T12:00:00Z');
    await agreeToTerms(sql, { userId, document: 'creator', version, now: day });
  }
  if (agreed === 'live') {
    await sql`
      INSERT INTO live_status (creator_id, platform, is_live, since)
      VALUES (${creator?.id ?? ''}, 'twitch', true, now()) ON CONFLICT DO NOTHING
    `;
  }
  return userId;
}

/** A creator who signed in with Google, with no channel yet, or with a check of one open. */
async function channelChecker(sql: Sql, step: ChannelCheckStep): Promise<string> {
  const email = `visual.${step}@example.test`;
  const [user] = await sql<{ id: string }[]>`
    INSERT INTO users (email, email_normalized) VALUES (${email}, ${email})
    ON CONFLICT (email_normalized) WHERE deleted_at IS NULL DO UPDATE SET email = EXCLUDED.email
    RETURNING id
  `;
  const userId = user?.id ?? '';
  await sql`
    INSERT INTO creators (user_id, handle) VALUES (${userId}, ${`visual_${step}`})
    ON CONFLICT DO NOTHING
  `;
  if (step === 'code') {
    await sql`
      INSERT INTO channel_checks (creator_id, platform_channel_id, name, display_name, code,
                                  expires_at)
      SELECT id, 'UCvisualvisualvisualvisu', 'mayaontuesdays', 'Maya on Tuesdays', 'SP-7K2Q',
             now() + interval '7 days'
      FROM creators WHERE user_id = ${userId}
      ON CONFLICT DO NOTHING
    `;
  }
  return userId;
}

/** Puts three items in the founder queue, opened on a fixed day; returns the two that are opened. */
async function fillQueue(replyId: string): Promise<Record<'item' | 'reply', string>> {
  const now = new Date('2026-11-02T09:00:00Z');
  const reply = await openReplyItem(
    replyId,
    { why: 'It is about a legal matter', category: 'question', topics: ['legal', 'joining'] },
    now,
  );
  return withAdmin(async (sql) => {
    await openQueueItem(sql, {
      kind: 'fraud_flag',
      subject: 'code:visual',
      evidence: {
        summary: 'Eight sales in an hour through one code, from two cards',
        facts: [{ label: 'Code', value: { code: 'MAYA' } }],
      },
      now,
    });
    const refund = await openQueueItem(sql, {
      kind: 'review_refund',
      subject: 'refund:visual',
      evidence: {
        order_id: '01890a5d-ac96-774b-bcce-b302099a8057',
        game: 'The horror game',
        amount_cents: 2699,
        paid_at: '2026-10-30T20:15:00Z',
        path: 'not_working',
        minutes_played: 12,
        earlier_refunds: 0,
        flagged: false,
        message: 'It crashes on the loading screen every time.\nI tried two computers.',
        attached: [{ heading: 'System', text: 'Windows 11, 16 GB, driver 572.16' }],
      },
      now,
    });
    return { item: refund.id, reply };
  });
}
/** A server kept between local runs may hold items other checks left. */
const emptyQueue = () =>
  withAdmin((sql) => sql`DELETE FROM founder_queue_items WHERE status = 'open'`);

/** A playtest that runs, one that is over, and a review copy in each state (plan 9.2, T36). */
async function freeCopies(sql: Sql): Promise<void> {
  await sql`
    UPDATE games SET
      status = CASE slug WHEN 'cozy' THEN 'playtest' ELSE status END,
      playtest_ends_at = CASE slug WHEN 'cozy' THEN timestamptz '2035-03-19 18:00Z'
                                   WHEN 'szr' THEN timestamptz '2025-10-03 18:00Z' END
  `;
  const [earlier] = await sql`SELECT 1 FROM entitlements WHERE kind = 'review' LIMIT 1`;
  if (earlier) return;
  const by = (reason: string, day: string) => ({
    founderId: e2eState().founderUserId,
    reason,
    now: new Date(`${day}T10:00:00Z`),
  });
  const wrong = { email: 'crtic@paper.test', game: 'horror' };
  const { id } = await giveReviewCopy(sql, wrong, by('Launch review', '2025-09-01'));
  await takeBackReviewCopy(sql, id, by('Mistyped', '2025-09-01'));
  const used = { email: 'desk@magazine.test', game: 'szr' };
  const played = await giveReviewCopy(sql, used, by('Cover story in October', '2025-09-02'));
  await sql`
    INSERT INTO devices (entitlement_id, user_id, game_id, install_id, platform, device_name)
    SELECT e.id, e.user_id, e.game_id, gen_random_uuid(), 'windows', name
    FROM entitlements e, (VALUES ('Office PC'), ('Laptop')) AS device (name)
    WHERE e.id = ${played.id}
  `;
  const waiting = { email: 'critic@paper.test', game: 'horror' };
  await giveReviewCopy(sql, waiting, by('Launch review', '2025-09-03'));
}

// In this order, in one worker, after one invite made up front: the console's owners list (and
// so the account page) is the same on every run.
test.describe.configure({ mode: 'serial' });
let inviteToken = '';
let replyId = '';
const variantIds = new Map<string, string>();
const checkers = new Map<ChannelCheckStep, string>();
const creators = new Map<Agreed, string>();
const notifyLinks = new Map<NotifyLinkState, string>();
test.beforeAll(async () => {
  await emptyQueue();
  replyId = await storeLeadReply({
    subject: 'Re: About the revenue from your streams',
    text: 'Hi Alex,\n\nSounds good, but my lawyer wants to see a contract before I sell anything on stream. Can you send me one?\n\nMy channel is twitch.tv/maya_plays.\n\nMaya',
    classification: {
      summary: 'Wants to join, and asks for a contract that their lawyer can read first.',
      channel_urls: ['https://twitch.tv/maya_plays'],
      question_topics: ['legal', 'joining'],
      category: 'question',
      confidence: 'high',
      needs_human: true,
    },
  });
  for (const { step, id } of await withAdmin(
    (sql) =>
      sql<{ step: string; id: string }[]>`
      SELECT DISTINCT ON (step) step, id FROM message_variants ORDER BY step, created_at
    `,
  )) {
    variantIds.set(step, id);
  }
  for (const step of ['link', 'code'] as const) {
    checkers.set(step, await withAdmin((sql) => channelChecker(sql, step)));
  }
  for (const agreed of ['new', 'agreed before', 'agreed', 'live'] as const) {
    creators.set(agreed, await withAdmin((sql) => creatorWho(sql, agreed)));
  }
  // One game of each kind: found by its category, by its title, and not at all.
  // The counters on the dashboard: two games with sign-ups, and one with none.
  const mine = await withAdmin(async (sql) => {
    const [row] = await sql<{ code: string }[]>`
      SELECT code FROM creator_codes c JOIN creators ON creators.id = c.creator_id
      WHERE creators.user_id = ${creators.get('agreed') ?? ''}
    `;
    await sql`
      DELETE FROM notify_signups WHERE creator_code_id IN
        (SELECT id FROM creator_codes WHERE code = ${row?.code ?? ''})
    `;
    return row?.code ?? '';
  });
  for (const game of ['horror', 'horror', 'cozy'] as const) {
    await signupLink(`fan.${randomInt(1e9)}@example.com`, { game, code: mine, confirmed: true });
  }
  await withAdmin(
    (sql) => sql`
      UPDATE games SET
        igdb_id = CASE slug WHEN 'horror' THEN 301204 END,
        twitch_category_id = CASE slug WHEN 'horror' THEN '1264310518' END,
        stream_names = CASE slug WHEN 'horror' THEN ARRAY['Night Shift Dubai', 'NSD']
                                 WHEN 'cozy' THEN ARRAY['Tiny Lanterns'] ELSE '{}' END
    `,
  );
  // An address of its own each time; the page shows its first letter only.
  const viewer = () => `viewer.${randomInt(1e9)}@example.com`;
  notifyLinks.set('waiting', await signupLink(viewer()));
  notifyLinks.set('listed', await signupLink(viewer(), { confirmed: true }));
  notifyLinks.set('expired', await signupLink(viewer(), { hoursAgo: 25 }));
  await withAdmin(freeCopies);
  inviteToken = (
    await withAdmin((sql) =>
      issueConsoleInvite(sql, { email: 'visual-owner@example.test', now: new Date() }),
    )
  ).token;
});

for (const theme of ['dark', 'light'] as const) {
  for (const width of [375, 1440] as const) {
    // Each option is read where it is used, not listed here, so that two changes that add one each
    // do not meet on this line.
    for (const { name, path, ...shot } of PAGES) {
      test(`${name} at ${width}px, ${theme}`, async ({ browser }) => {
        const options = {
          viewport: { width, height: 900 },
          reducedMotion: 'reduce' as const,
          timezoneId: 'UTC',
          locale: 'en-US',
        };
        const cookies = { sp_theme: theme, tz: 'UTC' };
        // The console is for a signed-in founder (the seeded one, who has no passkey yet).
        const person = shot.channelCheck
          ? { userId: checkers.get(shot.channelCheck), method: 'google' as const }
          : { userId: shot.creator && creators.get(shot.creator), method: 'twitch' as const };
        const context = shot.founder
          ? await asFounder(browser, { ...options, cookies })
          : person.userId
            ? await signedIn(browser, person.userId, person.method, { ...options, cookies })
            : await browser.newContext(options);
        if (!shot.founder && !person.userId) {
          await context.addCookies(
            Object.entries(cookies).map(([name, value]) => ({
              name,
              value,
              domain: 'localhost',
              path: '/',
            })),
          );
        }
        const page = await context.newPage();
        const token = shot.invite ? inviteToken : null;
        const query = shot.unsubscribe
          ? `?t=${e2eState().unsubscribeTokens[shot.unsubscribe]}`
          : '';
        const variant = shot.variantStep ? (variantIds.get(shot.variantStep) ?? '') : '';
        const items = shot.queue ? await fillQueue(replyId) : null;
        const item =
          items && shot.queue !== 'list' ? items[shot.queue === 'reply' ? 'reply' : 'item'] : '';
        if (shot.after) await page.goto(shot.after);
        const address = `${path}${variant}${item}`;
        await page.goto(
          (shot.notifyLink && notifyLinks.get(shot.notifyLink)) ??
            (token ? `${path}#${token}` : `${address}${query}`),
        );
        if (shot.signUp) {
          await page.getByRole('textbox', { name: 'Email' }).fill(shot.signUp);
          await page.keyboard.press('Enter');
          await page.locator('[data-notify="sent"], [data-notify] [aria-invalid="true"]').waitFor();
        }
        // The review page's email frames have rendered.
        for (const frame of shot.variantStep ? [600, 375] : []) {
          await expect(
            page
              .frameLocator(`iframe[title="The email at ${frame}px, light"]`)
              .getByRole('link', { name: 'Sign in with Twitch or YouTube' }),
          ).toBeVisible();
        }
        if (shot.invite)
          await expect(page.getByRole('button', { name: 'Create passkey' })).toBeVisible();
        const { press } = shot;
        if (press) {
          await expect(async () => {
            await page.keyboard.press(press);
            await expect(page.getByRole('dialog')).toBeVisible({ timeout: 500 });
          }).toPass();
        }
        if (shot.ready && width >= shot.ready.from)
          await expect(page.locator(shot.ready.selector)).toBeVisible();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        // A picture that cannot load has given way to what stands in for it.
        await page.waitForFunction(() =>
          [...document.images].every((image) => !image.complete || image.naturalWidth > 0),
        );
        const file = `${name}-${width}-${theme}.png`;
        const compared = {
          animations: 'disabled',
          caret: 'hide',
          stylePath: join(import.meta.dirname, 'support', 'screenshot.css'),
          ...(shot.mask ? { mask: [page.locator(shot.mask)] } : {}),
          maxDiffPixelRatio: 0.002,
        } as const;
        if (shot.only) await expect(page.locator(shot.only)).toHaveScreenshot(file, compared);
        else
          await expect(page).toHaveScreenshot(file, { ...compared, fullPage: !shot.firstScreen });
        if (shot.queue) await emptyQueue();
        await context.close();
      });
    }
  }
}
