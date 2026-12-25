import { sharedCopies, type Alerter } from '@sp/db';
import type postgres from 'postgres';

import { keepAlerts } from './alerts';
import { defineJob } from './jobs';

export interface SharedCopyDeps {
  sql: postgres.Sql;
  alerter: Alerter;
  /** PUBLIC_ORIGIN, where the console is. */
  origin: string;
  clock?: () => Date;
}

/** An alert for each copy that is on more computers than one person has, for as long as it is. */
export async function watchSharedCopies({
  sql,
  alerter,
  origin,
  clock = () => new Date(),
}: SharedCopyDeps) {
  const copies = await sharedCopies(sql, { now: clock() });
  return keepAlerts(
    alerter,
    ['shared_copy:'],
    copies.map(({ licenceId, userId, game, devices }) => ({
      key: `shared_copy:${licenceId}`,
      title: `A copy of ${game} is on ${devices} computers`,
      detail: { person: new URL(`/console/messages/people/${userId}`, origin).href },
    })),
  );
}

/** Daily at 06:11 UTC: a copy goes around within days, not minutes. */
export const sharedCopiesJob = (deps: SharedCopyDeps) =>
  defineJob<Record<string, never>>({
    name: 'shared-copies',
    cron: '11 6 * * *',
    retryLimit: 3,
    retryDelaySeconds: 300,
    handler: async (_payload, { log }) => {
      const { told, cleared } = await watchSharedCopies(deps);
      if (told.length + cleared.length > 0) {
        log.info({ told, cleared }, 'copies that look shared');
      }
    },
  });
