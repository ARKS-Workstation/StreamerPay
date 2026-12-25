import {
  agreedVersions,
  createSessionStore,
  creatorMail,
  issueCreatorCode,
  migrate,
  syncFreeCopies,
  unsubscribeAddress,
} from '@sp/db';
import { SESSION_COOKIE_NAME, switchIsOn } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { termsSummary } from './join-ui/terms-summary';
import { creatorTermsRoutes, creatorTermsVersion, nextStep } from './lib/creator-terms';

const NOW = new Date('2027-01-10T12:00:00Z');

describe('the terms in five lines (plan 9.1, T20, design 9.4)', () => {
  it('reads as the design words it, with every figure from the agreed terms', () => {
    expect(termsSummary()).toEqual([
      'Free to join. No fees, no targets.',
      'You get 30% of each sale after sales tax and card fees made with your code or links.',
      'Your first 5 cleared sales from different buyers pay 50% of each sale after sales tax and card fees.',
      'Sales clear after the 14-day refund window. A refund takes the commission back. First payout from $25.00, once your sales are 30 days old and come from 3 different buyers, then monthly from $50.00, by bank transfer.',
      'No buying with your own code, no coupon sites, and say on stream that you earn a commission.',
    ]);
  });
});

describe('where a creator goes after signing in (plan 9.1, design 7.3)', () => {
  it('proves a channel first, then agrees to the version in force, then the dashboard', () => {
    const at = (code: string | null, ...agreedTerms: string[]) =>
      nextStep({ code, agreedTerms }, '1.2');
    expect(at(null)).toBe('/join/channel');
    expect(at('MAYA')).toBe('/join/terms');
    // An earlier version is not this one; a later one they agreed to does not undo it.
    expect(at('MAYA', '1.0', '1.1')).toBe('/join/terms');
    expect(at('MAYA', '1.0', '1.2')).toBe('/dashboard');
    expect(at('MAYA', '1.2', '1.3')).toBe('/dashboard');
    // The version in force is the text's own.
    expect(nextStep({ code: 'MAYA', agreedTerms: [creatorTermsVersion()] })).toBe('/dashboard');
  });
});

