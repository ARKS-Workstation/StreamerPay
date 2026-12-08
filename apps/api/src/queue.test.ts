import { migrate, pgBossPolicy, RESEND_EVENT_JOB, RESEND_EVENT_POLICY } from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTlsCluster } from '@sp/testing';
import { beforeAll, describe, expect, it } from 'vitest';

import { startJobQueue } from './queue';

const queues = [{ name: RESEND_EVENT_JOB, policy: pgBossPolicy(RESEND_EVENT_POLICY) }];
const quiet = () => undefined;

/** The api's queue on the managed cluster's URL (`sslmode=require`) and CA (plan 3.6, M0 review). */
describe('the api job queue over TLS', () => {
  const tls = useTlsCluster();

  beforeAll(async () => {
    await migrate(tls.url, undefined, { ca: tls.caCert });
  }, DATABASE_HOOK_TIMEOUT_MS);

  it('starts on the URL as bound, verifying the server with the CA', async () => {
    const queue = await startJobQueue(tls.url, queues, {
      pgOptions: '-c role=sp_app',
      ca: tls.caCert,
      onError: quiet,
    });
    await queue.stop();
  });

  it('starts without a CA, reading sslmode=require as libpq does', async () => {
    const queue = await startJobQueue(tls.url, queues, {
      pgOptions: '-c role=sp_app',
      onError: quiet,
    });
    await queue.stop();
  });

  it('refuses a server the CA did not sign', async () => {
    await expect(
      startJobQueue(tls.url, queues, {
        pgOptions: '-c role=sp_app',
        ca: tls.wrongCaCert,
        onError: quiet,
      }),
    ).rejects.toThrow(/certificate/i);
  });
});
