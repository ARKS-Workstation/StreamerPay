import { spawn } from 'node:child_process';
import { chmod, chown, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

/** Where the PostgreSQL 16 server binaries live in this container (CLAUDE.md). */
export const DEFAULT_PG_BIN = '/usr/lib/postgresql/16/bin';

export interface ThrowawayCluster {
  /** Superuser connection URL for the cluster's `postgres` database. */
  adminUrl: string;
  /**
   * With `tls`, the PEM of the private CA that signed the server's certificate (for 127.0.0.1 and
   * localhost), as a managed cluster's CA certificate is bound for the apps.
   */
  caCert?: string;
  /** Stops the server and deletes its data directory. */
  stop: () => Promise<void>;
}

interface RunAs {
  uid: number;
  gid: number;
}

function run(command: string, args: string[], runAs: RunAs | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(runAs ? { uid: runAs.uid, gid: runAs.gid } : {}),
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(' ')} exited with ${code}:\n${output}`));
    });
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('Could not reserve a free port'));
      });
    });
  });
}

/**
 * initdb refuses to run as root. When the tests run as root (as in this container),
 * the server runs as the `postgres` system user instead.
 */
async function serverUser(): Promise<RunAs | undefined> {
  if (userInfo().uid !== 0) return undefined;
  const { execFileSync } = await import('node:child_process');
  const uid = Number(execFileSync('id', ['-u', 'postgres']).toString().trim());
  const gid = Number(execFileSync('id', ['-g', 'postgres']).toString().trim());
  if (!Number.isInteger(uid) || !Number.isInteger(gid)) {
    throw new Error('Running as root, but there is no postgres system user to run the server');
  }
  return { uid, gid };
}

/**
 * Writes a new private certificate authority (`ca.crt`, `ca.key`) into `dir` and returns its
 * certificate. Tests use a second one as the wrong CA.
 */
export async function createCertificateAuthority(
  dir: string,
  name = 'sp-test-ca',
): Promise<string> {
  await run(
    'openssl',
    [
      'req',
      '-x509',
      '-new',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      join(dir, 'ca.key'),
      '-out',
      join(dir, 'ca.crt'),
      '-days',
      '2',
      '-subj',
      `/CN=${name}`,
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
    ],
    undefined,
  );
  return readFile(join(dir, 'ca.crt'), 'utf8');
}

/** A server certificate for 127.0.0.1 and localhost, signed by the CA in `dir`. */
async function createServerCertificate(dir: string, runAs: RunAs | undefined): Promise<void> {
  await run(
    'openssl',
    [
      'req',
      '-x509',
      '-new',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      join(dir, 'server.key'),
      '-out',
      join(dir, 'server.crt'),
      '-days',
      '2',
      '-subj',
      '/CN=localhost',
      '-CA',
      join(dir, 'ca.crt'),
      '-CAkey',
      join(dir, 'ca.key'),
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-addext',
      'basicConstraints=critical,CA:FALSE',
    ],
    undefined,
  );
  // The server refuses a key file that others can read.
  await chmod(join(dir, 'server.key'), 0o600);
  if (runAs) {
    await chown(join(dir, 'server.key'), runAs.uid, runAs.gid);
    await chown(join(dir, 'server.crt'), runAs.uid, runAs.gid);
  }
}

/**
 * Starts a disposable PostgreSQL cluster on a free localhost port, tuned for tests
 * (no fsync, no synchronous commit). Nothing outlives `stop()`. With `tls`, the server also
 * accepts TLS, with a certificate signed by a private CA (`caCert`).
 */
export async function startThrowawayCluster(
  pgBin: string = process.env.PG_BIN ?? DEFAULT_PG_BIN,
  options: { tls?: boolean } = {},
): Promise<ThrowawayCluster> {
  const runAs = await serverUser();
  const dir = await mkdtemp(join(tmpdir(), 'sp-pg-'));
  const dataDir = join(dir, 'data');
  if (runAs) {
    await chown(dir, runAs.uid, runAs.gid);
    await chmod(dir, 0o700);
  }

  const port = await freePort();
  let caCert: string | undefined;
  try {
    if (options.tls) {
      caCert = await createCertificateAuthority(dir);
      await createServerCertificate(dir, runAs);
    }
    await run(
      join(pgBin, 'initdb'),
      ['-D', dataDir, '-U', 'postgres', '--auth=trust', '-E', 'UTF8', '--no-locale'],
      runAs,
    );
    const serverOptions = [
      `-p ${port}`,
      `-k ${dir}`,
      '-c listen_addresses=127.0.0.1',
      '-c fsync=off',
      '-c synchronous_commit=off',
      '-c full_page_writes=off',
      '-c max_connections=200',
      ...(options.tls
        ? [
            '-c ssl=on',
            `-c ssl_cert_file=${join(dir, 'server.crt')}`,
            `-c ssl_key_file=${join(dir, 'server.key')}`,
          ]
        : []),
    ].join(' ');
    await run(
      join(pgBin, 'pg_ctl'),
      ['-D', dataDir, '-o', serverOptions, '-l', join(dir, 'server.log'), '-w', 'start'],
      runAs,
    );
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }

  return {
    adminUrl: `postgres://postgres@127.0.0.1:${port}/postgres`,
    ...(caCert ? { caCert } : {}),
    stop: async () => {
      try {
        await run(join(pgBin, 'pg_ctl'), ['-D', dataDir, '-m', 'immediate', '-w', 'stop'], runAs);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
