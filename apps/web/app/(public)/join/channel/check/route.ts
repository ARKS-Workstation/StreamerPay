import { channelCheckRoutes } from '../../../../../lib/channel-check';
import { TERMS_PATH } from '../../../../../lib/join';

/** POST: looks for the code in the channel's description (plan 9.1, design 7.3). */
export function POST(request: Request): Promise<Response> {
  return channelCheckRoutes(TERMS_PATH).check(request);
}
