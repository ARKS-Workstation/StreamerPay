import { signInRoutes } from '../../../lib/sign-in';

/** GET, with `t` and `ref` from `/join`: start a creator's Twitch sign-in (plan 9.1). */
export function GET(request: Request): Promise<Response> {
  return signInRoutes('twitch').start(request);
}
