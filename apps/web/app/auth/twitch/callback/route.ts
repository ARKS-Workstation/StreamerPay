import { signInRoutes } from '../../../../lib/sign-in';

/** GET from Twitch, with `code` and `state` or `error` (plan 9.1, 10.6). */
export function GET(request: Request): Promise<Response> {
  return signInRoutes('twitch').callback(request);
}
