import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll } from 'vitest';

import {
  createCertificateAuthority,
  startThrowawayCluster,
  type ThrowawayCluster,
} from './cluster';
import { DATABASE_HOOK_TIMEOUT_MS } from './database';

export interface TlsCluster {
  /**
   * Superuser URL with `sslmode=require`, the form App Platform's bindable `${db.DATABASE_URL}`
   * takes. The server's certificate is signed by a private CA, as a managed cluster's is.
   */
  url: string;
  /** The CA that signed the server's certificate. */
  caCert: string;
  /** An unrelated CA, which must not be accepted for the server. */
  wrongCaCert: string;
}

/**
 * Gives the calling test file its own cluster that accepts TLS, for all its tests (plan 3.6). Read
 * the fields inside tests or hooks, not at module load.
 */
export function useTlsCluster(): TlsCluster {
  let cluster: ThrowawayCluster | undefined;
  let wrongDir: string | undefined;
  let current: TlsCluster | undefined;

  beforeAll(async () => {
    cluster = await startThrowawayCluster(undefined, { tls: true });
    wrongDir = await mkdtemp(join(tmpdir(), 'sp-wrong-ca-'));
    const url = new URL(cluster.adminUrl);
    url.searchParams.set('sslmode', 'require');
    current = {
      url: url.toString(),
      caCert: cluster.caCert ?? '',
      wrongCaCert: await createCertificateAuthority(wrongDir, 'sp-wrong-ca'),
    };
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await cluster?.stop();
    if (wrongDir) await rm(wrongDir, { recursive: true, force: true });
  }, DATABASE_HOOK_TIMEOUT_MS);

  const get = (): TlsCluster => {
    if (!current) throw new Error('The TLS cluster is only available inside tests and hooks');
    return current;
  };
  return {
    get url() {
      return get().url;
    },
    get caCert() {
      return get().caCert;
    },
    get wrongCaCert() {
      return get().wrongCaCert;
    },
  };
}
