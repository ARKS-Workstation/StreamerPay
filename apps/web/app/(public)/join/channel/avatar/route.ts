import { channelCheckRoutes } from '../../../../../lib/channel-check';
import { AFTER_SIGN_IN_PATH } from '../../../../../lib/sign-in';

/** GET: the picture of the channel being checked (plan 9.1, design 7.3). */
export function GET(request: Request): Promise<Response> {
  return channelCheckRoutes(AFTER_SIGN_IN_PATH).avatar(request);
}
