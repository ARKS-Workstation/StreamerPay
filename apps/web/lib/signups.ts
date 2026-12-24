import { signupsOpenByDefault } from '@sp/db';

import { webSwitches } from './db';
import { webEnvironment } from './env';

/**
 * Whether new streamers can sign up (plan 17.2, M1a.28): what a founder last set in the console,
 * else closed in production, where the legal texts must be final first, and open elsewhere. A
 * change reaches every server within 10 seconds, as the kill switches' do.
 */
export const signupsOpen = (): Promise<boolean> =>
  webSwitches().signupsOpen(signupsOpenByDefault(webEnvironment().APP_ENV));
