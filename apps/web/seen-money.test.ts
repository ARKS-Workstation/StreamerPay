import { createSessionStore, migrate, seenMoney, type SeenMoney, type SessionStore } from '@sp/db';
import { seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import { SESSION_COOKIE_NAME } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { lastSeen, saw } from './dashboard-ui/seen-money';
import { moneySeenRoute } from './lib/seen-money';

/** What a figure on the dashboard counts up from (design 6.2; Cookie Notice 4.1, 4.2). */

const NOTHING: SeenMoney = {
  ...{ clearedCents: null, pendingCents: null, reservedCents: null, bar: null },
};

describe('in an open page', () => {
  const told = vi.fn<(to: string, init: RequestInit) => Promise<Response>>();
  const bodies = () => told.mock.calls.map(([, { body }]) => JSON.parse(String(body)) as unknown);

  beforeEach(() => {
    vi.useFakeTimers();
    told.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', told);
  });
  afterEach(() => {
    vi.runAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('is what came with the page until it shows something', () => {
    const came = { ...NOTHING, pendingCents: 500n };
    expect(lastSeen('ada', came)).toEqual(came);
    vi.runAllTimers();
    expect(told).not.toHaveBeenCalled();
  });

  it('tells the server once about all that the page shows, with amounts as text', () => {
    const came = { ...NOTHING, pendingCents: 500n };
    saw('bo', came, { clearedCents: 0n, pendingCents: 1262n });
    saw('bo', came, { bar: { cleared: 0, total: 50 } });
    vi.runAllTimers();
    expect(told).toHaveBeenCalledExactlyOnceWith('/dashboard/money/seen', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...{ clearedCents: '0', pendingCents: '1262' },
        bar: { cleared: 0, total: 50 },
      }),
      keepalive: true,
    });
  });

  it('says nothing of what they had seen like that', () => {
    const came = { ...NOTHING, pendingCents: 1262n, bar: { cleared: 0, total: 50 } };
    saw('cleo', came, { pendingCents: 1262n });
    saw('cleo', came, { bar: { cleared: 0, total: 50 } });
    saw('cleo', came, {});
    vi.runAllTimers();
    expect(told).not.toHaveBeenCalled();
    // Then it rises while they watch.
    saw('cleo', came, { pendingCents: 2024n });
    saw('cleo', came, { pendingCents: 2024n });
    vi.runAllTimers();
    expect(bodies()).toEqual([{ pendingCents: '2024' }]);
  });

  it('goes before what an older page came with, so that nothing is news twice', () => {
    const home = { ...NOTHING, pendingCents: 500n, reservedCents: 7n };
    saw('dag', home, { pendingCents: 1262n });
    // Back from the browser's history, as it was then.
    expect(lastSeen('dag', home)).toEqual({ ...home, pendingCents: 1262n });
    // Another account in the same tab has its own.
    expect(lastSeen('eve', home)).toEqual(home);
  });

  it('does no harm when the server cannot be told', async () => {
    told.mockRejectedValue(new TypeError('Failed to fetch'));
    saw('finn', NOTHING, { pendingCents: 762n });
    await vi.runAllTimersAsync();
    saw('finn', NOTHING, { pendingCents: 900n });
    await vi.runAllTimersAsync();
    expect(bodies()).toEqual([{ pendingCents: '762' }, { pendingCents: '900' }]);
  });
});

describe('on the server', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let maya: SeededStreamer;
  let alex: SeededStreamer;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
    maya = await seedStreamer(db.sql, 'maya');
    alex = await seedStreamer(db.sql, 'alex');
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  it('is kept for whoever is signed in, and for nobody else', async () => {
    const route = moneySeenRoute(() => ({ sql: app, sessions }));
    const { token } = await sessions.signIn({
      ...{ userId: maya.userId, method: 'twitch', presentedToken: null },
    });
    const post = async (body: unknown, cookie = `${SESSION_COOKIE_NAME}=${token}`) =>
      route(
        new Request('https://streamerpay.example/dashboard/money/seen', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify(body),
        }),
      );
    const all = {
      ...{ clearedCents: '0', pendingCents: '1262', reservedCents: '508' },
      bar: { cleared: 0, total: 50 },
    };
    expect((await post(all, '')).status).toBe(401);
    for (const body of [
      ...['7.62', '-762', 762, '', ' 1', '9'.repeat(16)].map((pendingCents) => ({ pendingCents })),
      ...[{ cleared: 1 }, { cleared: 1, total: 1.5 }, { cleared: -1, total: 1 }].map((bar) => ({
        bar,
      })),
      ...[{ heldCents: '1' }, { creatorId: alex.creatorId }, [], null],
    ]) {
      expect((await post(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await seenMoney(db.sql, maya.creatorId)).toEqual(NOTHING);

    const answer = await post(all);
    expect([answer.status, answer.headers.get('cache-control')]).toEqual([204, 'no-store']);
    expect((await post({ pendingCents: '2024' })).status).toBe(204);
    expect(await seenMoney(db.sql, maya.creatorId)).toEqual({
      ...{ clearedCents: 0n, pendingCents: 2024n, reservedCents: 508n },
      bar: { cleared: 0, total: 50 },
    });
    expect(await seenMoney(db.sql, alex.creatorId)).toEqual(NOTHING);
  });
});
