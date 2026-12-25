import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

import { migrate } from '@sp/db';
import { generateKeyEntry, parseKeyring, type Keyring } from '@sp/domain';
import { StripeStandIn } from '@sp/integrations/fixtures';
import { startThrowawayCluster } from '@sp/testing/cluster';
import postgres from 'postgres';

const ROOT = join(import.meta.dirname, '..', '..', '..');
/** The header that names a caller's address, as App Platform's proxy does. */
export const ADDRESS_HEADER = 'x-load-address';
/** The login that a deploy makes: a member of `sp_app` that runs as it (docs/db.md). */
const LOGIN = { user: 'load_app', password: 'load' };

/** What each service was built to. */
const BUILT = {
  web: ['apps/web', '.next/BUILD_ID'],
  api: ['apps/api', 'dist/main.js'],
  worker: ['apps/worker', 'dist/main.js'],
} as const;
type Service = keyof typeof BUILT;

/**
 * Everything that a sale goes through, as production runs it (plan 3.1): the built web app, api and
 * worker, each a process of its own with the application's login, on a throwaway PostgreSQL 16.
 * Stripe is the stand-in, which the SDK in each of them talks to over HTTP. A scenario that needs
 * one service starts that one alone.
 */
export interface Stack {
  /** The web app, and the address that the others know it by. */
  origin: string;
  /** The api, where games and overlays ask. */
  api: string;
  /** Where Stripe sends its events. */
  webhook: string;
  standIn: StripeStandIn;
  /** What the services seal with, for a scenario that makes what one of them has to open. */
  sealing: Keyring;
  /** As the owner of the tables. */
  sql: postgres.Sql;
  /** What the services wrote into their logs as an error, so far. */
  errors: string[];
  stop: () => Promise<void>;
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });

export async function startStack(
  services: readonly Service[] = ['web', 'api', 'worker'],
): Promise<Stack> {
  for (const service of services) {
    const [folder, file] = BUILT[service];
    if (!existsSync(join(ROOT, folder, file))) {
      throw new Error(`There is no production build of ${service}. Run pnpm build first.`);
    }
  }
  const [web, api] = [await freePort(), await freePort()];
  const origin = `http://localhost:${web}`;
  const errors: string[] = [];
  const sealingKey = generateKeyEntry(1);
  const running: ChildProcess[] = [];
  const standIn = new StripeStandIn();
  const cluster = await startThrowawayCluster();
  const sql = postgres(cluster.adminUrl, { max: 3, onnotice: () => undefined });
  const stop = async () => {
    await Promise.all(
      running.map(async (child) => {
        if (child.exitCode !== null) return;
        const ended = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGTERM');
        await ended;
      }),
    );
    await sql.end({ timeout: 5 });
    await standIn.close();
    await cluster.stop();
  };
  try {
    await migrate(cluster.adminUrl);
    await sql.unsafe(
      `CREATE ROLE ${LOGIN.user} LOGIN PASSWORD '${LOGIN.password}' IN ROLE sp_app;
       ALTER ROLE ${LOGIN.user} SET role = 'sp_app'`,
    );
    const databaseUrl = new URL(cluster.adminUrl);
    databaseUrl.username = LOGIN.user;
    databaseUrl.password = LOGIN.password;
    await standIn.listen();

    const env = {
      // Only what a program needs of this machine: no key of anybody's is among it.
      ...{ PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
      ...{ NODE_ENV: 'production', APP_ENV: 'test', LOG_LEVEL: 'info' },
      ...{ PUBLIC_ORIGIN: origin, TRUSTED_PROXY_HEADER: ADDRESS_HEADER },
      DATABASE_URL: databaseUrl.href,
      ...{ IP_HASH_KEYS: generateKeyEntry(1), ACCOUNT_HASH_KEYS: generateKeyEntry(1) },
      SEALING_KEYS: sealingKey,
      COMPANY_LEGAL_NAME: 'StreamerPay Games AB',
      COMPANY_POSTAL_ADDRESS: 'Exempelgatan 1, 111 22 Stockholm, Sweden',
      COMPANY_CONTACT_EMAIL: 'hello@streamerpay.example',
      EMAIL_FROM_TRANSACTIONAL: 'StreamerPay <hello@mail.streamerpay.example>',
      EMAIL_FROM_LEAD: 'StreamerPay <hello@news.streamerpay.example>',
      STRIPE_SECRET_KEY: standIn.secretKey,
      STRIPE_WEBHOOK_SECRET: standIn.webhookSecret,
      STRIPE_API_ORIGIN: standIn.origin,
    };
    const start = (service: Service, args: readonly string[], port: number | null) => {
      if (!services.includes(service)) return;
      const child = spawn(process.execPath, args, {
        cwd: join(ROOT, BUILT[service][0]),
        env: { ...env, ...(port === null ? {} : { PORT: String(port) }) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      running.push(child);
      for (const output of [child.stdout, child.stderr]) {
        createInterface({ input: output }).on('line', (line) => {
          const level = /"level":(\d+)/.exec(line)?.[1];
          // A line that is no log entry is what a program writes as it breaks.
          const bad = level ? Number(level) >= 50 : output === child.stderr;
          if (bad) errors.push(`${service}: ${line.slice(0, 500)}`);
        });
      }
      child.once('exit', (code) => {
        if (code) errors.push(`${service} ended with ${code}`);
      });
    };
    const next = createRequire(join(ROOT, 'apps/web/package.json')).resolve('next/dist/bin/next');
    start('web', [next, 'start', '-p', String(web)], web);
    start('api', ['dist/main.js'], api);
    start('worker', ['dist/main.js'], null);

    const ready = async (service: Service, asks: () => Promise<boolean>) => {
      if (!services.includes(service)) return;
      for (let waited = 0; waited < 120_000; waited += 250) {
        if (running.some(({ exitCode }) => exitCode !== null)) break;
        if (await asks().catch(() => false)) return;
        await sleep(250);
      }
      throw new Error(`${service} did not start:\n${errors.join('\n')}`);
    };
    const apiOrigin = `http://127.0.0.1:${api}`;
    await ready('web', async () => (await fetch(`${origin}/healthz`)).ok);
    await ready('api', async () => (await fetch(`${apiOrigin}/healthz`)).ok);
    // It registers its queues as it starts, the one of Stripe's events among them.
    await ready('worker', async () => {
      const queues = await sql`SELECT 1 FROM pgboss.queue WHERE name = 'founder-digest'`;
      return queues.length > 0;
    });
    return {
      ...{ origin, api: apiOrigin, webhook: `${apiOrigin}/webhooks/stripe` },
      sealing: parseKeyring(sealingKey, { min: 32, max: 32 }, 'SEALING_KEYS'),
      ...{ standIn, sql, errors, stop },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
