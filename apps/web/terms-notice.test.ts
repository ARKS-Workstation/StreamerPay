import {
  agreeToTerms,
  createSessionStore,
  issueConsoleInvite,
  migrate,
  termsAnnouncements,
  type RateLimiter,
  type SessionStore,
  type TermsAnnouncement,
} from '@sp/db';
import type { TermsRule } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ruleChoices, standLine, standWords, toldWords } from './chrome/terms-copy';
import {
  TERMS_WORDS_MAX,
  termsNews,
  termsNoticeRoutes,
  termsStand,
  type ShownTerms,
  type TermsProblem,
  type TermsStand,
  type TermsText,
} from './lib/terms-notice';

const ORIGIN = 'https://streamerpay.example';
const NOW = new Date('2027-01-10T15:00:00Z');
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };
const day = (days: number) =>
  new Date(NOW.getTime() + days * 86_400_000).toISOString().slice(0, 10);

interface Said extends Partial<ShownTerms> {
  error?: { code: string; message: string; problems?: TermsProblem[] };
}

/** Announcing new Creator Terms (29.2, 29.3, 29.5; plan 14.2 Messages), as the app's role. */
describe('the routes that announce new Creator Terms', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let founderId = '';
  let founderCookie = '';
  let buyerCookie = '';
  let text: TermsText;

  const words = {
    rule: 'usual' as TermsRule,
    whatIsNew: 'You can download your sales as a spreadsheet.',
    why: 'Many of you asked for it.',
  };
  const ask = async (what: 'check' | 'announce', body: object, cookie = founderCookie) => {
    const routes = termsNoticeRoutes(() => ({
      sql: app,
      sessions,
      limiter: allowAll,
      origin: ORIGIN,
      env: { TRUSTED_PROXY_HEADER: undefined },
      clock: () => NOW,
      text: () => text,
    }));
    const response = await routes[what](
      new Request(`${ORIGIN}/console/api/terms/${what}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(body),
      }),
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    return { status: response.status, body: (await response.json()) as Said };
  };
  const check = (over: object = {}) => ask('check', { ...words, ...over });
  const announce = async (over: object = {}) => {
    const { seen } = (await check()).body;
    return ask('announce', { ...words, seen, reason: 'The lawyer approved it', ...over });
  };

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
    ({ userId: founderId } = await issueConsoleInvite(db.sql, {
      ...{ email: 'owner@example.test', now: NOW },
    }));
    const cookie = async (id: string, method: 'passkey' | 'email_code') =>
      `__Host-sp_session=${(await sessions.signIn({ userId: id, method })).token}`;
    founderCookie = await cookie(founderId, 'passkey');
    for (const name of ['maya', 'jon']) {
      const [user] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized)
        VALUES (${`${name}@example.test`}, ${`${name}@example.test`}) RETURNING id
      `;
      const userId = user?.id ?? '';
      if (name === 'jon') buyerCookie = await cookie(userId, 'email_code');
      await db.sql`INSERT INTO creators (user_id, handle) VALUES (${userId}, ${name})`;
      await agreeToTerms(db.sql, {
        ...{ userId, document: 'creator', version: '1.0' },
        now: new Date('2026-11-01T09:00:00Z'),
      });
    }
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    text = { version: '1.1', status: 'final', effective: day(40) };
    vi.stubEnv('APP_ENV', 'production');
    vi.stubEnv('PUBLIC_ORIGIN', ORIGIN);
    await db.sql`DELETE FROM terms_announcements`;
  });
  afterEach(() => vi.unstubAllEnvs());

  it('are for founders only, with a passkey', async () => {
    for (const cookie of ['', buyerCookie]) {
      for (const what of ['check', 'announce'] as const) {
        const { status, body } = await ask(what, words, cookie);
        expect(status).toBe(401);
        expect(body.error?.code).toBe('unauthorized');
      }
    }
  });

  it('show the notice as every creator gets it, and announce exactly that, once', async () => {
    const shown = await check({ whatIsNew: `  ${words.whatIsNew}\r\n\r\n\r\nIt’s on Money. ` });
    expect(shown.status).toBe(200);
    const { subject, body, creators, doubts, seen } = shown.body;
    expect(subject).toBe('Our Creator Terms change on Feb 19, 2027');
    expect(body).toContain(`What’s new: ${words.whatIsNew}\n\nIt’s on Money.\n\nWhy: Many of you`);
    expect(body).toContain(`${ORIGIN}/terms/creator`);
    expect(body).not.toContain('It starts this soon');
    expect([creators, doubts]).toEqual([2, []]);
    // A look changes nothing.
    expect(await termsAnnouncements(app)).toEqual([]);

    const whatIsNew = `${words.whatIsNew}\n\nIt’s on Money.`;
    expect(await announce({ whatIsNew, seen })).toEqual({ status: 200, body: { creators: 2 } });
    expect(await termsAnnouncements(app)).toMatchObject([
      {
        ...{ version: '1.1', startsOn: day(40), rule: 'usual', subject, body },
        ...{ announcedAt: NOW, announcedBy: 'owner@example.test', told: 0, left: 2 },
      },
    ]);
    expect(
      await db.sql`SELECT actor, entity, reason FROM audit_log WHERE action = 'terms.announce'`,
    ).toEqual([
      {
        ...{ actor: `founder:${founderId}`, entity: 'creator_terms:1.1' },
        reason: 'The lawyer approved it',
      },
    ]);
    for (const again of [await check(), await ask('announce', { ...words, seen, reason: 'x' })]) {
      expect(again.status).toBe(409);
      expect(again.body.error?.code).toBe('announced');
    }
  });

  it('announce nothing that the founder has not looked at as it is now', async () => {
    for (const over of [
      { whatIsNew: 'Something else.' },
      { why: 'Another reason.' },
      { seen: 'made up' },
    ]) {
      const { status, body } = await announce(over);
      expect(status).toBe(409);
      expect(body.error?.code).toBe('notice_changed');
    }
    // The text on the site was given another start day, or another version, since.
    for (const change of [{ effective: day(50) }, { version: '1.2' }]) {
      const { seen } = (await check()).body;
      text = { ...text, ...change };
      const moved = await ask('announce', { ...words, seen, reason: 'Approved' });
      expect(moved.body.error?.code).toBe('notice_changed');
    }
    // Another kind of change is another promise, though the notice reads the same.
    text = { ...text, effective: day(100) };
    const other = await announce({ rule: 'lower_rate' });
    expect(other.body.error?.code).toBe('notice_changed');
    expect((await announce({ reason: ' ' })).status).toBe(400);
    expect(await termsAnnouncements(app)).toEqual([]);
  });

  it('are announced by one of two founders at once, and the other is told so', async () => {
    const { seen } = (await check()).body;
    let second: ReturnType<typeof ask> | null = null;
    await db.sql.begin(async (tx) => {
      await tx`
        INSERT INTO terms_announcements
        VALUES (${text.version}, ${day(40)}, 'usual', 'Another', 'Another', ${founderId}, ${NOW})
      `;
      second = ask('announce', { ...words, seen, reason: 'Approved' });
      const waits = () => db.sql`
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `;
      while ((await waits()).length === 0) await new Promise((next) => setTimeout(next, 5));
    });
    expect(await second).toMatchObject({ status: 409, body: { error: { code: 'announced' } } });
    expect(await termsAnnouncements(app)).toMatchObject([{ subject: 'Another' }]);
  });

  it('leave a change the time it needs: 30 days, 90 for a lower rate, less where 29.3 allows it', async () => {
    const start = async (effective: string, rule: TermsRule) => {
      text = { ...text, effective };
      const { status, body } = await check({ rule });
      return status === 200 ? 'fine' : body.error?.problems;
    };
    expect(await start(day(32), 'usual')).toBe('fine');
    expect(await start(day(31), 'usual')).toEqual([
      {
        field: 'rule',
        says: 'Too late for this one: announced today, it could start on Feb 11, 2027 at the earliest.',
      },
    ]);
    expect(await start(day(92), 'lower_rate')).toBe('fine');
    expect(await start(day(91), 'lower_rate')).toMatchObject([{ field: 'rule' }]);
    for (const rule of ['better_for_you', 'law'] as const) {
      expect(await start(day(0), rule)).toBe('fine');
      expect((await check({ rule })).body.body).toContain('It starts this soon because');
      expect(await start(day(-1), rule)).toMatchObject([{ field: 'rule' }]);
    }
  });

  it('refuse links elsewhere and slots, and point at figures without refusing them', async () => {
    const problems = async (over: object) => (await check(over)).body.error?.problems;
    expect(await problems({ whatIsNew: 'See https://evil.example/terms', why: ' \n ' })).toEqual([
      { field: 'whatIsNew', says: 'A link that isn’t ours, “https://evil.example/terms”' },
      { field: 'why', says: 'Write something here first' },
    ]);
    expect(await problems({ why: 'You get {{creator_share}} now.' })).toEqual([
      { field: 'why', says: 'Nothing fills a slot here. Write the figure itself' },
    ]);
    // Blank, but not a space: whoever pasted it cannot see it.
    expect(await problems({ why: 'It is\u2800clearer.' })).toEqual([
      { field: 'why', says: 'A hidden character, “U+2800”' },
    ]);
    const fine = await check({
      whatIsNew: `You get 28% of each sale, not 30%. Read ${ORIGIN}/terms/creator`,
      why: 'Our card costs went up from $1,000 to $1,250.50 a month, or by a quarter.',
    });
    expect(fine.status).toBe(200);
    expect(fine.body.doubts?.toSorted()).toEqual([
      'A number written out, “quarter”',
      'The figure “$1,000”',
      'The figure “$1,250.50”',
      'The figure “28%”',
      'The figure “30%”',
    ]);
    for (const over of [
      { whatIsNew: 'x'.repeat(TERMS_WORDS_MAX + 1) },
      { rule: 'soon' },
      { why: 1 },
    ]) {
      expect((await check(over)).status).toBe(400);
    }
    // With the longest words there are the notice still fits its column.
    const longest = 'ab '.repeat(TERMS_WORDS_MAX / 3 - 1);
    expect((await announceLongest(longest)).status).toBe(200);
  });
  const announceLongest = async (longest: string) => {
    const typed = { ...words, whatIsNew: longest, why: longest };
    const { seen } = (await ask('check', typed)).body;
    return ask('announce', { ...typed, seen, reason: 'Approved' });
  };

  it('have nothing to announce while the text is a draft, or when nobody agreed before', async () => {
    // With a start day written in already, or without.
    for (const effective of [day(40), null]) {
      text = { version: '1.1', status: 'draft', effective };
      expect((await check()).body.error?.code).toBe('terms_draft');
      expect((await termsNews(app, NOW, text)).stand).toEqual({ state: 'draft', version: '1.1' });
    }
    text = { version: '1.0', status: 'final', effective: day(40) };
    const first = await check();
    expect([first.status, first.body.error?.code]).toEqual([422, 'nobody']);
    expect((await termsNews(app, NOW, text)).stand).toMatchObject({ state: 'nobody' });
  });

  it('say where the version on the site stands', async () => {
    const stand = async () => (await termsNews(app, NOW, text)).stand;
    const ready = { state: 'ready', version: '1.1', startsOn: day(40), creators: 2 };
    expect(await stand()).toEqual(ready);
    // Soon enough only for a change that may start sooner.
    text = { ...text, effective: day(0) };
    expect(await stand()).toEqual({ ...ready, startsOn: day(0) });
    text = { ...text, effective: day(-1) };
    expect(await stand()).toEqual({ state: 'late', version: '1.1', startsOn: day(-1) });
    text = { ...text, effective: day(40) };
    expect((await announce()).status).toBe(200);
    expect(await stand()).toEqual({
      ...{ state: 'announced', version: '1.1', startsOn: day(40), told: 0, left: 2 },
      textStartsOn: day(40),
    });
    // The next version is not announced yet, and the one before it stays in the list.
    text = { ...text, version: '1.2', effective: day(80) };
    const next = await termsNews(app, NOW, text);
    expect(next.stand).toMatchObject({ state: 'ready', version: '1.2' });
    expect(next.announcements.map(({ version }) => version)).toEqual(['1.1']);
  });
});

