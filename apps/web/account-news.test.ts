import {
  accountNews,
  createSessionStore,
  issueConsoleInvite,
  migrate,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import { seedOrder } from '@sp/db/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { heardWords, policyLine, policyWords } from './chrome/news-copy';
import {
  accountNewsRoutes,
  policyNews,
  policyStand,
  type NewsProblem,
  type PolicyStand,
  type ShownNews,
} from './lib/account-news';
import { TERMS_WORDS_MAX, type TermsText } from './lib/terms-notice';

const ORIGIN = 'https://streamerpay.example';
const NOW = new Date('2027-01-10T15:00:00Z');
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };
const day = (days: number) =>
  new Date(NOW.getTime() + days * 86_400_000).toISOString().slice(0, 10);

interface Said extends Partial<ShownNews> {
  error?: { code: string; message: string; problems?: NewsProblem[] };
}

/** Announcing what everybody with an account hears (M2.42), as the app's role. */
describe('the routes that announce news for accounts', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let founderCookie = '';
  let buyerCookie = '';
  let policy: TermsText;

  const routes = () =>
    accountNewsRoutes(() => ({
      ...{ sql: app, sessions, limiter: allowAll, origin: ORIGIN, clock: () => NOW },
      ...{ env: { TRUSTED_PROXY_HEADER: undefined }, policy: () => policy },
      games: () => Promise.resolve(new Map([['horror', 'Hollow Hour']])),
    }));
  const post = async (
    route: (request: Request) => Promise<Response>,
    body: object,
    cookie = founderCookie,
  ) => {
    const response = await route(
      new Request(`${ORIGIN}/console/api/terms`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(body),
      }),
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    return { status: response.status, body: (await response.json()) as Said };
  };
  const words = { whatIsNew: 'A new company sends our email.', why: 'It is in the EU.' };
  const move = { game: 'horror', company: 'Night Shift Games AB', startsOn: day(40), words: '' };
  const reason = 'The lawyer approved it';

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      ...{ prepare: false, max: 4, onnotice: () => undefined },
      connection: { options: '-c role=sp_app' },
    });
    sessions = createSessionStore(app);
    const { userId } = await issueConsoleInvite(db.sql, { email: 'owner@example.test', now: NOW });
    const cookie = async (id: string, method: 'passkey' | 'email_code') =>
      `__Host-sp_session=${(await sessions.signIn({ userId: id, method })).token}`;
    founderCookie = await cookie(userId, 'passkey');
    const buyer = { email: 'jon@example.test' };
    const { buyerUserId } = await seedOrder(db.sql, { buyer, at: new Date('2027-01-02') });
    buyerCookie = await cookie(buyerUserId, 'email_code');
    await db.sql`UPDATE users SET created_at = ${new Date('2027-01-01')}`;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    policy = { version: '1.1', status: 'final', effective: day(40) };
    vi.stubEnv('APP_ENV', 'production');
    vi.stubEnv('PUBLIC_ORIGIN', ORIGIN);
    await db.sql`DELETE FROM account_news`;
  });
  afterEach(() => vi.unstubAllEnvs());

  it('are for founders only, with a passkey', async () => {
    const { policy: pair, transfer, smallFix } = routes();
    for (const cookie of ['', buyerCookie]) {
      for (const [route, body] of [
        ...([pair.check, transfer.check].map((one) => [one, words]) as [
          typeof pair.check,
          object,
        ][]),
        [pair.announce, { ...words, seen: '', reason }],
        [transfer.announce, { ...move, seen: '', reason }],
        [smallFix, { reason }],
      ] as [typeof pair.check, object][]) {
        expect((await post(route, body, cookie)).status).toBe(401);
      }
    }
  });

  it('show the email as everybody gets it, and announce exactly that, once', async () => {
    const { check, announce } = routes().policy;
    const { status, body: shown } = await post(check, words);
    expect(status).toBe(200);
    expect(shown).toMatchObject({
      people: 2,
      subject: 'Our Privacy Policy changes on Feb 19, 2027',
    });
    expect(shown.body).toContain('What’s new: A new company sends our email.');
    expect(shown.body).toContain(`${ORIGIN}/privacy`);
    expect(await accountNews(app, 'privacy')).toEqual([]);

    const changed = { ...words, why: 'For another reason.', seen: shown.seen, reason };
    expect((await post(announce, changed)).body.error?.code).toBe('notice_changed');
    const said = { ...words, seen: shown.seen, reason };
    expect(await post(announce, said)).toEqual({ status: 200, body: { people: 2 } });
    expect(await accountNews(app, 'privacy')).toMatchObject([
      { version: '1.1', startsOn: day(40), subject: shown.subject, body: shown.body, left: 2 },
    ]);
    expect((await post(announce, said)).body.error?.code).toBe('announced');
  });

  it('say what keeps a policy from being announced', async () => {
    const { check } = routes().policy;
    policy = { ...policy, status: 'draft' };
    expect(await post(check, words)).toMatchObject({
      status: 409,
      body: { error: { code: 'draft' } },
    });
    policy = { ...policy, status: 'final', effective: day(30) };
    const late = await post(check, words);
    expect(late.body.error).toMatchObject({ code: 'too_soon' });
    expect(late.body.error?.message).toContain('Feb 11, 2027 at the earliest');
    policy = { ...policy, effective: day(40) };
    const bad = { whatIsNew: '', why: 'See https://evil.example' };
    expect((await post(check, bad)).body.error?.problems).toEqual([
      { field: 'whatIsNew', says: 'Write something here first' },
      { field: 'why', says: expect.stringContaining('evil.example') as string },
    ]);
    const long = { ...words, why: 'x'.repeat(TERMS_WORDS_MAX + 1) };
    expect((await post(check, long)).status).toBe(400);
  });

  it('write down that a version is a small fix, and then announce it no more', async () => {
    policy = { ...policy, effective: day(0) };
    expect(await post(routes().smallFix, { reason: 'A clearer sentence' })).toEqual({
      ...{ status: 200, body: {} },
    });
    const { stand } = await policyNews(app, NOW, policy);
    expect(stand).toEqual({ state: 'small_fix', version: '1.1', startsOn: day(0) });
    expect((await post(routes().smallFix, { reason: 'Again' })).body.error?.code).toBe('announced');
    policy = { ...policy, status: 'draft', version: '1.2' };
    expect((await post(routes().smallFix, { reason: 'A draft' })).status).toBe(409);
  });

  it('tell whoever has a game that it moves to another company', async () => {
    const { check, announce } = routes().transfer;
    const { body: shown } = await post(check, move);
    expect(shown).toMatchObject({
      ...{ people: 1, subject: 'Hollow Hour moves to another company on Feb 19, 2027' },
    });
    expect(shown.body).toContain('Night Shift Games AB takes over Hollow Hour from us');
    expect(shown.body).toContain('your rights stay the same');
    expect(shown.body).not.toMatch(/\n{3}/);
    const said = { ...move, seen: shown.seen, reason };
    expect(await post(announce, said)).toEqual({ status: 200, body: { people: 1 } });
    expect(await accountNews(app, 'transfer')).toMatchObject([{ startsOn: day(40), left: 1 }]);

    const bad = { game: 'chess', company: '', startsOn: '2027-02-31', words: '{{slot}}' };
    const { body } = await post(check, bad);
    expect(body.error?.problems?.map(({ field }) => field)).toEqual([
      ...['game', 'company', 'startsOn', 'words'],
    ]);
    const soon = await post(check, { ...move, startsOn: day(30) });
    expect(soon.body.error?.problems).toEqual([
      { field: 'startsOn', says: expect.stringContaining('Feb 11, 2027') as string },
    ]);
  });
});

