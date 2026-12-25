import {
  createSessionStore,
  createSwitchReader,
  issueConsoleInvite,
  migrate,
  setSwitch,
  type SessionStore,
} from '@sp/db';
import { seedOrder } from '@sp/db/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/** Whether a game can be bought right now, and by whom (plan 6.1, 14.2), as the app role. */
describe('what a game’s page can offer', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  /** The module as it is with this Stripe key, or with none. */
  async function sales(key = `sk_test_${'0123456789'.repeat(2)}`) {
    vi.resetModules();
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('STRIPE_SECRET_KEY', key);
    return import('./lib/sales');
  }
  /** A reader that has not read the switches yet. */
  const switches = () => createSwitchReader(app);

  it('is open while the game’s switch is on, and paused by a founder’s press', async () => {
    const { saleState } = await sales();
    const owner = { email: 'sales.owner@example.test', now: new Date() };
    const { userId: founderId } = await issueConsoleInvite(db.sql, owner);
    const set = (isOn: boolean) =>
      setSwitch(app, 'checkout:horror', isOn, { founderId, reason: 'A wrong price' });
    expect(await saleState('horror', switches)).toBe('open');
    await set(false);
    expect(await saleState('horror', switches)).toBe('paused');
    // The other games go on.
    expect(await saleState('cozy', switches)).toBe('open');
    await set(true);
    expect(await saleState('horror', switches)).toBe('open');
    // A game whose switch is missing is not sold by accident.
    expect(await saleState('none', switches)).toBe('paused');
  });

  it('is closed where there is no Stripe key, whatever the switches say', async () => {
    const { saleState } = await sales('');
    expect(await saleState('horror', switches)).toBe('closed');
    expect(await saleState('none', switches)).toBe('closed');
  });

  it('knows the copy of whoever is signed in, and asks for nobody else’s', async () => {
    const { offerTo } = await sales();
    const { buyerUserId } = await seedOrder(db.sql);
    const { token } = await sessions.signIn({ userId: buyerUserId, method: 'email_code' });
    const deps = { sql: app, sessions, switches };
    const signedIn = new Headers({ cookie: `__Host-sp_session=${token}` });
    expect(await offerTo(signedIn, 'horror', deps)).toEqual({ state: 'open', copy: 'bought' });
    expect(await offerTo(signedIn, 'cozy', deps)).toEqual({ state: 'open', copy: null });
    expect(await offerTo(new Headers(), 'horror', deps)).toEqual({ state: 'open', copy: null });
  });
});
