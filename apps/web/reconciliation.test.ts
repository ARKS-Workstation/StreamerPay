import {
  createSessionStore,
  issueConsoleInvite,
  migrate,
  openQueueItem,
  openQueueItems,
  type LastCheckRun,
} from '@sp/db';
import { books } from '@sp/db/test-books';
import { parseCsv, SESSION_COOKIE_NAME } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  lastLooks,
  RECONCILED,
  readRange,
  reconciliationRoutes,
  unmatchedRow,
} from './lib/reconciliation';

const ORIGIN = 'https://streamerpay.test';
const NOW = new Date('2027-03-01T09:00:00Z');
const moment = (at: Date) => at.toISOString().slice(0, 16);

describe('the days that a founder chooses', () => {
  it('are two real ones, in order, and ten years at most', () => {
    expect(readRange('2027-01-01', '2027-01-31')).toEqual({ from: '2027-01-01', to: '2027-01-31' });
    expect(readRange('2027-01-01', '2027-01-01')).toEqual({ from: '2027-01-01', to: '2027-01-01' });
    for (const [from, to] of [
      ['', '2027-01-31'],
      ['2027-01-01', ''],
      ['2027-02-30', '2027-03-01'],
      ['2027-01-01T00:00', '2027-03-01'],
      ["' OR 1=1", '2027-03-01'],
    ] as const) {
      expect(readRange(from, to), `${from} ${to}`).toBe('days');
    }
    expect(readRange('2027-01-31', '2027-01-30')).toBe('order');
    expect(readRange('2017-01-01', '2027-01-08')).toEqual({ from: '2017-01-01', to: '2027-01-08' });
    expect(readRange('2017-01-01', '2027-01-09')).toBe('long');
    expect(readRange('0001-01-01', '9999-12-31')).toBe('long');
  });
});

describe('when everything was last compared', () => {
  const run = (kind: LastCheckRun['run'], orders: number): LastCheckRun => ({
    ...{ run: kind, finishedAt: new Date('2027-03-01T05:44:00Z'), orders, faults: 0 },
  });
  it('is said for each check, and that it was not yet', () => {
    expect(lastLooks({ readTo: null, runs: [] }, moment)).toEqual([
      { label: 'Everything checked', value: 'Not yet', note: 'Every night.' },
      { label: 'Changes checked', value: 'Not yet', note: 'Every hour.' },
      {
        label: 'Stripe’s balance read',
        value: 'Not yet',
        note: 'Once a day, before the nightly check.',
      },
    ]);
    const looks = lastLooks(
      { readTo: new Date('2027-03-01T05:17:00Z'), runs: [run('all', 12480), run('changed', 1)] },
      moment,
    );
    expect(looks.map(({ value }) => value)).toEqual([
      ...['2027-03-01T05:44', '2027-03-01T05:44', '2027-03-01T05:17'],
    ]);
    expect(looks.map(({ note }) => note)).toEqual([
      ...['Every night. 12,480 orders the last time.', 'Every hour. 1 order the last time.'],
      'Once a day, before the nightly check.',
    ]);
  });
});

