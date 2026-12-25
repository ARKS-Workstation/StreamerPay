import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SECRET_ENV_NAMES } from '@sp/domain';
import { describe, expect, it } from 'vitest';

import {
  API_PREFIXES,
  checkRepository,
  checkSpec,
  connectionBudget,
  CONNECTION_LIMIT,
  pagesOfTheApi,
} from './check';

const root = join(import.meta.dirname, '..', '..', '..');
const staging = readFileSync(join(root, 'infra/app-spec.staging.yaml'), 'utf8');
const production = readFileSync(join(root, 'infra/app-spec.production.yaml'), 'utf8');

/** The staging spec with one edit, which must exist. */
const edited = (from: string | RegExp, to: string) => {
  const result = staging.replace(from, to);
  expect(result).not.toBe(staging);
  return result;
};

describe('the App Platform specs (plan 3.1, 3.6, 3.8)', () => {
  it('pass as committed, with the connection budget under the limit', () => {
    expect(checkRepository(root)).toEqual([]);
    expect(checkSpec(staging, 'staging')).toEqual([]);
    expect(checkSpec(production, 'production')).toEqual([]);
    const budget = connectionBudget(root, 1);
    // Pool 10, worker 3 + 4, the dump's snapshot holder and pg_dump 2, migrations 1, psql or drill 2.
    expect(budget.lines.map((line) => line.connections)).toEqual([10, 7, 2, 1, 2]);
    expect(budget.total).toBe(22);
    expect(budget.total).toBeLessThanOrEqual(CONNECTION_LIMIT);
    expect(connectionBudget(root, 3).total).toBeGreaterThan(CONNECTION_LIMIT);
  });

  it('give every component that connects the cluster CA, so TLS is verified', () => {
    const migrateCa =
      "      # The cluster's CA certificate: every connection verifies the server (plan 3.6).\n" +
      '      - key: DATABASE_CA_CERT\n        value: ${db.CA_CERT}\n        scope: RUN_TIME\n';
    const parts = staging.split(migrateCa);
    expect(parts).toHaveLength(5);
    // Drop the migrate job's, the last one.
    const withoutMigrateCa = parts.slice(0, 4).join(migrateCa) + parts[4];
    expect(checkSpec(withoutMigrateCa, 'staging')).toEqual(
      expect.arrayContaining([
        'migrate: DATABASE_CA_CERT is set',
        "migrate: DATABASE_CA_CERT is the cluster's CA (${db.CA_CERT}), so TLS is verified",
      ]),
    );
    expect(
      checkSpec(edited('value: ${db.CA_CERT}', 'value: ${db.DATABASE_URL}'), 'staging'),
    ).toContain("web: DATABASE_CA_CERT is the cluster's CA (${db.CA_CERT}), so TLS is verified");
  });

  it('start web and api themselves, so the SIGTERM of a deploy reaches the server', () => {
    expect(
      checkSpec(
        edited(
          'run_command: cd apps/web && exec ./node_modules/.bin/next start',
          'run_command: pnpm --filter @sp/web start',
        ),
        'staging',
      ),
    ).toContain('web: run_command starts the server itself (node, or exec), not through pnpm');
    expect(
      checkSpec(
        edited(
          'run_command: node apps/api/dist/main.js',
          'run_command: pnpm --filter @sp/api start',
        ),
        'staging',
      ),
    ).toContain('api: run_command starts the server itself (node, or exec), not through pnpm');
  });

  it('send what games, services, chat bots and overlays ask for to the api (plan 3.1, 9.7, 9.8)', () => {
    expect(API_PREFIXES).toEqual(['/v1', '/webhooks', '/chat', '/o']);
    for (const prefix of API_PREFIXES) {
      expect(checkSpec(edited(`prefix: ${prefix}\n`, 'prefix: /elsewhere\n'), 'staging')).toContain(
        `${prefix} goes to api with its path kept (preserve_path_prefix: true)`,
      );
    }
  });

  it('leave the web app no page where the api might answer', () => {
    expect(pagesOfTheApi(root)).toEqual([]);
    const copy = mkdtempSync(join(tmpdir(), 'pages-'));
    try {
      for (const page of ['orders', '(public)/offers', 'chatter', 'join', '(public)/games/o']) {
        mkdirSync(join(copy, 'apps/web/app', page), { recursive: true });
      }
      mkdirSync(join(copy, 'apps/web/public/v1'), { recursive: true });
      expect(pagesOfTheApi(copy).sort()).toEqual(['/chatter', '/offers', '/orders', '/v1']);
    } finally {
      rmSync(copy, { recursive: true });
    }
  });

  it('refuse a secret written into the file', () => {
    const inline = edited(
      '      - key: IP_HASH_KEYS\n        type: SECRET\n',
      '      - key: IP_HASH_KEYS\n        type: SECRET\n        value: "1:c2VjcmV0c2VjcmV0c2VjcmV0c2VjcmV0c2VjcmV0"\n',
    );
    expect(checkSpec(inline, 'staging')).toContain(
      'web: IP_HASH_KEYS is a secret, so its value is never written in the spec',
    );
    // An encrypted value, as App Platform writes back, is fine.
    const encrypted = edited(
      '      - key: IP_HASH_KEYS\n        type: SECRET\n',
      '      - key: IP_HASH_KEYS\n        type: SECRET\n        value: EV[1:abc:def]\n',
    );
    expect(checkSpec(encrypted, 'staging')).toEqual([]);
    const plain = edited(
      '      - key: SENTRY_DSN\n        type: SECRET\n',
      '      - key: SENTRY_DSN\n        value: https://key@o1.ingest.sentry.io/1\n',
    );
    expect(checkSpec(plain, 'staging')).toContain(
      'web: SENTRY_DSN is a SECRET or a binding, never a plain value',
    );
    const credential = edited(
      'value: https://ams3.digitaloceanspaces.com',
      'value: postgres://admin:hunter2@db.example:25060/streamerpay',
    );
    expect(checkSpec(credential, 'staging')).toContain(
      'web: SPACES_ENDPOINT holds a credential inline',
    );
    const unknown = edited(
      '      - key: LOG_LEVEL\n        value: info\n',
      '      - key: LOG_LEVEL\n        value: info\n      - key: STRIPE_SIGNING_THING\n        value: whsec_abc\n',
    );
    expect(checkSpec(unknown, 'staging')).toEqual(
      expect.arrayContaining(['web: STRIPE_SIGNING_THING holds a credential inline']),
    );
    expect(checkSpec(unknown.replace('whsec_abc', 'sk-ant-api03-abc'), 'staging')).toEqual(
      expect.arrayContaining(['web: STRIPE_SIGNING_THING holds a credential inline']),
    );
    // What is no secret is written as it is.
    const hosts = edited(
      '      - key: LOG_LEVEL\n        value: info\n',
      '      - key: LOG_LEVEL\n        value: info\n      - key: OUR_HOSTS\n        value: streamerpay.gg\n',
    );
    expect(checkSpec(hosts, 'staging')).toEqual([]);
  });

  it('declare no key that the logs would not take out', () => {
    for (const spec of [staging, production]) {
      const secrets = [...spec.matchAll(/- key: (\w+(?:SECRET|KEYS?))\n +type: SECRET/g)];
      const keys = new Set(secrets.map(([, key]) => key ?? ''));
      // Every page shows this one to the browser.
      keys.delete('TURNSTILE_SITE_KEY');
      expect(keys.size).toBeGreaterThan(5);
      expect([...keys].filter((key) => !SECRET_ENV_NAMES.includes(key))).toEqual([]);
    }
  });

  it('declare the optional Claude key for web and worker, to be filled in as a secret', () => {
    const declared = '      - key: ANTHROPIC_API_KEY\n        type: SECRET\n';
    for (const spec of [staging, production]) {
      const parts = spec.split(/^ {2}- name: |^workers:|^jobs:/m);
      const holders = parts.filter((part) => part.includes(declared));
      expect(holders.map((part) => part.split('\n')[0])).toEqual(['web', 'worker']);
      expect(spec.split(declared)).toHaveLength(3);
    }
  });

  it('keep web and api on the pool and the worker on a direct connection', () => {
    expect(
      checkSpec(edited('value: ${db.apps.DATABASE_URL}', 'value: ${db.DATABASE_URL}'), 'staging'),
    ).toContain('web: DATABASE_URL goes through the connection pool (${db.<pool>.DATABASE_URL})');
    expect(
      checkSpec(
        edited(/value: \$\{db\.DATABASE_URL\}/, 'value: ${db.apps.DATABASE_URL}'),
        'staging',
      ),
    ).toContain('worker: DATABASE_URL is the direct connection (${db.DATABASE_URL}), for pg-boss');
  });

  it('pin PostgreSQL 16, health checks, migrations first and the deploy rules', () => {
    expect(checkSpec(edited("version: '16'", "version: '15'"), 'staging')).toContain(
      'PostgreSQL is pinned to version "16"',
    );
    expect(checkSpec(edited('http_path: /healthz', 'http_path: /'), 'staging')).toContain(
      'web has a health check on /healthz',
    );
    expect(checkSpec(edited('kind: PRE_DEPLOY', 'kind: POST_DEPLOY'), 'staging')).toContain(
      'migrate runs before each deploy (PRE_DEPLOY)',
    );
    expect(checkSpec(staging, 'production')).toEqual(
      expect.arrayContaining([
        'the app is named streamerpay-production',
        'web: production deploys only by hand (deploy_on_push: false)',
        'web: APP_ENV is production',
      ]),
    );
    expect(
      checkSpec(
        edited(
          '      - key: RESEND_WEBHOOK_SECRET\n        type: SECRET\n        scope: RUN_TIME\n',
          '',
        ),
        'staging',
      ),
    ).toContain('api: RESEND_WEBHOOK_SECRET is set');
    expect(checkSpec(edited('prefix: /webhooks', 'prefix: /hooks'), 'staging')).toContain(
      '/webhooks goes to api with its path kept (preserve_path_prefix: true)',
    );
    expect(checkSpec('name: [', 'staging')[0]).toMatch(/not valid YAML/);
  });
});
