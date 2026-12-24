import { channelCheckRoutes } from '../../../../../lib/channel-check';
import { TERMS_PATH } from '../../../../../lib/join';

/** POST: `{ link }` finds the channel and opens a check of it (plan 9.1, design 7.3). */
export function POST(request: Request): Promise<Response> {
  return channelCheckRoutes(TERMS_PATH).find(request);
}