describe('new Creator Terms in words', () => {
  type Announced = Extract<TermsStand, { state: 'announced' }>;
  const announced = (over: Partial<Announced> = {}): Announced => ({
    ...{ state: 'announced', version: '1.1', startsOn: '2027-03-01', told: 3, left: 0 },
    ...{ textStartsOn: '2027-03-01', ...over },
  });

  it('say what a founder can do now', () => {
    const at = { version: '1.1', startsOn: '2027-03-01' };
    const says = (stand: TermsStand) => `${standWords(stand)} | ${standLine(stand)}`;
    expect(says({ state: 'draft', version: '1.1' })).toMatch(/is a draft\. You can announce it/);
    expect(says({ state: 'nobody', ...at })).toMatch(
      /Mar 1, 2027\. Nobody has agreed.* \| .*nobody/,
    );
    expect(says({ state: 'ready', ...at, creators: 1 })).toContain(
      '1 creator agreed to an earlier',
    );
    expect(says({ state: 'ready', ...at, creators: 12 })).toContain('12 creators agreed');
    expect(says({ state: 'late', ...at })).toMatch(/started on Mar 1, 2027.*later start day/);
    expect(standWords(announced())).toBe(
      'Version 1.1 starts on Mar 1, 2027. 3 creators heard about it.',
    );
  });

  it('point out a text that no longer says the day that creators were told', () => {
    expect(standWords(announced({ textStartsOn: '2027-04-01' }))).toContain(
      'The text on the site now says Apr 1, 2027: put the announced day back',
    );
    expect(standWords(announced({ textStartsOn: null }))).toContain('now says no day');
  });

  it('count who heard', () => {
    expect(toldWords({ told: 1, left: 0 })).toBe('1 creator heard about it.');
    expect(toldWords({ told: 1, left: 2 })).toBe('1 of 3 creators heard about it so far.');
  });

  it('offer only the kinds of change that the start day leaves time for', () => {
    const open = (startsOn: string) =>
      ruleChoices(startsOn, NOW).flatMap(({ rule, disabledReason }) =>
        disabledReason ? [] : rule,
      );
    expect(open(day(92))).toEqual(['usual', 'lower_rate', 'better_for_you', 'law']);
    expect(open(day(40))).toEqual(['usual', 'better_for_you', 'law']);
    expect(open(day(5))).toEqual(['better_for_you', 'law']);
    expect(open(day(-1))).toEqual([]);
    for (const { label, note } of ruleChoices(day(92), NOW)) expect(label && note).toBeTruthy();
  });

  it('stand on the announcement of that very version', () => {
    const other = { ...announced(), version: '1.0' } as unknown as TermsAnnouncement;
    const text = { version: '1.1', status: 'final', effective: day(40) } as const;
    expect(termsStand(text, { announcements: [other], creators: 4 }, NOW)).toMatchObject({
      ...{ state: 'ready', creators: 4 },
    });
  });
});
