import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { SECRET_ENV_NAMES } from '@sp/domain';
import { parse } from 'yaml';

/**
 * Checks the App Platform specs (plan 3.1, 3.6, 3.8): web, api and worker with health checks,
 * PostgreSQL 16 pinned, pooled connections for web and api and a direct one for the worker,
 * migrations before each deploy, and no secret value in the file. Also checks the connection
 * budget against the plan's limit, from the pool sizes the code really uses.
 */

export type Environment = 'staging' | 'production';

export const SPEC_FILES: Record<Environment, string> = {
  staging: 'infra/app-spec.staging.yaml',
  production: 'infra/app-spec.production.yaml',
};

/** The usable connections on the smallest Managed PostgreSQL plan (1 GB: 25, 3 reserved). */
export const CONNECTION_LIMIT = 22;

/** Server connections of the PgBouncer pool `apps` that web and api share (docs/infra.md). */
export const POOL_SIZE = 10;

/** What the api answers on the one origin that it shares with the web app. */
export const API_PREFIXES = ['/v1', '/webhooks', '/chat', '/o'] as const;

/** Settings that are not secret and may be written in the spec as plain values. */
const PLAIN_SETTINGS = new Set([
  'APP_ENV',
  'LOG_LEVEL',
  'PUBLIC_ORIGIN',
  'OUR_HOSTS',
  'TRUSTED_PROXY_HEADER',
  'SPACES_ENDPOINT',
  'SPACES_REGION',
  'BACKUPS_BUCKET',
  'BUILDS_BUCKET',
  'CRASH_LOGS_BUCKET',
  'PG_BIN_DIR',
]);

/** What each component needs to start (its environment schemas). */
const REQUIRED: Record<string, string[]> = {
  web: [
    'APP_ENV',
    'PUBLIC_ORIGIN',
    'DATABASE_URL',
    'DATABASE_CA_CERT',
    'IP_HASH_KEYS',
    'ACCOUNT_HASH_KEYS',
    'SEALING_KEYS',
    'COMPANY_LEGAL_NAME',
    'COMPANY_POSTAL_ADDRESS',
    'COMPANY_CONTACT_EMAIL',
  ],
  api: [
    'APP_ENV',
    'PUBLIC_ORIGIN',
    'DATABASE_URL',
    'DATABASE_CA_CERT',
    'IP_HASH_KEYS',
    'ACCOUNT_HASH_KEYS',
    'SEALING_KEYS',
    'RESEND_WEBHOOK_SECRET',
    'TWITCH_EVENTSUB_SECRET',
    'YOUTUBE_WEBSUB_SECRET',
  ],
  worker: [
    'APP_ENV',
    'PUBLIC_ORIGIN',
    'DATABASE_URL',
    'DATABASE_CA_CERT',
    'IP_HASH_KEYS',
    'ACCOUNT_HASH_KEYS',
    'SEALING_KEYS',
    'RESEND_API_KEY',
    'COMPANY_LEGAL_NAME',
    'COMPANY_POSTAL_ADDRESS',
    'COMPANY_CONTACT_EMAIL',
    'EMAIL_FROM_TRANSACTIONAL',
    'EMAIL_FROM_LEAD',
    'TWITCH_CLIENT_ID',
    'TWITCH_CLIENT_SECRET',
    'TWITCH_EVENTSUB_SECRET',
    'YOUTUBE_API_KEY',
    'YOUTUBE_WEBSUB_SECRET',
    'BACKUP_DATABASE_URL',
    'SPACES_ENDPOINT',
    'BACKUPS_BUCKET',
    'BACKUPS_ACCESS_KEY_ID',
    'BACKUPS_SECRET_KEY',
  ],
  migrate: ['DATABASE_URL', 'DATABASE_CA_CERT'],
};

const SECRET_NAMES = new Set(SECRET_ENV_NAMES);
const looksSecret = (key: string) =>
  SECRET_NAMES.has(key) || /(KEY|KEYS|SECRET|PASSWORD|TOKEN|DSN|DATABASE_URL)$/.test(key);

/** Values that are credentials whatever the variable is called. */
const CREDENTIAL_VALUE =
  /(postgres(ql)?:\/\/[^:/\s]+:[^@\s]+@)|(^|[^A-Za-z])(re_[A-Za-z0-9_]{8,}|whsec_|sk-ant-|sk_(live|test)_|rk_(live|test)_|-----BEGIN)/;

interface Env {
  key?: unknown;
  value?: unknown;
  type?: unknown;
  scope?: unknown;
}
interface Component {
  name?: unknown;
  envs?: Env[];
  github?: { deploy_on_push?: unknown; branch?: unknown };
  health_check?: { http_path?: unknown };
  http_port?: unknown;
  instance_count?: unknown;
  kind?: unknown;
  dockerfile_path?: unknown;
  run_command?: unknown;
}
interface Spec {
  name?: unknown;
  region?: unknown;
  databases?: { name?: unknown; engine?: unknown; version?: unknown; production?: unknown }[];
  services?: Component[];
  workers?: Component[];
  jobs?: Component[];
  ingress?: {
    rules?: {
      component?: { name?: unknown; preserve_path_prefix?: unknown };
      match?: { path?: { prefix?: unknown } };
    }[];
  };
}

