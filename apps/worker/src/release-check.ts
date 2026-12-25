import { createHash } from 'node:crypto';
import { addAbortSignal } from 'node:stream';

import {
  claimBuildCheck,
  doubtBuild,
  dropBuildCheck,
  keepBuildCheck,
  liveBuilds,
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
 *
 * It also asks the bucket each time whether the builds that players get are still the files that
 * were read. If somebody has written there since, players get no link until the file was read again.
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

/**
 * Looks after the builds that players get, and then reads every build that waits, one after the
 * other. Throws if one could not be looked at or read.
 */
export async function checkBuilds(options: ReleaseCheckOptions): Promise<void> {
  const { sql, signal, clock = () => new Date() } = options;
  const tried: string[] = [];
  const failures: unknown[] = await watchBuilds(options);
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

/** Finds the builds of players that are no longer the files that were read. Gives what went wrong. */
async function watchBuilds({
  sql,
  builds,
  log,
  signal,
  clock = () => new Date(),
}: ReleaseCheckOptions): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const build of await liveBuilds(sql)) {
    if (signal?.aborted) break;
    const { objectKey, tag, version, problem } = build;
    try {
      const file = await builds.fileAt(objectKey);
      const lost = version !== null && !(await builds.fileAt(objectKey, version));
      const same = file?.tag === tag && problem !== 'missing';
      if (file && same && !lost) continue;
      const doubt = { problem: file ? ('changed' as const) : ('missing' as const), lost };
      if (doubt.problem === problem && !lost) continue;
      await doubtBuild(sql, build, doubt, clock());
      log.error(
        { objectKey, ...doubt },
        file
          ? 'somebody has written to a build that players get'
          : 'a build that players get is gone from the bucket',
      );
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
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
  const file = await builds.fileAt(objectKey);
  if (!file) return null;
  const { size, tag, version, writtenAt } = file;
  const found = { tag, version, writtenAt };
  if (size !== expected) return { ...found, sizeBytes: size, sha256: null };
  const body = await builds.read(objectKey, {
    ...(signal ? { signal } : {}),
    ...(version ? { version } : {}),
  });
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
  // What was read is the file with this mark only if nobody has written there meanwhile.
  if ((await builds.fileAt(objectKey))?.tag !== tag) {
    throw new Error(`${objectKey} changed while it was being read`);
  }
  return { ...found, sizeBytes, sha256: hash.digest('hex') };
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