describe('“I agree” (plan 9.1, T52)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let version = '1.0';
  let n = 0;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const agree = (request: Request) =>
    creatorTermsRoutes(() => ({
      sql: app,
      sessions: createSessionStore(app),
      version: () => version,
      clock: () => NOW,
    })).agree(request);

  /** A creator, with a code unless they have not proved a channel yet, and their cookie. */
  async function creator(
    options: { code: boolean; channel?: boolean; tier?: 'full' | 'limited' } = { code: true },
  ) {
    n += 1;
    const email = `agrees.${n}@example.test`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const userId = user?.id ?? '';
    const [made] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle, tier)
      VALUES (${userId}, ${`agrees${n}`}, ${options.tier ?? 'limited'}) RETURNING id
    `;
    if (options.code) {
      await issueCreatorCode(db.sql, {
        creatorId: made?.id ?? '',
        channelName: `agrees${n}`,
        platform: 'twitch',
        now: NOW,
      });
    }
    if (options.channel) {
      await db.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
        VALUES (${made?.id ?? ''}, 'twitch', ${`agrees${n}`}, 'oauth')
      `;
    }
    const { token } = await createSessionStore(app).signIn({ userId, method: 'twitch' });
    return { userId, creatorId: made?.id ?? '', email, cookie: `${SESSION_COOKIE_NAME}=${token}` };
  }

  const press = (cookie: string | null, body: Record<string, string> | [string, string][]) =>
    new Request('https://streamerpay.example/join/terms/agree', {
      method: 'POST',
      body: new URLSearchParams(body),
      headers: cookie ? { cookie } : {},
    });
  const goesTo = (response: Response) => [response.status, response.headers.get('location')];

  it('stores the version on their screen once, and goes to the dashboard', async () => {
    const { userId, cookie } = await creator();
    expect(await agreedVersions(app, userId, 'creator')).toEqual([]);
    const first = await agree(press(cookie, { version }));
    expect(goesTo(first)).toEqual([303, '/dashboard']);
    expect(first.headers.get('cache-control')).toBe('no-store');
    // Pressed twice, or the browser went back: still one record.
    expect(goesTo(await agree(press(cookie, { version })))).toEqual([303, '/dashboard']);
    const rows = await db.sql`
      SELECT document, version, accepted_at FROM terms_acceptances WHERE user_id = ${userId}
    `;
    expect([...rows]).toEqual([{ document: 'creator', version: '1.0', accepted_at: NOW }]);
  });

  it('gives the full tier our three games, and lets nothing about that stop a sign-up', async () => {
    const copies = async (userId: string) => {
      const rows = await db.sql<{ copy: string }[]>`
        SELECT e.kind || ' ' || g.slug AS copy FROM entitlements e JOIN games g ON g.id = e.game_id
        WHERE e.user_id = ${userId} ORDER BY 1
      `;
      return rows.map(({ copy }) => copy);
    };
    const { userId, cookie } = await creator({ code: true, channel: true, tier: 'full' });
    expect(goesTo(await agree(press(cookie, { version })))).toEqual([303, '/dashboard']);
    expect(await copies(userId)).toEqual(['creator cozy', 'creator horror', 'creator szr']);

    // A channel that is new or still is in like everybody else, without the games.
    const limited = await creator({ code: true, channel: true });
    expect(goesTo(await agree(press(limited.cookie, { version })))).toEqual([303, '/dashboard']);
    expect(await copies(limited.userId)).toEqual([]);

    // Something else holds their account: they are in all the same, and the worker sees to it.
    const other = await creator({ code: true, channel: true, tier: 'full' });
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const holding = db.sql.begin(async (tx) => {
      await tx`SELECT FROM creators WHERE user_id = ${other.userId} FOR UPDATE`;
      await held;
    });
    const started = Date.now();
    expect(goesTo(await agree(press(other.cookie, { version })))).toEqual([303, '/dashboard']);
    expect(Date.now() - started).toBeLessThan(4000);
    release();
    await holding;
    expect(await agreedVersions(app, other.userId, 'creator')).toEqual([version]);
    expect(await copies(other.userId)).toEqual([]);
    expect((await syncFreeCopies(app, NOW)).given.creator).toBe(3);
  });

  it('stores nothing when the terms changed after the page was opened, and shows them again', async () => {
    const { userId, cookie } = await creator();
    version = '1.1';
    try {
      for (const seen of ['1.0', '', undefined]) {
        const pressed = press(cookie, seen === undefined ? {} : { version: seen });
        expect(goesTo(await agree(pressed))).toEqual([303, '/join/terms']);
      }
      expect(await agreedVersions(app, userId, 'creator')).toEqual([]);
    } finally {
      version = '1.0';
    }
  });

  it('keeps their answer about tips, when they were asked (Creator Terms 26.3)', async () => {
    const asked: [string, string] = ['tips', 'asked'];
    const tipsAfter = async (body: [string, string][], unsubscribed = false) => {
      const { cookie, creatorId, email } = await creator();
      if (unsubscribed) await unsubscribeAddress(app, email, { source: 'one_click', now: NOW });
      expect(goesTo(await agree(press(cookie, body)))).toEqual([303, '/dashboard']);
      const mail = await creatorMail(app, creatorId, NOW);
      return { choice: mail.preferences.nudges, on: switchIsOn('nudges', mail) };
    };
    const agreed: [string, string] = ['version', version];
    expect(await tipsAfter([agreed, asked, ['tips', 'on']])).toEqual({ choice: true, on: true });
    expect(await tipsAfter([agreed, asked])).toEqual({ choice: false, on: false });
    // Not asked, as when the terms change: what they had stays.
    expect(await tipsAfter([agreed])).toEqual({ choice: null, on: true });
    // An address that unsubscribed stays so until its owner ticks the box.
    expect(await tipsAfter([agreed, asked], true)).toEqual({ choice: false, on: false });
    expect(await tipsAfter([agreed, asked, ['tips', 'on']], true)).toEqual({
      choice: true,
      on: true,
    });
  });

  it('sends a visitor to sign in, and a creator with no channel yet to prove one', async () => {
    expect(goesTo(await agree(press(null, { version })))).toEqual([303, '/join']);
    const { userId, cookie } = await creator({ code: false });
    expect(goesTo(await agree(press(cookie, { version })))).toEqual([303, '/join/channel']);
    expect(await agreedVersions(app, userId, 'creator')).toEqual([]);
  });

  it('refuses a body that is not the form', async () => {
    const { cookie } = await creator();
    const response = await agree(
      new Request('https://streamerpay.example/join/terms/agree', {
        method: 'POST',
        body: JSON.stringify({ version }),
        headers: { cookie, 'content-type': 'application/json' },
      }),
    );
    expect(response.status).toBeGreaterThanOrEqual(400);
  });
});
