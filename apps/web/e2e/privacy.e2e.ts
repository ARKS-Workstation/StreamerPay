import { randomInt, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { expect, test, type Page } from '@playwright/test';
import { seedOrder, seedStreamer } from '@sp/db/fixtures';
import { seedSale, seedTakenBack, type SaleToSeed } from '@sp/db/money-fixtures';

import { dashboardOf, newInviter, publish, streams, type E2eCreator } from './support/creator';
import { tablesHolding, withAdmin } from './support/db';
import { giveCopy } from './support/game';
import { signupLink } from './support/notify';

/**
 * What a streamer is never shown (plan 12.6, AT-23, AT-36, AT-39): who bought with their code, from
 * where and for how much, what one of the streamers they invited sells or brings them, and who waits
 * for a launch. This asks every address of the site that answers a streamer about themselves, and
 * reads all that comes back, with what a page brings along for its scripts.
 *
 * A new page of the dashboard is asked by itself. Whatever else is new fails here until somebody
 * says how to ask it (`ASKS`), or that it tells a streamer nothing about their sales (`OTHERS`).
 */

const APP = fileURLToPath(new URL('../app', import.meta.url));

/** Every address the site answers at, by its folder, without those for development alone. */
const ADDRESSES = readdirSync(APP, { recursive: true, encoding: 'utf8' })
  .flatMap((file) => {
    const [, folder, kind] = /^(?:(.*)\/)?(page|route)\.tsx?$/.exec(file) ?? [];
    const parts = (folder ?? '').split('/').filter((part) => part && !/^\(.*\)$/.test(part));
    return kind ? [{ path: `/${parts.join('/')}`, page: kind === 'page' }] : [];
  })
  .sort((a, b) => a.path.localeCompare(b.path));

/** Addresses that tell a streamer nothing about their sales, by how they begin, and why. */
const OTHERS: readonly (readonly [prefix: string, why: string])[] = [
  ['/console', 'only founders come in'],
  ['/library', 'what somebody bought themselves'],
  ['/account', 'what somebody bought themselves, and who they are'],
  ['/checkout', 'what somebody is about to buy themselves'],
  ['/activate', 'somebody’s own copy of a game'],
  ['/code', 'keeps a code for a visitor'],
  ['/notify', 'somebody’s own sign-up for a launch'],
  ['/unsubscribe', 'somebody’s own choices about our emails'],
  ['/join/', 'signing up, before there is anything to tell'],
  ['/sign-in', 'signing in'],
  ['/sign-out', 'signing out'],
  ['/auth', 'signing in with Twitch or Google'],
  ['/settings', 'how the site looks'],
  ['/healthz', 'for the monitor'],
  ['/goodbye', 'the same for everybody'],
  ['/help', 'the same for everybody'],
  ['/about', 'the same for everybody'],
  ['/contact', 'the same for everybody'],
  ['/cookies', 'the same for everybody'],
  ['/disclosure', 'the same for everybody'],
  ['/privacy', 'the same for everybody'],
  ['/refund-policy', 'the same for everybody'],
  ['/terms', 'the same for everybody'],
];

interface Ask {
  /** What is asked, with whatever the address needs. */
  at: string;
  /** What it answers whoever is signed in as the streamer; 200 unless said. */
  status?: number;
  /** For a request that changes something: what a page of ours sends along. */
  send?: { json: unknown } | { form: Record<string, string> };
}

const VIDEO = `sweep${randomInt(1e5, 1e6)}`;

/** How to ask what is not a plain page of the dashboard. */
const ASKS: Readonly<Record<string, (who: E2eCreator) => Ask>> = {
  '/': () => ({ at: '/' }),
  '/games/[slug]': ({ code }) => ({ at: `/games/horror?code=${code}` }),
  '/games/[slug]/preview': ({ code }) => ({ at: `/games/horror/preview?code=${code}` }),
  '/c/[handle]': ({ handle }) => ({ at: `/c/${handle}` }),
  // They have no picture here, and an address without one says so.
  '/c/[handle]/avatar': ({ handle }) => ({ at: `/c/${handle}/avatar`, status: 404 }),
  '/c/[handle]/preview': ({ handle }) => ({ at: `/c/${handle}/preview` }),
  '/c/[handle]/videos/[video]': ({ handle }) => ({ at: `/c/${handle}/videos/${VIDEO}` }),
  '/join': ({ code }) => ({ at: `/join?ref=${code}` }),
  '/dashboard/content/videos/[video]': () => ({ at: `/dashboard/content/videos/${VIDEO}` }),
  '/dashboard/content/add': () => ({
    at: '/dashboard/content/add',
    send: { json: { link: 'https://youtu.be/dQw4w9WgXcQ', game: 'horror' } },
  }),
  '/dashboard/money/seen': () => ({
    at: '/dashboard/money/seen',
    send: { json: { pendingCents: '0' } },
    status: 204,
  }),
  '/dashboard/notices/seen': () => ({
    at: '/dashboard/notices/seen',
    send: { json: { newest: randomUUID(), read: true } },
    status: 204,
  }),
  '/dashboard/milestones/shown': () => ({
    at: '/dashboard/milestones/shown',
    send: { json: { names: ['first_sale'] } },
    status: 204,
  }),
  '/dashboard/tools/overlay/address': () => ({
    at: '/dashboard/tools/overlay/address',
    send: { json: {} },
  }),
  '/dashboard/tools/overlay/renew': () => ({
    at: '/dashboard/tools/overlay/renew',
    send: { json: {} },
    status: 204,
  }),
  '/dashboard/tools/overlay/save': () => ({
    at: '/dashboard/tools/overlay/save',
    send: { json: { calm: true } },
    status: 204,
  }),
  '/dashboard/tools/overlay/reset': () => ({
    at: '/dashboard/tools/overlay/reset',
    send: { json: {} },
    status: 204,
  }),
  '/dashboard/tools/overlay/test': () => ({
    at: '/dashboard/tools/overlay/test',
    send: { json: {} },
    status: 204,
  }),
  '/dashboard/tools/badge/save': () => ({
    at: '/dashboard/tools/badge/save',
    send: { json: { enabled: true } },
    status: 204,
  }),
  '/dashboard/tools/kit/[game]/[picture]': () => ({ at: '/dashboard/tools/kit/horror/panel' }),
  '/dashboard/settings/save': () => ({
    at: '/dashboard/settings/save',
    send: { json: { setting: 'streamerSafe', on: false } },
  }),
  // Their emails arrive, so there is nothing to change.
  '/dashboard/settings/email/ask': ({ email }) => ({
    at: '/dashboard/settings/email/ask',
    send: { json: { email } },
    status: 409,
  }),
  '/dashboard/settings/email/confirm': () => ({
    at: '/dashboard/settings/email/confirm',
    send: { form: { t: 'A'.repeat(43) } },
  }),
  '/dashboard/settings/payout-details/save': () => ({
    at: '/dashboard/settings/payout-details/save',
    send: { json: {} },
    status: 400,
  }),
  '/dashboard/settings/payout-details/confirm': () => ({
    at: '/dashboard/settings/payout-details/confirm',
    send: { form: { t: 'none' } },
  }),
  '/dashboard/settings/export': () => ({ at: '/dashboard/settings/export' }),
  // Not enough to close anything.
  '/dashboard/settings/close': () => ({
    at: '/dashboard/settings/close',
    send: { json: { close: 'nothing' } },
    status: 400,
  }),
};

/** A page of the dashboard whose address says it all is asked as it is. */
const isPlainPage = ({ path, page }: (typeof ADDRESSES)[number]) =>
  page && /^\/dashboard(\/|$)/.test(path) && !path.includes('[');

const asked = ADDRESSES.filter((address) => isPlainPage(address) || address.path in ASKS);

test('knows every address of the site', () => {
  const others = ADDRESSES.filter(
    ({ path }) => !OTHERS.some(([prefix]) => path === prefix || path.startsWith(prefix)),
  );
  expect(
    others.filter((address) => !asked.includes(address)).map(({ path }) => path),
    'Say in ASKS how to ask it, or in OTHERS why it tells a streamer nothing about their sales.',
  ).toEqual([]);
  // And nothing here is about an address that is gone.
  const all = ADDRESSES.map(({ path }) => path);
  expect(Object.keys(ASKS).filter((path) => !all.includes(path))).toEqual([]);
  expect(OTHERS.filter(([prefix]) => !all.some((path) => path.startsWith(prefix)))).toEqual([]);
});

/** Something that no streamer may read, and how it would look on a page, in its data or in a file. */
interface Secret {
  what: string;
  looks: RegExp;
}

const quoted = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const words = (what: string, text: string): Secret => ({
  what,
  looks: new RegExp(quoted(text), 'i'),
});
/** `$31.37`, `$n3137` as a page's data has it, or `"totalCents": "3137"` in a file. */
const amount = (what: string, cents: number): Secret => {
  const [whole, part] = [Math.trunc(cents / 100), String(cents % 100).padStart(2, '0')];
  return {
    what: `${what}: ${cents} cents`,
    looks: new RegExp(
      `\\$${whole}\\.${part}(?!\\d)|\\$n${cents}(?!\\d)|cents\\W{1,8}${cents}(?!\\d)`,
      'i',
    ),
  };
};

/**
 * Two buyers of the creator's, two streamers they invited with sales and buyers of their own, and
 * somebody who waits for a launch with their code. Every figure is one that nothing else comes to.
 */
async function plant(creator: E2eCreator): Promise<{ secrets: Secret[]; own: Secret[] }> {
  const tag = randomInt(1e8, 1e9);
  const [buyer, second, waiting, theirs] = ['ada', 'bo', 'cleo', 'dag'].map(
    (name) => `${name}.${tag}@secret-buyer.test`,
  ) as [string, string, string, string];
  await signupLink(waiting, { code: creator.code, confirmed: true });
  const recruits = await withAdmin(async (sql) => {
    const now = new Date();
    const sell = (code: string, order: Partial<SaleToSeed>) =>
      seedSale(sql, { code, at: now, ...order });
    // Paid $31.37 with $4.38 of tax, of which Stripe took $2.11: 30% of the rest is $7.46.
    await sell(creator.code, { buyer: { email: buyer }, taxCents: 438n, feeCents: 211n });
    const back = await sell(creator.code, {
      ...{ game: 'cozy', buyer: { email: second }, taxCents: 77n, feeCents: 71n },
    });
    await seedTakenBack(sql, back, 'refund', now);
    // Their own purchase, which counts for nothing.
    await seedOrder(sql, {
      ...{ code: creator.code, attribution: 'self_purchase', game: 'szr', taxCents: 191n },
      ...{ buyer: { userId: creator.userId }, at: now },
    });
    const one = await seedStreamer(sql, `sigrid_${tag}`, { invitedBy: creator });
    const two = await seedStreamer(sql, `tyra_${tag}`, { invitedBy: creator });
    await sql`
      INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, ending_encrypted,
        key_version, account_hmac, details_hmac, account_end_hmac, hmac_key_version, payout_name,
        country)
      VALUES (${one.creatorId}, 1, ${Buffer.alloc(48, 5)}, ${Buffer.alloc(32, 5)}, 1,
              ${'f'.repeat(64)}, ${'f'.repeat(64)}, ${'f'.repeat(64)}, 1,
              ${`Sigrid Secretsson ${tag}`}, 'VU')
    `;
    // $7.19 and $7.43 for the first, $2.57 for the second; $1.20, $1.24 and $0.43 for the inviter.
    await sell(one.code, { buyer: { email: theirs }, feeCents: 301n });
    await sell(one.code, { feeCents: 222n });
    await sell(two.code, { game: 'cozy', feeCents: 44n });
    const sellers = [creator, one, two].map(({ creatorId }) => creatorId);
    await sql`
      UPDATE orders SET tax_country = 'VU', ip_country = 'VU' WHERE creator_code_id IN (
        SELECT id FROM creator_codes WHERE creator_id IN ${sql(sellers)}
      )
    `;
    return [one, two];
  });
  const secrets = [
    ...[buyer, second, theirs].map((email) => words('a buyer', email.split('@')[0] ?? '')),
    words('who waits for a launch', waiting.split('@')[0] ?? ''),
    words('where the addresses are', 'secret-buyer.test'),
    { what: 'a country', looks: /["'>]VU["'<]|Vanuatu/ },
    ...recruits.map(({ code }) => words('a streamer they invited', code)),
    words('the name behind a payout', 'Secretsson'),
    ...[3137, 976, 1360].map((cents) => amount('what somebody paid', cents)),
    ...[438, 77, 191].map((cents) => amount('the tax', cents)),
    ...[2488, 828].map((cents) => amount('what is left of it', cents)),
    ...[719, 743, 1462, 257].map((cents) => amount('what somebody they invited earned', cents)),
    ...[120, 124, 244, 43].map((cents) => amount('what one of those brought them', cents)),
  ];
  return {
    secrets,
    own: [
      amount('their commission', 746),
      amount('and of the sale that was refunded', 248),
      amount('all that those they invited brought them', 287),
    ],
  };
}

/** Everything an answer says: what a browser reads, and where it leads. */
async function answerTo(page: Page, { at, send, status = 200 }: Ask): Promise<string> {
  if (!send) {
    const answer = await page.request.get(at, { maxRedirects: 0 });
    const { location } = answer.headers();
    // A page that is not for them now leads to another one of theirs, which is asked as well.
    if (location) expect(new URL(location, page.url()).pathname, at).toMatch(/^\/dashboard(\/|$)/);
    else expect(answer.status(), at).toBe(status);
    return `${JSON.stringify(answer.headers())}\n${await answer.text()}`;
  }
  // From a page of ours, as its own script would.
  const answer = await page
    .evaluate(
      async ([to, what]) => {
        const json = 'json' in what;
        const response = await fetch(to, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            ...(json ? { 'content-type': 'application/json' } : {}),
          },
          body: json ? JSON.stringify(what.json) : new URLSearchParams(what.form),
        });
        return { status: response.status, text: await response.text() };
      },
      [at, send] as const,
    )
    .catch((error: unknown) => ({ status: 0, text: String(error) }));
  expect(answer.status, `${at}: ${answer.text}`).toBe(status);
  return answer.text;
}

test('AT-23, AT-36, AT-39: nothing the site tells a streamer is about a buyer, one recruit or who waits for a launch', async ({
  browser,
}) => {
  // The first look at a page on this server takes seconds, and it looks at every one.
  test.setTimeout(300_000);
  const creator = await newInviter();
  await streams(creator, 'horror');
  const { secrets, own } = await plant(creator);
  await publish(creator, [{ id: VIDEO, title: 'Late night', game: 'horror', day: '2025-08-14' }]);
  await giveCopy(creator.userId, { devices: ['LAPTOP'] });
  // All of it is there to be found.
  expect(await tablesHolding(['secret-buyer.test'])).toContain('public.users');

  const page = await dashboardOf(browser, creator);
  await page.goto('/dashboard/settings');
  // In the store everybody sees what a game costs. What a sale did cost is not for the dashboard.
  const prices = [2699, 899, 1169].map((cents) => amount('the price with their code', cents));
  const said: Record<string, string[]> = {};
  const all: string[] = [];
  for (const { path } of asked) {
    const answer = await answerTo(page, ASKS[path]?.(creator) ?? { at: path });
    all.push(answer);
    const found = [...secrets, ...(path.startsWith('/dashboard') ? prices : [])]
      .filter(({ looks }) => looks.test(answer))
      .map(({ what }) => what);
    if (found.length > 0) said[path] = found;
  }
  expect(said).toEqual({});
  // What is theirs they do see, so these were their pages and not somebody else's.
  for (const { what, looks } of own) {
    expect(
      all.some((answer) => looks.test(answer)),
      what,
    ).toBe(true);
  }
  await page.context().close();
});

test('AT-23: whoever invited one streamer alone cannot follow that one’s sales', async ({
  browser,
}) => {
  const [inviter, recruit] = [await newInviter(), await newInviter()];
  await withAdmin(async (sql) => {
    await sql.begin(async (tx) => {
      // Usually it comes with the account.
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
        VALUES (${recruit.creatorId}, ${inviter.creatorId}, 'invite_link')
      `;
    });
    await seedSale(sql, { code: recruit.code, feeCents: 301n, at: new Date() });
  });
  const share = amount('the share in a sale', 120);
  // The ledger has it, and nobody is told before the batch of the month (Creator Terms 36.18).
  const [line] = await withAdmin(
    (sql) => sql<{ cents: string }[]>`
      SELECT amount_cents::text AS cents FROM ledger_entries
      WHERE account_id = ${inviter.creatorId} AND line = 'referral'
    `,
  );
  expect(line?.cents).toBe('120');
  const page = await dashboardOf(browser, inviter);
  await page.goto('/dashboard/settings');
  const secrets = [share, words('the streamer they invited', recruit.code)];
  for (const { path } of asked.filter(({ path }) => path.startsWith('/dashboard'))) {
    // They have no video to show the picture of.
    if (path.includes('[')) continue;
    const answer = await answerTo(page, ASKS[path]?.(inviter) ?? { at: path });
    expect(
      secrets.filter(({ looks }) => looks.test(answer)),
      path,
    ).toEqual([]);
  }
  await page.context().close();
});
