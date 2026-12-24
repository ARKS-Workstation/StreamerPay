import { createHash } from 'node:crypto';
import { addAbortSignal } from 'node:stream';

import {
  claimBuildCheck,
  dropBuildCheck,
  keepBuildCheck,
  recordBuildCheck,
  type BuildCheck,
  type FoundBuild,
} from '@sp/db';
import type { Logger } from '@sp/domain';
import type { ObjectStorage } from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Checks stored builds (plan 8.4, AT-34): every minute it reads each build that a new release names
 * and nobody has read yet, once and as a stream, and compares its SHA-256 with the signed manifest.
 * Until that matches, nobody can publish the release.
 */

/** How often a worker says that it is still reading, against CHECK_CLAIM_MINUTES. */
const KEEP_ALIVE_MS = 30_000;

export interface ReleaseCheckOptions {
  sql: postgres.Sql;
  builds: ObjectStorage;
  log: Logger;
  signal?: AbortSignal;
  clock?: () => Date;
}

/** Reads every build that waits, one after the other. Throws if one could not be read. */
export async function checkBuilds(options: ReleaseCheckOptions): Promise<void> {
  const { sql, signal, clock = () => new Date() } = options;
  const tried: string[] = [];
  const failures: unknown[] = [];
  while (!signal?.aborted) {
    const check = await claimBuildCheck(sql, clock(), tried);
    if (!check) break;
    tried.push(check.objectKey);
    try {
      await checkBuild(check, options);
    } catch (error) {
      // One that cannot be read now must not keep the others waiting.
      failures.push(error);
    }
  }
  signal?.throwIfAborted();
  if (failures.length > 1) throw new AggregateError(failures, 'stored builds could not be read');
  if (failures.length === 1) throw failures[0];
}

async function checkBuild(
  check: BuildCheck,
  { sql, builds, log, signal, clock = () => new Date() }: ReleaseCheckOptions,
): Promise<void> {
  const build = { objectKey: check.objectKey, releases: check.releaseIds };
  let ours: BuildCheck | null = check;
  /** Says now and then that this worker is still at it. False when another one has taken over. */
  const stillOurs = async (): Promise<boolean> => {
    const now = clock();
    if (ours && now.getTime() - ours.aliveAt.getTime() >= KEEP_ALIVE_MS) {
      ours = await keepBuildCheck(sql, ours, now);
    }
    return ours !== null;
  };
  try {
    const found = await readBuild(builds, check, stillOurs, signal);
    const verdict =
      ours && found !== 'lost' ? await recordBuildCheck(sql, ours, found, clock()) : 'lost';
    if (verdict === 'verified') log.info(build, 'the stored build is the one its manifest names');
    else if (verdict === 'lost') log.warn(build, 'another worker has taken this build over');
    else log.error({ ...build, verdict, found }, 'the stored build is not what its manifest names');
  } catch (error) {
    if (ours) await dropBuildCheck(sql, ours).catch(() => undefined);
    throw error;
  }
}

/** What the bucket has under the key: null for nothing, and no hash if its size is already wrong. */
async function readBuild(
  builds: ObjectStorage,
  { objectKey, sizeBytes: expected }: BuildCheck,
  stillOurs: () => Promise<boolean>,
  signal: AbortSignal | undefined,
): Promise<FoundBuild | null | 'lost'> {
  const size = await builds.sizeOf(objectKey);
  if (size === null) return null;
  if (size !== expected) return { sizeBytes: size, sha256: null };
  const body = await builds.read(objectKey, signal ? { signal } : {});
  if (signal) addAbortSignal(signal, body);
  const hash = createHash('sha256');
  let sizeBytes = 0;
  for await (const chunk of body) {
    const bytes = chunk as Buffer;
    hash.update(bytes);
    sizeBytes += bytes.length;
    if (!(await stillOurs())) return 'lost';
  }
  // A connection that broke says nothing about the file, so the next run reads it again.
  if (sizeBytes < expected) {
    throw new Error(`the bucket sent ${sizeBytes} of the ${expected} bytes of ${objectKey}`);
  }
  return { sizeBytes, sha256: hash.digest('hex') };
}

export const releaseCheckJob = (sql: postgres.Sql, builds: ObjectStorage) =>
  defineJob<Record<string, never>>({
    name: 'release-check',
    cron: '* * * * *',
    retryLimit: 1,
    retryDelaySeconds: 30,
    // Hours for the largest builds. The runs that come meanwhile use the second place.
    expireInSeconds: 4 * 3600,
    concurrency: 2,
    handler: (_payload, { log, signal }) => checkBuilds({ sql, builds, log, signal }),
  });