describe('the reconciliation page (plan 5.7, 14.2)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let founderId = '';
  let cookie = '';
  const sessions = () => createSessionStore(app, { clock: () => NOW });
  const routes = () =>
    reconciliationRoutes(() => ({
      ...{ sql: app, sessions: sessions(), origin: ORIGIN, clock: () => NOW },
      limiter: { check: async () => ({ allowed: true }) },
      env: { TRUSTED_PROXY_HEADER: undefined },
    }));
  const cookieOf = async (userId: string, method: 'passkey' | 'email_code' = 'passkey') =>
    `${SESSION_COOKIE_NAME}=${(await sessions().signIn({ userId, method })).token}`;
  /** Sends the form, as the browser does by itself. */
  const send = (form: Record<string, string>, who = cookie) =>
    routes().export(
      new Request(`${ORIGIN}/console/api/reconciliation/export`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          ...(who ? { cookie: who } : {}),
        },
        body: new URLSearchParams(form),
      }),
    );
  const exports = () =>
    db.sql`SELECT actor, entity, after, at FROM audit_log WHERE action = 'ledger.export' ORDER BY id`;

  beforeAll(async () => {
    vi.stubEnv('LOG_LEVEL', 'silent');
    await migrate(db.url);
    app = postgres(db.url, {
      max: 3,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    founderId = (await issueConsoleInvite(db.sql, { email: 'ada@example.test', now: NOW })).userId;
    cookie = await cookieOf(founderId);
    const { streamer, sale } = books(() => db.sql, NOW);
    const maya = await streamer();
    // 762 cents each of 2699, with 5 for the platform: on 29 January, and on 1 and 2 February.
    for (const daysAgo of [31, 28, 27]) await sale(maya, daysAgo);
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await app?.end({ timeout: 5 });
  });

  it('lists what one side has alone and what a check found, and nothing else of the queue', async () => {
    for (const item of [
      {
        ...{ kind: 'reconciliation', subject: 'stripe:txn_1' },
        evidence: {
          side: 'stripe',
          summary: 'A payment at Stripe belongs to no order.',
          facts: [],
        },
      },
      {
        ...{ kind: 'invariant', subject: 'invariant:net:x' },
        evidence: { summary: 'N does not follow', facts: [] },
      },
      { kind: 'alert', subject: 'alert:x', evidence: { summary: 'Something else', facts: [] } },
    ] as const) {
      await openQueueItem(app, { ...item, now: NOW } as Parameters<typeof openQueueItem>[1]);
    }
    const { items, total } = await openQueueItems(app, { kinds: RECONCILED });
    expect(total).toBe(2);
    expect(items.map((item) => unmatchedRow(item, moment))).toEqual([
      {
        ...{ id: items[0]?.id, href: `/console/queue/${items[0]?.id}`, kind: 'Unmatched item' },
        ...{ what: 'A payment at Stripe belongs to no order.', since: '2027-03-01T09:00' },
      },
      expect.objectContaining({ kind: 'Ledger check', what: 'N does not follow' }),
    ]);
    expect((await openQueueItems(app, { kinds: RECONCILED, limit: 1 })).items).toHaveLength(1);
    expect((await openQueueItems(app)).total).toBe(3);
  });

  it('gives the totals of some days as a file, and notes who took it', async () => {
    const response = await send({ from: '2027-01-01', to: '2027-02-01', file: 'totals' });
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition':
        'attachment; filename="streamerpay-totals-2027-01-01-to-2027-02-01.csv"',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    const [heading, ...lines] = parseCsv(await response.text()).map(({ fields }) => fields);
    expect(heading?.slice(0, 4)).toEqual(['From', 'To', 'Publisher', 'Gross charged (USD)']);
    const amounts = '53.98 0.00 0.00 0.00 0.00 15.24 0.00 0.00 38.64 0.10 0.00'.split(' ');
    expect(lines).toEqual([
      ['2027-01-01', '2027-02-01', 'Founding group', ...amounts],
      ['2027-01-01', '2027-02-01', 'Whole platform', ...amounts],
    ]);
    const entity = 'ledger_export:2027-01-01_2027-02-01';
    const after = { file: 'totals', from: '2027-01-01', to: '2027-02-01' };
    expect(await exports()).toEqual([{ actor: `founder:${founderId}`, entity, at: NOW, after }]);
  });

  it('gives every posting, a day at a time', async () => {
    const response = await send({ from: '2027-01-01', to: '2027-02-28', file: 'postings' });
    expect(response.headers.get('content-disposition')).toContain('streamerpay-postings-');
    const pieces: string[] = [];
    const reader = response.body?.getReader();
    for (let read = await reader?.read(); read && !read.done; read = await reader?.read()) {
      pieces.push(new TextDecoder().decode(read.value));
    }
    // The heading, and each of the three days that had something.
    expect(pieces).toHaveLength(4);
    const lines = parseCsv(pieces.join('')).map(({ fields }) => fields);
    expect(lines).toHaveLength(4);
    expect(lines.slice(1).map(([at, what]) => `${at} ${what}`)).toEqual([
      '2027-01-29 09:00:00 Sale',
      '2027-02-01 09:00:00 Sale',
      '2027-02-02 09:00:00 Sale',
    ]);
    expect((await exports()).at(-1)?.after).toMatchObject({ file: 'postings' });
  });

  it('breaks off when something goes wrong half-way, rather than look like a whole file', async () => {
    const response = await send({ from: '2027-01-01', to: '2027-02-28', file: 'postings' });
    const reader = response.body?.getReader();
    expect((await reader?.read())?.done).toBe(false);
    await db.sql`ALTER TABLE second_payments RENAME TO gone`;
    try {
      await expect(
        (async () => {
          while (!(await reader?.read())?.done);
        })(),
      ).rejects.toThrow(/second_payments/);
    } finally {
      await db.sql`ALTER TABLE gone RENAME TO second_payments`;
    }
  });

  it('gives totals for a kind of file that it does not know', async () => {
    const response = await send({ from: '2027-01-01', to: '2027-01-31', file: '../secrets' });
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="streamerpay-totals-2027-01-01-to-2027-01-31.csv"',
    );
  });

  it('sends whoever chose no range back to the page, and notes nothing', async () => {
    const before = (await exports()).length;
    for (const [from, to, problem] of [
      ['', '', 'days'],
      ['2027-02-01', '2027-01-01', 'order'],
      ['1900-01-01', '2027-01-01', 'long'],
    ] as const) {
      const response = await send({ from, to, file: 'totals' });
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(
        `/console/reconciliation?range=${problem}#export`,
      );
    }
    expect(await exports()).toHaveLength(before);
  });

  it('gives nothing to anybody but a founder signed in with a passkey', async () => {
    const before = (await exports()).length;
    const [buyer] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('fan@example.test', 'fan@example.test')
      RETURNING id
    `;
    for (const who of [
      '',
      await cookieOf(founderId, 'email_code'),
      await cookieOf(buyer?.id ?? ''),
    ]) {
      const response = await send({ from: '2027-01-01', to: '2027-01-31', file: 'totals' }, who);
      expect([response.status, response.headers.get('location')]).toEqual([
        303,
        '/console/sign-in',
      ]);
      expect(await response.text()).toBe('');
    }
    expect(await exports()).toHaveLength(before);
    // Only a form that the page sends.
    const json = await routes().export(
      new Request(`${ORIGIN}/x`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: '{}',
      }),
    );
    expect(json.status).toBe(415);
  });
});