/** Every rule a spec breaks, as sentences; empty when it is fine. */
export function checkSpec(raw: string, environment: Environment): string[] {
  const problems: string[] = [];
  let spec: Spec;
  try {
    spec = parse(raw) as Spec;
  } catch (error) {
    return [`the spec is not valid YAML: ${(error as Error).message}`];
  }
  if (typeof spec !== 'object' || spec === null) return ['the spec is empty'];
  if (spec.name !== `streamerpay-${environment}`) {
    problems.push(`the app is named streamerpay-${environment}`);
  }

  const dbs = spec.databases ?? [];
  const db = dbs.find((d) => d.name === 'db');
  if (dbs.length !== 1 || !db) problems.push('there is exactly one database component, named db');
  else {
    if (db.engine !== 'PG') problems.push('the database is PostgreSQL (engine PG)');
    if (db.version !== '16') problems.push('PostgreSQL is pinned to version "16"');
    if (db.production !== true)
      problems.push('the database is a managed cluster (production: true)');
  }

  const byName = new Map<string, { component: Component; kind: string }>();
  for (const [kind, list] of [
    ['service', spec.services],
    ['worker', spec.workers],
    ['job', spec.jobs],
  ] as const) {
    for (const component of list ?? []) {
      byName.set(String(component.name), { component, kind });
    }
  }
  for (const [name, kind] of [
    ['web', 'service'],
    ['api', 'service'],
    ['worker', 'worker'],
    ['migrate', 'job'],
  ] as const) {
    const found = byName.get(name);
    if (!found || found.kind !== kind) problems.push(`${name} is a ${kind}`);
  }

  for (const name of ['web', 'api']) {
    const service = byName.get(name)?.component;
    if (!service) continue;
    if (service.health_check?.http_path !== '/healthz') {
      problems.push(`${name} has a health check on /healthz`);
    }
    if (typeof service.http_port !== 'number') problems.push(`${name} names its http_port`);
    // A deploy stops the old instance with SIGTERM; through a pnpm wrapper the server never sees it.
    if (!/^(node |cd [\w/.-]+ && exec )/.test(String(service.run_command ?? ''))) {
      problems.push(
        `${name}: run_command starts the server itself (node, or exec), not through pnpm`,
      );
    }
  }
  const migrate = byName.get('migrate')?.component;
  if (migrate && migrate.kind !== 'PRE_DEPLOY')
    problems.push('migrate runs before each deploy (PRE_DEPLOY)');
  const worker = byName.get('worker')?.component;
  if (worker && worker.dockerfile_path !== 'infra/worker.Dockerfile') {
    problems.push('the worker builds from infra/worker.Dockerfile (it needs pg_dump 16)');
  }

  for (const [name, { component }] of byName) {
    const pushes = component.github?.deploy_on_push;
    if (environment === 'staging' && pushes !== true) {
      problems.push(`${name}: staging deploys on every push to main`);
    }
    if (environment === 'production' && pushes !== false) {
      problems.push(`${name}: production deploys only by hand (deploy_on_push: false)`);
    }
    if (component.github?.branch !== 'main') problems.push(`${name}: builds from main`);

    const envs = new Map<string, Env>();
    for (const env of component.envs ?? []) {
      const key = String(env.key);
      if (envs.has(key)) problems.push(`${name}: ${key} is set twice`);
      envs.set(key, env);
      const value = env.value;
      if (env.type === 'SECRET') {
        if (
          value !== undefined &&
          !(typeof value === 'string' && /^EV\[\d+:[^\]]+\]$/.test(value))
        ) {
          problems.push(`${name}: ${key} is a secret, so its value is never written in the spec`);
        }
        continue;
      }
      if (typeof value !== 'string' || value === '') {
        problems.push(`${name}: ${key} has a value, or is a SECRET set in the console`);
        continue;
      }
      if (CREDENTIAL_VALUE.test(value)) {
        problems.push(`${name}: ${key} holds a credential inline`);
      }
      const binding = /^\$\{[A-Za-z0-9_.-]+\}$/.test(value);
      if (looksSecret(key) && !binding) {
        problems.push(`${name}: ${key} is a SECRET or a binding, never a plain value`);
      }
      if (!looksSecret(key) && !binding && !PLAIN_SETTINGS.has(key)) {
        problems.push(`${name}: ${key} is not a known plain setting; make it a SECRET`);
      }
    }
    for (const key of REQUIRED[name] ?? []) {
      if (!envs.has(key)) problems.push(`${name}: ${key} is set`);
    }
    const appEnv = envs.get('APP_ENV');
    if (appEnv && appEnv.value !== environment) problems.push(`${name}: APP_ENV is ${environment}`);
    const databaseUrl = envs.get('DATABASE_URL')?.value;
    if (
      (name === 'web' || name === 'api') &&
      !/^\$\{db\.[a-z0-9-]+\.DATABASE_URL\}$/.test(String(databaseUrl))
    ) {
      problems.push(
        `${name}: DATABASE_URL goes through the connection pool (\${db.<pool>.DATABASE_URL})`,
      );
    }
    if (name === 'worker' && databaseUrl !== '${db.DATABASE_URL}') {
      problems.push(
        'worker: DATABASE_URL is the direct connection (${db.DATABASE_URL}), for pg-boss',
      );
    }
    if (name === 'migrate' && envs.get('DATABASE_URL')?.type !== 'SECRET') {
      problems.push('migrate: DATABASE_URL is the migrate login, a SECRET');
    }
    if (envs.has('DATABASE_URL') && envs.get('DATABASE_CA_CERT')?.value !== '${db.CA_CERT}') {
      problems.push(
        `${name}: DATABASE_CA_CERT is the cluster's CA (\${db.CA_CERT}), so TLS is verified`,
      );
    }
  }

  const rules = spec.ingress?.rules ?? [];
  const routed = (prefix: string) => rules.find((rule) => rule.match?.path?.prefix === prefix);
  for (const prefix of API_PREFIXES) {
    const rule = routed(prefix);
    if (rule?.component?.name !== 'api' || rule.component.preserve_path_prefix !== true) {
      problems.push(`${prefix} goes to api with its path kept (preserve_path_prefix: true)`);
    }
  }
  if (routed('/')?.component?.name !== 'web') problems.push('/ goes to web');
  return problems;
}

