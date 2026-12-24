import { channelCheckRoutes } from '../../../../../lib/channel-check';
import { TERMS_PATH } from '../../../../../lib/join';

/** GET: the picture of the channel being checked (plan 9.1, design 7.3). */
export function GET(request: Request): Promise<Response> {
  return channelCheckRoutes(TERMS_PATH).avatar(request);
}
