import { channelCheckRoutes } from '../../../../../lib/channel-check';
import { AFTER_SIGN_IN_PATH } from '../../../../../lib/sign-in';

/** POST: looks for the code in the channel's description (plan 9.1, design 7.3). */
export function POST(request: Request): Promise<Response> {
  return channelCheckRoutes(AFTER_SIGN_IN_PATH).check(request);
}
