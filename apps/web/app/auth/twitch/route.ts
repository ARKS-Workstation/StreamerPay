import { twitchRoutes } from '../../../lib/sign-in';

/** GET, with `t` and `ref` from `/join`: start a creator's Twitch sign-in (plan 9.1). */
export function GET(request: Request): Response {
  return twitchRoutes().start(request);
}
