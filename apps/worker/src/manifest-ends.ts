import { MANIFEST_LAST_DAYS, MANIFEST_RENEW_DAYS } from '@sp/config';
import { listGameCopies, liveReleases, type Alert, type Alerter } from '@sp/db';
import { checkStoredManifest, loadReleaseKeys, type ReleaseKeys } from '@sp/domain/game';
import type postgres from 'postgres';

import { keepAlerts } from './alerts';
import { defineJob } from './jobs';

/** The incidents that this job owns, and so clears. */
const PREFIX = 'manifest_ending:';
const DAY_MS = 86_400_000;

/**
 * How close its end is, as the end of the alert's key. The founders are told of an alert once, so that
 * each stage is one of its own: a month before, in the last week, and once it is over.
 */
const stageOf = (left: number): string =>
  left <= 0 ? ':over' : left <= MANIFEST_LAST_DAYS * DAY_MS ? ':week' : '';

/**
 * What players have now, and whose signed manifest ends within a month or has ended (plan 8.4). From
 * its end on their games refuse it, and with it every update of that channel. So it is signed again
 * before, with `release-cli publish` for the same build, and a founder publishes that. The build of a
 * playtest that is over is nobody's any more, and stays the last one of its channel.
 */
async function endingManifests(sql: postgres.Sql, keys: ReleaseKeys, now: Date): Promise<Alert[]> {
  const releases = await liveReleases(sql);
  const copies = await listGameCopies(sql);
  return releases.flatMap((release) => {
    const { game, platform, channel, version } = release;
    const playtesters = copies.find(({ slug }) => slug === game)?.playtest ?? 0;
    if (channel === 'playtest' && playtesters === 0) return [];
    // One that none of our keys signed has no end that we could believe. The console says so.
    const { manifest } = checkStoredManifest(release, keys, now);
    if (!manifest) return [];
    const left = Date.parse(manifest.expires_at) - now.getTime();
    if (left > MANIFEST_RENEW_DAYS * DAY_MS) return [];
    const day = manifest.expires_at.slice(0, 10);
    return [
      {
        key: `${PREFIX}${game}:${platform}:${channel}${stageOf(left)}`,
        title: `The signature of ${game} ${version} (${platform}, ${channel}) ${left > 0 ? 'ends' : 'ended'} on ${day}: sign it again`,
        detail: { endsAt: manifest.expires_at },
      },
    ];
  });
}

export const manifestEndsJob = (
  sql: postgres.Sql,
  alerter: Alerter,
  { keys, clock = () => new Date() }: { keys?: ReleaseKeys; clock?: () => Date } = {},
) =>
  defineJob<Record<string, never>>({
    name: 'manifest-ends',
    cron: '23 * * * *',
    retryLimit: 1,
    retryDelaySeconds: 60,
    expireInSeconds: 120,
    handler: async (_payload, { log }) => {
      const alerts = await endingManifests(sql, keys ?? loadReleaseKeys(), clock());
      const { raised, told, cleared } = await keepAlerts(alerter, [PREFIX], alerts);
      if (told.length > 0 || cleared.length > 0) {
        log.warn({ raised, cleared }, 'signed manifests that are about to end');
      }
    },
  });
