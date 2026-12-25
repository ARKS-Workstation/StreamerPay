import type { Eula } from '@sp/api-contract';
import type { BuildStore, CrashLogStore } from '@sp/db';
import type { Keyring } from '@sp/domain';
import type { LicenceKeys } from '@sp/domain/game';
import type postgres from 'postgres';

import { activationOperations } from './activation';
import { badgeOperations } from './badge';
import { crashOperations } from './crashes';
import { firstTokens, licenceOperations, licenceReader } from './licences';
import { playOperations } from './play';
import { releaseOperations } from './releases';
import type { GameScopeOptions } from './scope';

export interface GameApiOptions {
  sql: postgres.Sql;
  /** Seals the answers kept for repeated requests. */
  sealing: Keyring;
  /** PUBLIC_ORIGIN, where the activation page is. */
  publicOrigin: string;
  /** The licence agreement in force (`currentEula`). */
  eula: Eula;
  /** The `builds` bucket, with a key that can only read; null until there is one. */
  builds: BuildStore | null;
  /** The `crash-logs` bucket, with a key that can write; null until there is one. */
  crashLogs: CrashLogStore | null;
  keys: LicenceKeys;
  /** The current time; tests move it. */
  clock?: () => Date;
}

/** The game API as it is served (plan 8.2): every operation there is so far. */
export function gameApi({
  sql,
  sealing,
  publicOrigin,
  eula,
  builds,
  crashLogs,
  ...licences
}: GameApiOptions): GameScopeOptions {
  const operations = [
    activationOperations({ ...licences, publicOrigin, eula, issueTokens: firstTokens(licences) }),
    licenceOperations({ ...licences, eula }),
    releaseOperations({ ...licences, builds }),
    playOperations(licences),
    crashOperations({ ...licences, crashLogs }),
    badgeOperations({ publicOrigin }),
  ];
  return {
    sql,
    sealing,
    readLicence: licenceReader({ ...licences, sql }),
    operations: (api) => {
      for (const add of operations) add(api);
    },
  };
}
