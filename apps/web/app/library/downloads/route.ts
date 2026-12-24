import { downloadRoute } from '../../../lib/downloads';

/** POST `{ licence, platform, channel }`: a fresh link to a build of a game they own (plan 6.5). */
export const POST = downloadRoute();
