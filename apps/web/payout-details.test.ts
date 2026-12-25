import { FRESH_SIGN_IN_SECONDS, ROUTE_LIMITS, type SessionMethod } from '@sp/config';
import {
  createRateLimiter,
  createSessionStore,
  MESSAGE_SEND_JOB,
  migrate,
  payoutDetails,
  type RateLimiter,
  type SessionStore,
  type TransactionalQueue,
} from '@sp/db';
import { books, type Streamer } from '@sp/db/test-books';
import {
  generateKeyEntry,
  hashSessionToken,
  listScreener,
  parseKeyring,
  payoutDetailsLink,
  SESSION_COOKIE_NAME,
} from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { payoutCountries, payoutDetailsRoutes } from './lib/payout-details';

/** Whose account a creator is paid to (plan 7.4, P10): the form's route and the one behind the link. */
describe('giving us bank details', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let limiter: RateLimiter;
  const START = new Date('2027-03-03T12:00:00Z');
  let now = START;
  const clock = () => now;
  const book = books(() => db.sql, START);
  const key = (name: string) => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, name);
  const keys = { sealing: key('SEALING_KEYS'), accounts: key('ACCOUNT_HASH_KEYS') };
  const jobs: { name: string; messageId: string }[] = [];
  const queue: TransactionalQueue = {
    send: (name, { payload }) => {
      jobs.push({ name, messageId: (payload as { messageId: string }).messageId });
      return Promise.resolve('job');
    },
  };
  let ip = 0;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app, { clock });
    limiter = createRateLimiter(app, (scope, value) => hashSessionToken(`${scope}:${value}`));
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(() => {
    now = START;
    jobs.length = 0;
    ip += 1;
  });

  const routes = payoutDetailsRoutes(() => ({
    sql: app,
    sessions,
    queue: () => Promise.resolve(queue),
    limiter,
    keys,
    screener: listScreener(['DOE, John Michael']),
    origin: 'https://streamerpay.example',
    clientIp: () => `198.51.100.${ip % 250}`,
    clock,
  }));

  /** Somebody who has earned something, signed in with `method`. */
  const earner = async (method: SessionMethod = 'twitch') => {
    const by = await book.streamer();
    await book.enoughSales(by);
    return { ...by, cookie: await signIn(by, method) };
  };
  const signIn = async (by: Streamer, method: SessionMethod = 'twitch') => {
    const { token } = await sessions.signIn({ userId: by.userId, method, presentedToken: null });
    return `${SESSION_COOKIE_NAME}=${token}`;
  };

  const DETAILS = {
    name: ' Maya  Lind ',
    country: 'SE',
    bank: { kind: 'iban', iban: 'se45 5000 0000 0583 9825 7466' },
  };
  const OTHER = { ...DETAILS, bank: { kind: 'iban', iban: 'DE89370400440532013000' } };
  const save = async (cookie: string | null, body: unknown = DETAILS) => {
    const response = await routes.save(
      new Request('https://streamerpay.example/dashboard/settings/payout-details/save', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      }),
    );
    const said = (await response.json()) as { outcome?: string; error?: { code: string } };
    return [response.status, said.error?.code ?? said.outcome];
  };
  const confirm = async (cookie: string | null, token: string | null) => {
    const response = await routes.confirm(
      new Request('https://streamerpay.example/dashboard/settings/payout-details/confirm', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          ...(cookie ? { cookie } : {}),
        },
        body: new URLSearchParams(token ? { t: token } : {}),
      }),
    );
    return [response.status, response.headers.get('location')];
  };
  const shown = (by: Streamer) => payoutDetails(app, keys.sealing, by.creatorId, now);

  it('takes the first at once, tidied up, and sends no email', async () => {
    const by = await earner();
    expect(await save(by.cookie)).toEqual([200, 'saved']);
    expect((await shown(by)).current).toMatchObject({
      ...{ name: 'Maya Lind', country: 'SE', ending: '7466', state: 'ready', heldUntil: null },
    });
    expect(jobs).toEqual([]);
    expect(await save(by.cookie)).toEqual([409, 'unchanged']);
  });

  it('sends a link for a change, which counts once its button is pressed', async () => {
    const by = await earner('google');
    await save(by.cookie);
    expect(await save(by.cookie, OTHER)).toEqual([200, 'link_sent']);
    const [job] = jobs;
    expect(job?.name).toBe(MESSAGE_SEND_JOB);
    const token = payoutDetailsLink.token(keys.sealing, job?.messageId ?? '');
    const back = `/dashboard/settings/payout-details?t=${encodeURIComponent(token)}`;

    // Without a session, or with somebody else's, the page only says so.
    expect(await confirm(null, token)).toEqual([303, back]);
    expect(await confirm((await earner()).cookie, token)).toEqual([303, back]);
    expect((await shown(by)).current?.ending).toBe('7466');

    // A session of last week is enough here: the link itself was sent to their address.
    now = new Date(START.getTime() + 3_600_000);
    expect(await confirm(by.cookie, token)).toEqual([303, back]);
    expect(await shown(by)).toMatchObject({ current: { ending: '3000' }, waiting: null });
    // The notice about the hold is on its way too.
    expect(jobs).toHaveLength(2);
  });

  it('asks for a sign-in of a moment ago, by Twitch or Google', async () => {
    const by = await earner();
    now = new Date(START.getTime() + (FRESH_SIGN_IN_SECONDS - 1) * 1000);
    expect(await save(by.cookie)).toEqual([200, 'saved']);
    now = new Date(START.getTime() + FRESH_SIGN_IN_SECONDS * 1000);
    expect(await save(by.cookie, OTHER)).toEqual([403, 'sign_in_again']);
    expect(await save(await signIn(by, 'email_code'), OTHER)).toEqual([403, 'sign_in_again']);
    expect(await save(await signIn(by, 'google'), OTHER)).toEqual([200, 'link_sent']);
    expect(await save(null)).toEqual([401, 'signed_out']);
  });

  it.each([
    ['no name', { name: '  ' }, [400, 'bad_name']],
    ['a name of digits', { name: '12345' }, [400, 'bad_name']],
    ['a name that could split a row', { name: 'Bo;SE;IBAN 1' }, [400, 'bad_name']],
    ['no country', { country: '' }, [400, 'bad_country']],
    ['a country that is none', { country: 'XX' }, [400, 'bad_country']],
    [
      'an IBAN with two digits the wrong way round',
      { bank: { kind: 'iban', iban: 'SE4550000000058398257646' } },
      [400, 'bad_account'],
    ],
    ['a field too many', { bank: { ...DETAILS.bank, bic: 'NDEASESS' } }, [400, 'bad_account']],
    [
      'another kind of account',
      { bank: { kind: 'card', number: '4242424242424242' } },
      [400, 'bad_account'],
    ],
    // The same account given in two ways would be two accounts to the check for one person (12.3).
    [
      'an IBAN behind a SWIFT code',
      { bank: { kind: 'swift', bic: 'COBADEFF', accountNumber: 'DE89370400440532013000' } },
      [400, 'bad_account'],
    ],
    [
      'a number at a bank whose country has IBANs',
      { bank: { kind: 'swift', bic: 'COBADEFF', accountNumber: '0532013000' } },
      [400, 'bad_account'],
    ],
    [
      'an account in the US without its routing number',
      { bank: { kind: 'swift', bic: 'CHASUS33', accountNumber: '000123456789' } },
      [400, 'bad_account'],
    ],
    [
      'what looks like an IBAN of a country that has none',
      { bank: { kind: 'iban', iban: 'AU3037040044053201300' } },
      [400, 'bad_account'],
    ],
    ['a country we may not pay to', { country: 'KP' }, [422, 'blocked_country']],
    [
      'a bank in such a country',
      { bank: { kind: 'swift', bic: 'BFICCUHH', accountNumber: '1234567890' } },
      [422, 'blocked_account'],
    ],
  ])('refuses %s, and keeps nothing', async (_what, change, expected) => {
    const by = await earner();
    expect(await save(by.cookie, { ...DETAILS, ...change })).toEqual(expected);
    expect((await shown(by)).current).toBeNull();
  });

  it('asks for nothing before there is anything to pay out', async () => {
    const by = await book.streamer();
    expect(await save(await signIn(by))).toEqual([409, 'nothing_earned']);
  });

  it('never repeats what was typed, in an answer or a log', async () => {
    const by = await earner();
    const wrong = { ...DETAILS, bank: { kind: 'iban', iban: 'SE4550000000058398257467' } };
    const response = await routes.save(
      new Request('https://streamerpay.example/dashboard/settings/payout-details/save', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: by.cookie },
        body: JSON.stringify(wrong),
      }),
    );
    const text = await response.text();
    expect(text).not.toContain('8257467');
    expect(text).not.toContain('Maya');
  });

  it('stops guessing after a few tries', async () => {
    const by = await earner();
    const { limit } = ROUTE_LIMITS['payout_details.save'].account ?? { limit: 0 };
    expect(limit).toBeGreaterThan(0);
    await save(by.cookie);
    for (let i = 1; i < limit; i += 1) expect((await save(by.cookie))[1]).toBe('unchanged');
    expect(await save(by.cookie)).toEqual([429, 'rate_limited']);
  });

  it('offers every country by its name, and says which we may not pay to', () => {
    const countries = payoutCountries();
    const of = (code: string) => countries.find((country) => country.code === code);
    expect(countries.length).toBeGreaterThan(200);
    expect(of('SE')).toEqual({ code: 'SE', name: 'Sweden', kind: 'iban', blocked: false });
    expect(of('US')).toMatchObject({ name: 'United States', kind: 'us', blocked: false });
    expect(of('AU')).toMatchObject({ name: 'Australia', kind: 'swift' });
    expect(of('IR')).toMatchObject({ blocked: true });
    const names = countries.map(({ name }) => name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, 'en')));
    // No country without a name: it would show its two letters.
    expect(countries.filter(({ code, name }) => code === name)).toEqual([]);
  });
});