/**
 * Pages of the web app that App Platform may send to the api. It routes by the start of a path, and
 * its documentation does not say whether `/o` takes `/orders` as well, so the web app has no page
 * that starts like an address of the api's.
 */
export function pagesOfTheApi(root: string): string[] {
  const segments = (folder: string): string[] =>
    readdirSync(join(root, folder), { withFileTypes: true }).flatMap(({ name }) =>
      // A group such as `(public)` is not part of the address.
      /^\(.*\)$/.test(name) ? segments(join(folder, name)) : [`/${name}`],
    );
  return [...segments('apps/web/app'), ...segments('apps/web/public')].filter((page) =>
    API_PREFIXES.some((prefix) => page.startsWith(prefix)),
  );
}

/** The connections the code opens, read from the sources, so the budget follows the code. */
export function connectionBudget(
  root: string,
  workerInstances: number,
): { lines: { what: string; connections: number }[]; total: number } {
  const read = (path: string) => readFileSync(join(root, path), 'utf8');
  const number = (source: string, pattern: RegExp, what: string): number => {
    const match = pattern.exec(source);
    if (!match?.[1]) throw new Error(`cannot find ${what}`);
    return Number(match[1]);
  };
  const workerSql = number(
    read('apps/worker/src/main.ts'),
    /postgres\(env\.DATABASE_URL, \{\s*max: (\d+)/,
    'the worker pool size',
  );
  const workerBoss = number(
    read('apps/worker/src/queue.ts'),
    /max: options\.max \?\? (\d+)/,
    'the pg-boss pool size',
  );
  const lines = [
    { what: `PgBouncer pool "apps" (web and api, all instances)`, connections: POOL_SIZE },
    {
      what: `worker: ${workerInstances} x (postgres.js ${workerSql} + pg-boss ${workerBoss}), direct`,
      connections: workerInstances * (workerSql + workerBoss),
    },
    // The transaction holding the exported snapshot, and pg_dump reading it.
    {
      what: 'weekly dump (BACKUP_DATABASE_URL: snapshot holder and pg_dump), direct',
      connections: 2,
    },
    { what: 'migrations before a deploy, direct', connections: 1 },
    { what: 'a founder at psql, or the restore drill', connections: 2 },
  ];
  return { lines, total: lines.reduce((sum, line) => sum + line.connections, 0) };
}

/** Checks both specs, the code's pool settings and the budget. */
export function checkRepository(root: string): string[] {
  const problems: string[] = [];
  for (const [environment, file] of Object.entries(SPEC_FILES) as [Environment, string][]) {
    let raw: string;
    try {
      raw = readFileSync(join(root, file), 'utf8');
    } catch {
      problems.push(`${file} is missing`);
      continue;
    }
    for (const problem of checkSpec(raw, environment)) problems.push(`${file}: ${problem}`);
    const spec = parse(raw) as Spec;
    const workers = Number(spec.workers?.find((w) => w.name === 'worker')?.instance_count ?? 1);
    const budget = connectionBudget(root, workers);
    if (budget.total > CONNECTION_LIMIT) {
      problems.push(
        `${file}: the connection budget is ${budget.total}, over the limit of ${CONNECTION_LIMIT}`,
      );
    }
  }
  for (const page of pagesOfTheApi(root)) {
    problems.push(`apps/web: ${page} starts like an address that goes to the api`);
  }
  // Through the pool, prepared statements are off (plan 3.6).
  for (const file of ['apps/web/lib/db.ts', 'apps/api/src/main.ts']) {
    if (!/prepare: false/.test(readFileSync(join(root, file), 'utf8'))) {
      problems.push(`${file}: the pooled connection sets prepare: false`);
    }
  }
  return problems;
}