describe('where the Privacy Policy stands', () => {
  const text = (over: Partial<TermsText> = {}): TermsText => ({
    ...{ version: '1.1', status: 'final', effective: '2027-03-01', ...over },
  });
  const stand = (over: Partial<TermsText> = {}) =>
    policyStand(text(over), { news: [], people: 41 }, NOW);

  it('follows from the text on the site, and from what was announced', () => {
    expect(stand({ status: 'draft' }).state).toBe('draft');
    expect(stand({ effective: null }).state).toBe('draft');
    expect(stand()).toEqual({
      ...{ state: 'ready', version: '1.1', startsOn: '2027-03-01', people: 41 },
    });
    // The first day that leaves 30 whole days, and one for the emails to go out in.
    expect(stand({ effective: '2027-02-11' }).state).toBe('ready');
    expect(stand({ effective: '2027-02-10' }).state).toBe('late');
  });

  it('is said in words, for each state', () => {
    const base = { version: '1.1', startsOn: '2027-03-01' };
    const announced = { ...base, state: 'announced', told: 1, left: 0 } as const;
    const stands: PolicyStand[] = [
      { state: 'draft', version: '1.1' },
      { ...base, state: 'late' },
      { ...base, state: 'ready', people: 1 },
      { ...base, state: 'ready', people: 41 },
      { ...base, state: 'small_fix' },
      { ...announced, textStartsOn: '2027-03-01' },
      { ...announced, textStartsOn: null },
    ];
    for (const one of stands) {
      expect(policyWords(one)).toMatch(/^[A-Z].*\.$/);
      expect(policyLine(one)).toContain('version 1.1 ');
      expect(`${policyWords(one)} ${policyLine(one)}`).not.toMatch(/undefined|null|!/);
    }
    expect(policyWords({ ...base, state: 'ready', people: 1 })).toContain(
      '1 person has an account',
    );
    expect(policyWords({ ...announced, textStartsOn: null })).toContain('now says no day');
    expect(heardWords({ told: 12, left: 29 })).toBe('12 of 41 people heard about it so far.');
  });
});
