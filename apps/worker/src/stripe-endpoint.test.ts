import { stripeEnvironmentSchema, loadEnvironment } from '@sp/config';
import { createAlerter, migrate, type Alerter, type Incident } from '@sp/db';
import { createLogger } from '@sp/domain';
import { STRIPE_EVENTS, StripeApiError, stripeClient } from '@sp/integrations/stripe';
import { StripeStandIn } from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { stripeJobs } from './stripe';
import { checkStripeEndpoint, STRIPE_ENDPOINT_JOB } from './stripe-endpoint';

const URL_OF_OURS = 'https://store.example/webhooks/stripe';

describe('our webhook endpoint at Stripe (plan 3.8)', () => {
  const db = useTestDatabase();
  const standIn = new StripeStandIn();
  const told: Incident[] = [];
  let alerter: Alerter;

  beforeAll(async () => {
    await migrate(db.url);
    await standIn.listen();
    alerter = createAlerter(db.sql, (incident) => {
      told.push(incident);
      return Promise.resolve();
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => standIn.close());

  const check = () =>
    checkStripeEndpoint({ stripe: stripeClient(standIn.settings), alerter, url: URL_OF_OURS });
  const open = async () => (await alerter.open([''])).map(({ key }) => key);

  it('tells the founders once when Stripe switches it off, and is quiet once it is on again', async () => {
    standIn.addEndpoint('https://other.example/webhooks/stripe', { events: ['*'] });
    expect(await check()).toBe('missing');
    expect(await open()).toEqual(['stripe_endpoint:missing']);

    const ours = standIn.addEndpoint(URL_OF_OURS);
    expect(await check()).toBe('well');
    expect(await open()).toEqual([]);

    standIn.disableEndpoint(ours.id);
    expect(await check()).toBe('disabled');
    expect(await check()).toBe('disabled');
    expect(await open()).toEqual(['stripe_endpoint:disabled']);
    expect(told.map(({ key }) => key)).toEqual([
      'stripe_endpoint:missing',
      'stripe_endpoint:disabled',
    ]);
    expect(told[1]).toMatchObject({
      title: 'Stripe has switched off our webhook endpoint: we hear of no payment',
      detail: {
        address: URL_OF_OURS,
        fix: expect.stringContaining('switch the endpoint on again'),
      },
    });

    ours.status = 'enabled';
    expect(await check()).toBe('well');
    expect(await open()).toEqual([]);
  });

  it('names the event types that it does not ask for, and an old endpoint that is off is no trouble', async () => {
    standIn.endpoints.clear();
    const old = standIn.addEndpoint(URL_OF_OURS);
    standIn.disableEndpoint(old.id);
    const ours = standIn.addEndpoint(URL_OF_OURS, {
      events: STRIPE_EVENTS.filter((type) => !type.startsWith('refund.')),
    });
    told.length = 0;
    expect(await check()).toBe('events');
    expect(told).toMatchObject([
      { key: 'stripe_endpoint:events', detail: { notSent: ['refund.updated', 'refund.failed'] } },
    ]);
    // A worse trouble is told as well, and is then the only one.
    standIn.disableEndpoint(ours.id);
    expect(await check()).toBe('disabled');
    expect(await open()).toEqual(['stripe_endpoint:disabled']);
    standIn.addEndpoint(URL_OF_OURS, { events: ['*'] });
    expect(await check()).toBe('well');
    expect(await open()).toEqual([]);
  });

  it('decides nothing while Stripe does not answer', async () => {
    standIn.fail(403, /webhook_endpoints/, { retry: false });
    await expect(check()).rejects.toThrow(StripeApiError);
    expect(await open()).toEqual([]);
  });

  it('is asked every hour, where Stripe can reach us and we have a key', () => {
    const names = (env: Record<string, string>, origin: string) =>
      stripeJobs({
        env: loadEnvironment(stripeEnvironmentSchema, { APP_ENV: 'test', ...env }),
        origin,
        sql: db.sql,
        // Not used until a job runs.
        boss: undefined as unknown as PgBoss,
        queue: { send: () => Promise.resolve(null) },
        alerter,
        log: createLogger({ level: 'silent' }),
      }).map(({ name, cron }) => [name, cron]);
    const key = { STRIPE_SECRET_KEY: standIn.secretKey };
    expect(names(key, 'https://store.example')).toContainEqual([STRIPE_ENDPOINT_JOB, '27 * * * *']);
    expect(names(key, 'http://localhost:3000').map(([name]) => name)).not.toContain(
      STRIPE_ENDPOINT_JOB,
    );
    expect(names({}, 'https://store.example')).toEqual([]);
  });
});
