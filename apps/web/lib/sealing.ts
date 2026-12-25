import { loadKeyrings, type Keyring } from '@sp/domain';

let sealing: Keyring | undefined;

/** The keys that seal and open what people wrote (plan 4), read on first use: a build has none. */
export const webSealing = (): Keyring => (sealing ??= loadKeyrings().sealing);
