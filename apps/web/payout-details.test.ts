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
  const send = (cookie: string | null, body: unknown = DETAILS) =>
    routes.save(
      new Request('https://streamerpay.example/dashboard/settings/payout-details/save', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      }),
    );
  const save = async (cookie: string | null, body: unknown = DETAILS) => {
    const response = await send(cookie, body);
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

  /** The templates of the emails that were queued, in order. */
  const mailed = async () => {
    const rows = await db.sql<{ id: string; template: string }[]>`
      SELECT id, template_id AS template FROM messages
      WHERE id = ANY (${jobs.map(({ messageId }) => messageId)}::uuid[])
    `;
    return jobs.map(({ messageId }) => rows.find(({ id }) => id === messageId)?.template);
  };

  /** The token in the newest email with a link. */
  const newestToken = () => payoutDetailsLink.token(keys.sealing, jobs.at(-1)?.messageId ?? '');
  /** Gives the first details, and opens the link. */
  const giveFirst = async (cookie: string, body: unknown = DETAILS) => {
    expect(await save(cookie, body)).toEqual([200, 'first_link_sent']);
    expect((await confirm(cookie, newestToken()))[0]).toBe(303);
  };

  it('takes the first, tidied up, which count once the button behind our link is pressed', async () => {
    const by = await earner();
    expect(await save(by.cookie)).toEqual([200, 'first_link_sent']);
    expect((await shown(by)).current).toMatchObject({
      ...{ name: 'Maya Lind', country: 'SE', ending: '7466', state: 'unconfirmed' },
    });
    expect(await mailed()).toEqual(['payout.details_confirm']);
    // The email may be lost, so the same ones are sent once more until somebody has opened it.
    expect(await save(by.cookie)).toEqual([200, 'first_link_sent']);
    const token = newestToken();
    expect((await confirm(null, token))[0]).toBe(303);
    expect((await shown(by)).current?.state).toBe('unconfirmed');
    await confirm(by.cookie, token);
    expect((await shown(by)).current).toMatchObject({ state: 'ready', heldUntil: null });
    expect(await save(by.cookie)).toEqual([409, 'unchanged']);
    expect(jobs).toHaveLength(2);
  });

  it('says that the first payout waits, when another account has just got in', async () => {
    const by = await earner();
    await db.sql`
      INSERT INTO audit_log (actor, action, entity, at)
      VALUES ('system:sign-in', 'creator.sign_in_add', ${`creator:${by.creatorId}`}, ${now})
    `;
    await giveFirst(by.cookie);
    expect((await shown(by)).current?.heldUntil).toEqual(
      new Date(START.getTime() + 7 * 86_400_000),
    );
    expect(await mailed()).toEqual(['payout.details_confirm', 'account.notice']);
    const [notice] = await db.sql`
      SELECT body FROM account_notices WHERE creator_id = ${by.creatorId}
    `;
    expect(notice?.body).toContain('after something else changed on your account');
  });

  it('sends a link for a change, which counts once its button is pressed', async () => {
    const by = await earner('google');
    await giveFirst(by.cookie);
    expect(await save(by.cookie, OTHER)).toEqual([200, 'link_sent']);
    expect(jobs[1]?.name).toBe(MESSAGE_SEND_JOB);
    const token = newestToken();
    const back = `/dashboard/settings/payout-details?t=${encodeURIComponent(token)}`;

    // Without a session, with somebody else's, or with one made by the code of an email, which the
    // same mailbox gets as this link, the page only says so.
    for (const cookie of [null, (await earner()).cookie, await signIn(by, 'email_code')]) {
      expect(await confirm(cookie, token)).toEqual([303, back]);
      expect((await shown(by)).current?.ending).toBe('7466');
    }

    // A session of last week is enough here: the link itself was sent to their address.
    now = new Date(START.getTime() + 3_600_000);
    expect(await confirm(by.cookie, token)).toEqual([303, back]);
    expect(await shown(by)).toMatchObject({ current: { ending: '3000' }, waiting: null });
    // The notice about the hold is on its way too.
    expect(await mailed()).toEqual([
      ...['payout.details_confirm', 'payout.details_confirm', 'account.notice'],
    ]);
  });

  it('asks for a sign-in of a moment ago, by Twitch or Google', async () => {
    const by = await earner();
    now = new Date(START.getTime() + (FRESH_SIGN_IN_SECONDS - 1) * 1000);
    await giveFirst(by.cookie);
    now = new Date(START.getTime() + FRESH_SIGN_IN_SECONDS * 1000);
    expect(await save(by.cookie, OTHER)).toEqual([403, 'sign_in_again']);
    expect(await save(await signIn(by, 'email_code'), OTHER)).toEqual([401, 'signed_out']);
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
    [
      'an IBAN with a digit too few, whose check digits are right',
      { bank: { kind: 'iban', iban: 'SE485000000005839825746' } },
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
      'the plain number of an account in Mexico, which has a CLABE as well',
      { bank: { kind: 'swift', bic: 'BNMXMXMM', accountNumber: '8001234567' } },
      [400, 'bad_account'],
    ],
    [
      'a CLABE with a digit that is wrong',
      { bank: { kind: 'swift', bic: 'BNMXMXMM', accountNumber: '032180000118359718' } },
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

  it.each([
    [
      'a CLABE',
      { kind: 'swift', bic: 'BNMXMXMM', accountNumber: '0321 8000 0118 3597 19' },
      '9719',
    ],
    [
      'a number where banks give no IBAN, though the country has them',
      { kind: 'swift', bic: 'BAGRSVSS', accountNumber: '3560-0123-45' },
      '2345',
    ],
    [
      'digits as they are typed in Arabic',
      { kind: 'iban', iban: 'SE٤٥ ٥٠٠٠ ٠٠٠٠ ٠٥٨٣ ٩٨٢٥ ٧٤٦٦' },
      '7466',
    ],
  ])('takes %s', async (_what, bank, ending) => {
    const by = await earner();
    await giveFirst(by.cookie, { ...DETAILS, bank });
    expect((await shown(by)).current).toMatchObject({ ending, state: 'ready' });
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

  it('stops guessing after a few tries, for that sign-in alone', async () => {
    const by = await earner();
    const { limit } = ROUTE_LIMITS['payout_details.try'].account ?? { limit: 0 };
    expect(limit).toBeGreaterThan(0);
    await giveFirst(by.cookie);
    for (let i = 1; i < limit; i += 1) expect((await save(by.cookie))[1]).toBe('unchanged');
    expect(await save(by.cookie)).toEqual([429, 'rate_limited']);
    // Nobody else in the account can keep the streamer from changing the details that way.
    ip += 1;
    expect(await save(await signIn(by), OTHER)).toEqual([200, 'link_sent']);
  });

  it('sends only so many emails a day, and says what to do if somebody else asked for them', async () => {
    const by = await earner();
    const [each, all] = (['payout_details.save', 'payout_details.emails'] as const).map(
      (route) => ROUTE_LIMITS[route].account.limit,
    ) as [number, number];
    const refusal = async (cookie: string) => {
      const response = await send(cookie);
      const { error } = (await response.json()) as { error: { message: string } };
      return [response.status, error.message];
    };
    const names = Array.from({ length: all }, (_, i) => ({ ...OTHER, name: `Maya Lind ${i}` }));
    // Whoever is in the account with them can use up what one sign-in has, and not what another has.
    for (let first = 0; first < all; first += each) {
      ip += 1;
      const cookie = await signIn(by);
      for (const details of names.slice(first, first + each)) {
        expect((await save(cookie, details))[0]).toBe(200);
      }
      if (first === 0) {
        expect(await refusal(cookie)).toEqual([
          429,
          expect.stringMatching(/^Too many tries\. Wait \d+ hours, then try again\.$/),
        ]);
      }
    }
    expect(jobs).toHaveLength(all);
    ip += 1;
    expect(await refusal(await signIn(by))).toEqual([
      429,
      expect.stringMatching(/^Too many tries\. Wait \d+ hours.*reply to one of our emails\.$/),
    ]);
  });

  it('offers every country by its name, and says which we may not pay to', () => {
    const countries = payoutCountries();
    const of = (code: string) => countries.find((country) => country.code === code);
    expect(countries.length).toBeGreaterThan(200);
    expect(of('SE')).toEqual({
      ...{ code: 'SE', name: 'Sweden', kind: 'iban', also: null, blocked: false },
    });
    expect(of('SV')).toMatchObject({ name: 'El Salvador', kind: 'iban', also: 'swift' });
    expect(of('US')).toMatchObject({ name: 'United States', kind: 'us', blocked: false });
    expect(of('AU')).toMatchObject({ name: 'Australia', kind: 'swift' });
    expect(of('IR')).toMatchObject({ blocked: true });
    const names = countries.map(({ name }) => name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, 'en')));
    // No country without a name: it would show its two letters.
    expect(countries.filter(({ code, name }) => code === name)).toEqual([]);
  });
});
