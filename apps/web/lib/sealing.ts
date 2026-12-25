import type { PayoutDetailsKeys } from '@sp/db';
import { loadKeyrings, type Keyring, type Keyrings } from '@sp/domain';

let rings: Keyrings | undefined;
/** Read on first use: a build has none. */
const keyrings = (): Keyrings => (rings ??= loadKeyrings());

/** The keys that seal and open what people wrote (plan 4). */
export const webSealing = (): Keyring => keyrings().sealing;

/** The keys that bank details are sealed and hashed with (7.4). */
export const webPayoutKeys = (): PayoutDetailsKeys => {
  const { sealing, accountHash } = keyrings();
  return { sealing, accounts: accountHash };
};
