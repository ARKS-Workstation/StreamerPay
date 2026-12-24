import type { Keyring } from '@sp/domain';
import type { LicenceKeys } from '@sp/domain/game';
import type postgres from 'postgres';

import { activationOperations } from './activation';
import { firstTokens, licenceOperations, licenceReader } from './licences';
import type { GameScopeOptions } from './scope';

export interface GameApiOptions {
  sql: postgres.Sql;
  /** Seals the answers kept for repeated requests. */
  sealing: Keyring;
  /** PUBLIC_ORIGIN, where the activation page is. */
  publicOrigin: string;
  keys: LicenceKeys;
  /** The current time; tests move it. */
  clock?: () => Date;
}

/** The game API as it is served (plan 8.2): every operation there is so far. */
export function gameApi({
  sql,
  sealing,
  publicOrigin,
  ...licences
}: GameApiOptions): GameScopeOptions {
  const operations = [
    activationOperations({ ...licences, publicOrigin, issueTokens: firstTokens(licences) }),
    licenceOperations(licences),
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
